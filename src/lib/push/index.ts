import { and, eq, inArray, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { dryRunLog } from "@/lib/channels/http";
import { env } from "@/lib/env";
import { can, type Permission } from "@/lib/permissions";
import { sendPush, type PushTransport, type VapidKeys } from "./webpush";

/**
 * Phone alerts for the team (Web Push to the installed app or the browser). Each person chooses which
 * kinds they get; only people who can act on it are sent one (a hand-over goes to people who can reply).
 */
export const PUSH_TYPES = {
  handover: { label: "A customer needs a person", hint: "Hand-overs from the agent, and chats still waiting", permission: "inbox.reply", default: true },
  approval: { label: "Replies waiting for approval", hint: "The agent drafted a sale or booking for you to approve", permission: "inbox.reply", default: true },
  transfer: { label: "Transfers to confirm", hint: "A customer sent a bank transfer receipt", permission: "payments.confirm", default: true },
  brief: { label: "Morning money brief", hint: "Your figures for yesterday, every morning", permission: "brief.read", default: true },
  new_chat: { label: "Every new chat", hint: "Each new customer who writes in (can be a lot)", permission: "inbox.read", default: false },
} satisfies Record<string, { label: string; hint: string; permission: Permission; default: boolean }>;
export type PushType = keyof typeof PUSH_TYPES;
export const isPushType = (t: string): t is PushType => t in PUSH_TYPES;

export function vapidConfig(): VapidKeys | null {
  const publicKey = (process.env.VAPID_PUBLIC_KEY ?? "").trim();
  const privateKey = (process.env.VAPID_PRIVATE_KEY ?? "").trim();
  if (!publicKey || !privateKey) return null;
  return { publicKey, privateKey, subject: (process.env.VAPID_SUBJECT ?? "").trim() || `${env.appUrl.startsWith("https://") ? env.appUrl : "mailto:support@seseo.app"}` };
}

// ---------------------------------------------------------------- subscriptions and preferences

export type BrowserSubscription = { endpoint: string; keys: { p256dh: string; auth: string } };

const ENDPOINT = /^https:\/\/[^\s/]+\/\S+$/;

export function validSubscription(s: unknown): s is BrowserSubscription {
  const x = s as BrowserSubscription;
  return (
    !!x && typeof x.endpoint === "string" && x.endpoint.length < 1000 && ENDPOINT.test(x.endpoint) &&
    typeof x.keys?.p256dh === "string" && /^[A-Za-z0-9_-]{86,88}={0,2}$/.test(x.keys.p256dh) &&
    typeof x.keys?.auth === "string" && /^[A-Za-z0-9_-]{22,24}={0,2}$/.test(x.keys.auth)
  );
}

/** Saves this device for this person. The same device signing in as someone else moves to them. */
export async function saveSubscription(userId: string, sub: BrowserSubscription, label?: string | null) {
  if (!validSubscription(sub)) throw new Error("That browser subscription is not valid.");
  const [row] = await db
    .insert(schema.pushSubscriptions)
    .values({ userId, endpoint: sub.endpoint, p256dh: sub.keys.p256dh, auth: sub.keys.auth, label: label?.slice(0, 80) ?? null })
    .onConflictDoUpdate({ target: schema.pushSubscriptions.endpoint, set: { userId, p256dh: sub.keys.p256dh, auth: sub.keys.auth, label: label?.slice(0, 80) ?? null, failures: 0 } })
    .returning();
  return row;
}

export async function removeSubscription(userId: string, endpointOrId: string) {
  const rows = await db
    .delete(schema.pushSubscriptions)
    .where(and(eq(schema.pushSubscriptions.userId, userId), sql`(${schema.pushSubscriptions.endpoint} = ${endpointOrId} or ${schema.pushSubscriptions.id} = ${endpointOrId})`))
    .returning({ id: schema.pushSubscriptions.id });
  return rows.length;
}

export function listSubscriptions(userId: string) {
  return db
    .select({ id: schema.pushSubscriptions.id, label: schema.pushSubscriptions.label, createdAt: schema.pushSubscriptions.createdAt, lastSentAt: schema.pushSubscriptions.lastSentAt, endpoint: schema.pushSubscriptions.endpoint })
    .from(schema.pushSubscriptions)
    .where(eq(schema.pushSubscriptions.userId, userId))
    .orderBy(schema.pushSubscriptions.createdAt);
}

export function defaultPrefs(): Record<PushType, boolean> {
  return Object.fromEntries(Object.entries(PUSH_TYPES).map(([k, v]) => [k, v.default])) as Record<PushType, boolean>;
}

export async function getPrefs(userId: string): Promise<Record<PushType, boolean>> {
  const [row] = await db.select().from(schema.notificationPrefs).where(eq(schema.notificationPrefs.userId, userId));
  return { ...defaultPrefs(), ...pick(row?.prefs ?? {}) };
}

export async function setPrefs(userId: string, prefs: Partial<Record<string, boolean>>) {
  const next = { ...(await getPrefs(userId)), ...pick(prefs) };
  await db
    .insert(schema.notificationPrefs)
    .values({ userId, prefs: next })
    .onConflictDoUpdate({ target: schema.notificationPrefs.userId, set: { prefs: next, updatedAt: new Date() } });
  return next;
}

function pick(p: Partial<Record<string, boolean>>) {
  const out: Partial<Record<PushType, boolean>> = {};
  for (const [k, v] of Object.entries(p)) if (isPushType(k) && typeof v === "boolean") out[k] = v;
  return out;
}

/**
 * Who gets this kind of alert for this business: members of its account who may open the business (all
 * businesses, or this one listed), whose role can act on it, and who left the alert switched on.
 */
export async function recipients(businessId: string, type: PushType) {
  const [b] = await db.select({ accountId: schema.businesses.accountId }).from(schema.businesses).where(eq(schema.businesses.id, businessId));
  if (!b) return [];
  const members = await db
    .select({ userId: schema.memberships.userId, role: schema.memberships.role, businessIds: schema.memberships.businessIds, prefs: schema.notificationPrefs.prefs })
    .from(schema.memberships)
    .leftJoin(schema.notificationPrefs, eq(schema.notificationPrefs.userId, schema.memberships.userId))
    .where(eq(schema.memberships.accountId, b.accountId));
  const spec = PUSH_TYPES[type];
  return members
    .filter((m) => (!m.businessIds.length || m.businessIds.includes(businessId)) && can(m.role, spec.permission))
    .filter((m) => ({ ...defaultPrefs(), ...pick((m.prefs ?? {}) as Record<string, boolean>) })[type])
    .map((m) => m.userId);
}

// ---------------------------------------------------------------- the alert itself

export type AlertInput = { businessId: string; type: PushType; conversationId?: string; reason?: string; title?: string; body?: string; url?: string; paymentId?: string };

/** The words on the lock screen. Short, and no more customer detail than a name. */
export async function composeAlert(a: AlertInput) {
  const [biz] = await db.select({ name: schema.businesses.name }).from(schema.businesses).where(eq(schema.businesses.id, a.businessId));
  let who = "A customer";
  if (a.conversationId) {
    const [c] = await db
      .select({ name: schema.contacts.name, phone: schema.contacts.phone })
      .from(schema.conversations)
      .innerJoin(schema.contacts, eq(schema.contacts.id, schema.conversations.contactId))
      .where(and(eq(schema.conversations.id, a.conversationId), eq(schema.conversations.businessId, a.businessId)));
    who = c?.name ?? c?.phone ?? who;
  }
  const chat = a.conversationId ? `/app/c/${a.conversationId}` : "/app";
  const base = { tag: `${a.type}:${a.conversationId ?? a.paymentId ?? a.businessId}`, type: a.type, business: biz?.name ?? "Seseo" };
  switch (a.type) {
    case "handover":
      return { ...base, title: `${who} needs a person`, body: `${biz?.name ?? "Seseo"}${a.reason ? ` · ${a.reason}` : ""}`.slice(0, 180), url: chat };
    case "approval":
      return { ...base, title: "A reply is waiting for your approval", body: `${who} · ${biz?.name ?? ""}: approve or edit the agent's draft`.slice(0, 180), url: chat };
    case "transfer":
      return { ...base, title: "Transfer to confirm", body: (a.body ?? `${who} sent a transfer receipt. Check your bank, then confirm.`).slice(0, 180), url: "/app/sales?tab=transfers" };
    case "brief":
      return { ...base, title: a.title ?? `Your money brief · ${biz?.name ?? ""}`, body: (a.body ?? "Yesterday's figures are ready.").slice(0, 180), url: "/app/brief" };
    case "new_chat":
      return { ...base, title: `New chat: ${who}`, body: biz?.name ?? "", url: chat };
  }
}

type Message = { title: string; body: string; url: string; tag: string; type: string };

async function sendToSubscriptions(subs: Array<typeof schema.pushSubscriptions.$inferSelect>, message: Message, vapid: VapidKeys, opts: { transport?: PushTransport; urgency?: "normal" | "high"; ttl?: number }) {
  let sent = 0, failed = 0, removed = 0;
  for (const s of subs) {
    if (!opts.transport && env.deliveryMode === "dry-run") {
      dryRunLog.push({ url: s.endpoint, body: { push: message }, at: Date.now() });
      sent++;
      continue;
    }
    try {
      const r = await sendPush({ endpoint: s.endpoint, p256dh: s.p256dh, auth: s.auth }, message, vapid, { transport: opts.transport, urgency: opts.urgency ?? "normal", topic: message.tag, ttl: opts.ttl ?? 24 * 3600 });
      if (r.ok) {
        sent++;
        await db.update(schema.pushSubscriptions).set({ lastSentAt: new Date(), failures: 0 }).where(eq(schema.pushSubscriptions.id, s.id));
      } else if (r.gone || s.failures + 1 >= 5) {
        removed++;
        await db.delete(schema.pushSubscriptions).where(eq(schema.pushSubscriptions.id, s.id));
      } else {
        failed++;
        await db.update(schema.pushSubscriptions).set({ failures: s.failures + 1 }).where(eq(schema.pushSubscriptions.id, s.id));
      }
    } catch (e) {
      failed++;
      console.error("[push]", e instanceof Error ? e.message : e);
      await db.update(schema.pushSubscriptions).set({ failures: s.failures + 1 }).where(eq(schema.pushSubscriptions.id, s.id));
    }
  }
  return { sent, failed, removed };
}

/** A test alert to one person's own devices (Settings → Phone alerts → Send a test). */
export async function deliverToUser(userId: string, message: Message, opts: { transport?: PushTransport } = {}) {
  const vapid = vapidConfig();
  if (!vapid) return { skipped: "Phone alerts are not set up on this server yet (VAPID keys)." };
  const subs = await db.select().from(schema.pushSubscriptions).where(eq(schema.pushSubscriptions.userId, userId));
  return sendToSubscriptions(subs, message, vapid, { ...opts, urgency: "high", ttl: 600 });
}

/**
 * The push.send job: one alert to every device of every person who should get it. Dead subscriptions
 * (the browser unsubscribed) are removed; others are dropped after five failures in a row.
 */
export async function deliverAlert(a: AlertInput, opts: { transport?: PushTransport } = {}) {
  const vapid = vapidConfig();
  if (!vapid) return { skipped: "VAPID keys not set", sent: 0 };
  const users = await recipients(a.businessId, a.type);
  if (!users.length) return { sent: 0, failed: 0, removed: 0 };
  const subs = await db.select().from(schema.pushSubscriptions).where(inArray(schema.pushSubscriptions.userId, users));
  const message = await composeAlert(a);
  return sendToSubscriptions(subs, message, vapid, { transport: opts.transport, urgency: a.type === "brief" || a.type === "new_chat" ? "normal" : "high", ttl: a.type === "brief" ? 12 * 3600 : 24 * 3600 });
}
