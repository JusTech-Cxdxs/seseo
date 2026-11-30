import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import type { BroadcastOptions } from "@/db/schema";
import { deliver } from "@/lib/conversations";
import { normalizePhone } from "@/lib/phone";
import { enqueue } from "@/lib/queue";
import { segmentWhere, type SegmentRule } from "@/lib/segments";
import { budgetState, costMicros, countryOf, rates, toNaira, type Rates } from "@/lib/whatsapp-costs";
import { templateParam } from "@/lib/notify";

/**
 * Broadcasts: one marketing message to many customers, on WhatsApp (an approved template), email or SMS.
 *
 * - Only customers who said yes to marketing (NDPA 2023) are sent to. Everyone else is recorded as
 *   skipped with the reason, so the owner sees exactly who was left out and why.
 * - A weekly frequency cap (default 2 marketing messages per customer per 7 days) is applied at the
 *   moment of sending, so two broadcasts the same week don't pile onto the same people.
 * - The WhatsApp cost is estimated before sending from the rate card and each number's country, and
 *   checked against the client's monthly budget: over budget, the broadcast is refused, or (when the
 *   person allows it) limited to as many customers as the budget covers.
 * - Sending is throttled through the queue: recipients are put into one-second batches of
 *   `ratePerSecond` (default 20), each batch a job. Consent and the cap are checked again per customer
 *   just before their message goes, so someone who replied STOP a minute ago is skipped.
 * - Results: delivered/read/replied from the stored messages, plus orders and money within 7 days.
 */

type Broadcast = typeof schema.broadcasts.$inferSelect;
type Contact = typeof schema.contacts.$inferSelect;
type Channel = typeof schema.channels.$inferSelect;

export const BROADCAST_KINDS = ["whatsapp", "email", "sms"] as const;
export const ATTRIBUTION_DAYS = 7;
export const DEFAULT_FREQUENCY_CAP = 2;

export class BroadcastError extends Error {}

export const EXCLUSION_LABELS: Record<string, string> = {
  no_consent: "Never agreed to marketing",
  opted_out: "Opted out (said STOP or no)",
  no_address: "No number or email for this channel",
  frequency_cap: "Already had the weekly maximum of marketing messages",
  budget: "Over the WhatsApp budget",
  deleted: "Customer deleted",
};

export function ratePerSecond(o: BroadcastOptions, env: Record<string, string | undefined> = process.env) {
  const n = Number(o.ratePerSecond ?? env.BROADCAST_RATE_PER_SECOND ?? 20);
  return Math.max(1, Math.min(80, Number.isFinite(n) ? Math.floor(n) : 20));
}

export function frequencyCap(o: BroadcastOptions, env: Record<string, string | undefined> = process.env) {
  const n = Number(o.frequencyCap ?? env.BROADCAST_WEEKLY_CAP ?? DEFAULT_FREQUENCY_CAP);
  return Math.max(1, Math.min(14, Number.isFinite(n) ? Math.floor(n) : DEFAULT_FREQUENCY_CAP));
}

// ------------------------------------------------------------------ personalisation

export type Personal = { first_name?: string | null; name?: string | null; city?: string | null; last_product?: string | null; business?: string | null };

const FALLBACKS: Record<string, string> = { first_name: "there", name: "there", city: "your area", last_product: "your last order", business: "" };

/** Fills {{first_name}}, {{last_product}}, {{city}}, {{name}}, {{business}}; {{city|Lagos}} sets the fallback. */
export function personalise(text: string, v: Personal) {
  return text.replace(/\{\{\s*([a-z_]+)\s*(?:\|([^}]*))?\}\}/gi, (whole, key: string, fb: string | undefined) => {
    const k = key.toLowerCase();
    if (!(k in FALLBACKS)) return whole;
    const val = (v as Record<string, string | null | undefined>)[k]?.trim();
    return val || (fb ?? FALLBACKS[k]).trim();
  });
}

export function personalOf(c: Pick<Contact, "name" | "city">, lastProduct: string | null | undefined, business?: string): Personal {
  const name = c.name && !c.name.startsWith("@") ? c.name.trim() : null;
  return { first_name: name?.split(/\s+/)[0] ?? null, name, city: c.city, last_product: lastProduct ?? null, business: business ?? null };
}

/** Ids are our own uuids; anything else is stripped so the literal can't break out. */
const idArray = (ids: string[]) => sql.raw(`ARRAY[${ids.map((x) => `'${x.replace(/[^\w-]/g, "")}'`).join(",") || "''"}]::text[]`);

async function lastProducts(contactIds: string[]) {
  const out = new Map<string, string>();
  if (!contactIds.length) return out;
  const r = await db.execute<{ contact_id: string; name: string | null }>(sql`
    select distinct on (contact_id) contact_id, items->0->>'name' as name from orders
    where contact_id = any(${idArray(contactIds)}) and status <> 'cancelled'
    order by contact_id, created_at desc`);
  for (const row of r.rows) if (row.name) out.set(row.contact_id, row.name);
  return out;
}

// ------------------------------------------------------------------ audience, cost and budget

export function addressFor(kind: string, c: Pick<Contact, "phone" | "email">) {
  if (kind === "email") return c.email || null;
  return normalizePhone(c.phone) ?? null;
}

/** Marketing messages each customer received in the last 7 days (other broadcasts only). */
async function recentMarketing(businessId: string, contactIds: string[], exceptBroadcast?: string) {
  const out = new Map<string, number>();
  if (!contactIds.length) return out;
  const r = await db.execute<{ contact_id: string; n: number }>(sql`
    select contact_id, count(*)::int as n from broadcast_recipients
    where business_id = ${businessId} and contact_id = any(${idArray(contactIds)})
      and sent_at > now() - interval '7 days' and status in ('sent','delivered','read','replied')
      ${exceptBroadcast ? sql`and broadcast_id <> ${exceptBroadcast}` : sql``}
    group by contact_id`);
  for (const row of r.rows) out.set(row.contact_id, Number(row.n));
  return out;
}

export function exclusionOf(kind: string, c: Pick<Contact, "marketingConsent" | "phone" | "email" | "deletedAt">, recent: number, cap: number): string | null {
  if (c.deletedAt) return "deleted";
  if (c.marketingConsent === false) return "opted_out";
  if (c.marketingConsent !== true) return "no_consent";
  if (!addressFor(kind, c)) return "no_address";
  if (recent >= cap) return "frequency_cap";
  return null;
}

/** Cost of one message to this customer, in USD micro-units. Email is free; SMS uses SMS_COST_NGN. */
export function messageCost(kind: string, category: string, phone: string | null, table: Rates = rates(), env: Record<string, string | undefined> = process.env) {
  if (kind === "whatsapp") return costMicros({ billable: true, category }, phone, table);
  if (kind === "sms") {
    const ngn = Number(env.SMS_COST_NGN ?? 5);
    const fx = Number(env.USD_NGN_RATE ?? 1600);
    return Math.round(((Number.isFinite(ngn) ? ngn : 5) / (fx > 0 ? fx : 1600)) * 1_000_000);
  }
  return 0;
}

/** The segment's filter without its consent switch: consent is applied here, so exclusions can be counted. */
async function audienceRule(b: Broadcast): Promise<SegmentRule> {
  if (!b.segmentId) return {};
  const [s] = await db.select().from(schema.segments).where(and(eq(schema.segments.id, b.segmentId), eq(schema.segments.businessId, b.businessId)));
  if (!s) return { stage: ["__missing__"] };
  return { ...(s.rule as SegmentRule), consentOnly: false };
}

export type Preview = Awaited<ReturnType<typeof previewBroadcast>>;

/**
 * Who would get this broadcast now, who wouldn't and why, what it would cost (US$ and ₦), and whether
 * the WhatsApp budget covers it.
 */
export async function previewBroadcast(b: Broadcast) {
  const [channel] = b.channelId ? await db.select().from(schema.channels).where(and(eq(schema.channels.id, b.channelId), eq(schema.channels.businessId, b.businessId))) : [];
  const kind = channel?.kind ?? "whatsapp";
  const opts = (b.options ?? {}) as BroadcastOptions;
  const rule = await audienceRule(b);
  const people = await db.select().from(schema.contacts).where(segmentWhere(b.businessId, rule)).orderBy(desc(schema.contacts.lastSeenAt)).limit(50_000);
  const cap = frequencyCap(opts);
  const recent = await recentMarketing(b.businessId, people.map((p) => p.id), b.id);
  const category = templateCategory(channel, b.templateName, opts);
  const table = rates();
  const included: Array<{ contact: Contact; cost: number }> = [];
  const excluded: Record<string, number> = {};
  for (const c of people) {
    const why = exclusionOf(kind, c, recent.get(c.id) ?? 0, cap);
    if (why) excluded[why] = (excluded[why] ?? 0) + 1;
    else included.push({ contact: c, cost: messageCost(kind, category, normalizePhone(c.phone), table) });
  }
  // Cheapest first, so a limited budget reaches as many customers as it can.
  included.sort((a, b) => a.cost - b.cost);
  const byCountry: Record<string, { n: number; micros: number }> = {};
  for (const i of included) {
    const cc = kind === "email" ? "EMAIL" : countryOf(normalizePhone(i.contact.phone));
    byCountry[cc] = { n: (byCountry[cc]?.n ?? 0) + 1, micros: (byCountry[cc]?.micros ?? 0) + i.cost };
  }
  const totalMicros = included.reduce((s, i) => s + i.cost, 0);
  // The WhatsApp budget only covers WhatsApp.
  let budget: { limit: number | null; spent: number; remaining: number | null; affordable: number; ok: boolean } = { limit: null, spent: 0, remaining: null, affordable: included.length, ok: true };
  if (kind === "whatsapp") {
    const st = await budgetState(b.businessId);
    if (st.budget !== null) {
      const remaining = Math.max(0, st.budget - st.spent);
      let used = 0;
      let affordable = 0;
      for (const i of included) {
        if (used + i.cost > remaining) break;
        used += i.cost;
        affordable++;
      }
      budget = { limit: st.budget, spent: st.spent, remaining, affordable, ok: affordable >= included.length };
    } else budget = { limit: null, spent: st.spent, remaining: null, affordable: included.length, ok: true };
  }
  return {
    kind,
    channel: channel ?? null,
    category,
    total: people.length,
    included,
    excluded,
    cap,
    cost: { micros: totalMicros, usd: totalMicros / 1_000_000, ngnKobo: toNaira(totalMicros / 1_000_000), byCountry },
    budget,
  };
}

function templateCategory(channel: Channel | undefined, templateName: string | null, opts: BroadcastOptions) {
  if (opts.templateCategory) return opts.templateCategory;
  const listed = ((channel?.config ?? {}) as { templateCategories?: Record<string, string> }).templateCategories ?? {};
  return (templateName && listed[templateName]) || "marketing";
}

/** Problems that stop a broadcast from being scheduled, in plain words. */
export function validate(b: Broadcast, p: Preview) {
  if (!p.channel) return "Pick the channel to send on.";
  if (!(BROADCAST_KINDS as readonly string[]).includes(p.kind)) return "Broadcasts go out on WhatsApp, email or SMS.";
  if (p.channel.status !== "active") return "That channel is paused. Turn it back on under Channels.";
  if (p.kind === "whatsapp" && !b.templateName) return "WhatsApp broadcasts need an approved template name (from WhatsApp Manager).";
  if (p.kind !== "whatsapp" && !b.body.trim()) return "Write the message.";
  if (!p.included.length) return "Nobody in this group can receive it (see who was left out and why).";
  if (!p.budget.ok && !(b.options as BroadcastOptions).allowPartial) {
    return p.budget.affordable
      ? `This would cost more than what is left of this month's WhatsApp budget: it covers ${p.budget.affordable} of ${p.included.length} customers. Raise the budget in Settings, pick a smaller group, or tick "send to as many as the budget allows".`
      : "This month's WhatsApp budget is used up. Raise it in Settings, or wait until next month.";
  }
  if (!p.budget.affordable) return "This month's WhatsApp budget is used up. Raise it in Settings, or wait until next month.";
  return null;
}

/** Schedules (or, without a time, starts) a broadcast after checking it can go. */
export async function scheduleBroadcast(businessId: string, id: string, at: Date | null) {
  const [b] = await db.select().from(schema.broadcasts).where(and(eq(schema.broadcasts.id, id), eq(schema.broadcasts.businessId, businessId)));
  if (!b) throw new BroadcastError("Broadcast not found.");
  if (!["draft", "scheduled"].includes(b.status)) throw new BroadcastError("This broadcast has already gone out.");
  const p = await previewBroadcast(b);
  const problem = validate(b, p);
  if (problem) throw new BroadcastError(problem);
  const when = at && at.getTime() > Date.now() + 30_000 ? at : new Date();
  await db.update(schema.broadcasts).set({ status: "scheduled", scheduledAt: when }).where(eq(schema.broadcasts.id, b.id));
  if (when.getTime() <= Date.now()) await enqueue("broadcast.dispatch", { broadcastId: b.id }, { businessId, dedupeKey: `bcast:${b.id}` });
  return { scheduledAt: when, recipients: Math.min(p.included.length, p.budget.affordable), preview: p };
}

export async function cancelBroadcast(businessId: string, id: string) {
  const [b] = await db
    .update(schema.broadcasts)
    .set({ status: "cancelled", finishedAt: new Date() })
    .where(and(eq(schema.broadcasts.id, id), eq(schema.broadcasts.businessId, businessId), inArray(schema.broadcasts.status, ["draft", "scheduled", "sending"])))
    .returning();
  if (b) await db.update(schema.broadcastRecipients).set({ status: "skipped", reason: "cancelled" }).where(and(eq(schema.broadcastRecipients.broadcastId, b.id), eq(schema.broadcastRecipients.status, "queued"), isNull(schema.broadcastRecipients.messageId)));
  return b ?? null;
}

// ------------------------------------------------------------------ sending

/**
 * The broadcast.dispatch job: works out the audience at the moment of sending, records every customer
 * (queued or skipped with the reason) and queues one job per one-second batch.
 */
export async function dispatchBroadcast(id: string, now = new Date()) {
  const [b] = await db
    .update(schema.broadcasts)
    .set({ status: "sending", startedAt: now })
    .where(and(eq(schema.broadcasts.id, id), eq(schema.broadcasts.status, "scheduled")))
    .returning();
  if (!b) return { skipped: "not scheduled" };
  const p = await previewBroadcast(b);
  const problem = validate(b, p);
  if (problem) {
    await db.update(schema.broadcasts).set({ status: "failed", finishedAt: new Date(), stats: { ...(b.stats as object), error: problem } }).where(eq(schema.broadcasts.id, b.id));
    const { notifyOwner } = await import("@/lib/notify");
    await notifyOwner(b.businessId, `Broadcast "${b.name}" did not go out`, `📣 Your broadcast "${b.name}" did not go out: ${problem}`).catch(() => {});
    return { failed: problem };
  }
  const rate = ratePerSecond(b.options as BroadcastOptions);
  const sendable = p.included.slice(0, p.budget.affordable);
  const overBudget = p.included.slice(p.budget.affordable);
  const rows: Array<typeof schema.broadcastRecipients.$inferInsert> = sendable.map((i, n) => ({ businessId: b.businessId, broadcastId: b.id, contactId: i.contact.id, status: "queued", batch: Math.floor(n / rate), costMicros: i.cost }));
  for (const i of overBudget) rows.push({ businessId: b.businessId, broadcastId: b.id, contactId: i.contact.id, status: "skipped", reason: "budget" });
  // Who was left out, and why, is part of the record (NDPA: we can show we didn't message them).
  const people = await db
    .select({ id: schema.contacts.id, marketingConsent: schema.contacts.marketingConsent, phone: schema.contacts.phone, email: schema.contacts.email, deletedAt: schema.contacts.deletedAt })
    .from(schema.contacts)
    .where(segmentWhere(b.businessId, await audienceRule(b)))
    .limit(50_000);
  const inc = new Set(p.included.map((i) => i.contact.id));
  const recent = await recentMarketing(b.businessId, people.filter((x) => !inc.has(x.id)).map((x) => x.id), b.id);
  for (const c of people) {
    if (inc.has(c.id)) continue;
    rows.push({ businessId: b.businessId, broadcastId: b.id, contactId: c.id, status: "skipped", reason: exclusionOf(p.kind, c, recent.get(c.id) ?? 0, p.cap) ?? "no_consent" });
  }
  for (let i = 0; i < rows.length; i += 1000) await db.insert(schema.broadcastRecipients).values(rows.slice(i, i + 1000)).onConflictDoNothing();
  const batches = sendable.length ? Math.floor((sendable.length - 1) / rate) + 1 : 0;
  for (let n = 0; n < batches; n++) {
    await enqueue("broadcast.batch", { broadcastId: b.id, batch: n }, { businessId: b.businessId, dedupeKey: `bcast:${b.id}:${n}`, lockKey: `bcast:${b.channelId}`, runAt: new Date(now.getTime() + n * 1000) });
  }
  await db
    .update(schema.broadcasts)
    .set({ stats: { audience: p.total, included: sendable.length, excluded: { ...p.excluded, ...(overBudget.length ? { budget: overBudget.length } : {}) }, estimateMicros: sendable.reduce((s, i) => s + i.cost, 0), ratePerSecond: rate, batches } })
    .where(eq(schema.broadcasts.id, b.id));
  if (!batches) await rollupBroadcast(b.id);
  return { queued: sendable.length, batches, skipped: rows.length - sendable.length };
}

async function conversationFor(channel: Channel, contactId: string) {
  const where = and(eq(schema.conversations.channelId, channel.id), eq(schema.conversations.contactId, contactId), eq(schema.conversations.kind, "dm"), isNull(schema.conversations.threadRef));
  const [existing] = await db.select().from(schema.conversations).where(where).limit(1);
  if (existing) return existing;
  const [c] = await db.insert(schema.conversations).values({ businessId: channel.businessId, channelId: channel.id, contactId, status: "waiting_customer" }).onConflictDoNothing().returning();
  return c ?? (await db.select().from(schema.conversations).where(where).limit(1))[0];
}

/** Makes sure the customer has an address on this channel kind (an imported customer may only have a phone). */
async function ensureIdentity(channel: Channel, c: Contact) {
  const address = addressFor(channel.kind, c);
  if (!address) return null;
  const handle = channel.kind === "whatsapp" ? address.replace(/^\+/, "") : address;
  const [existing] = await db
    .select({ id: schema.contactIdentities.id })
    .from(schema.contactIdentities)
    .where(and(eq(schema.contactIdentities.contactId, c.id), eq(schema.contactIdentities.channelKind, channel.kind)))
    .limit(1);
  if (!existing) await db.insert(schema.contactIdentities).values({ businessId: c.businessId, contactId: c.id, channelKind: channel.kind, handle, displayName: c.name }).onConflictDoNothing();
  return handle;
}

const STOP_LINE = "Reply STOP to stop these messages.";

/** The broadcast.batch job: one second's worth of messages. Safe to run twice. */
export async function runBatch(broadcastId: string, batch: number) {
  const [b] = await db.select().from(schema.broadcasts).where(eq(schema.broadcasts.id, broadcastId));
  if (!b || b.status !== "sending" || !b.channelId) return { skipped: "not sending" };
  const [channel] = await db.select().from(schema.channels).where(and(eq(schema.channels.id, b.channelId), eq(schema.channels.businessId, b.businessId)));
  if (!channel) return { skipped: "channel gone" };
  const [biz] = await db.select({ name: schema.businesses.name }).from(schema.businesses).where(eq(schema.businesses.id, b.businessId));
  const opts = (b.options ?? {}) as BroadcastOptions;
  const recipients = await db
    .select()
    .from(schema.broadcastRecipients)
    .where(and(eq(schema.broadcastRecipients.broadcastId, b.id), eq(schema.broadcastRecipients.batch, batch), eq(schema.broadcastRecipients.status, "queued"), isNull(schema.broadcastRecipients.messageId)));
  if (!recipients.length) return { sent: 0 };
  const contacts = await db.select().from(schema.contacts).where(inArray(schema.contacts.id, recipients.map((r) => r.contactId)));
  const byId = new Map(contacts.map((c) => [c.id, c]));
  const recent = await recentMarketing(b.businessId, contacts.map((c) => c.id), b.id);
  const products = await lastProducts(contacts.map((c) => c.id));
  const cap = frequencyCap(opts);
  const category = templateCategory(channel, b.templateName, opts);
  let sent = 0;
  for (const r of recipients) {
    const c = byId.get(r.contactId);
    // Checked again now: consent can be withdrawn (STOP) after the broadcast was scheduled.
    const why = c ? exclusionOf(channel.kind, c, recent.get(c.id) ?? 0, cap) : "deleted";
    if (why || !c) {
      await db.update(schema.broadcastRecipients).set({ status: "skipped", reason: why }).where(eq(schema.broadcastRecipients.id, r.id));
      continue;
    }
    if (channel.kind === "whatsapp") {
      const { templateAllowed } = await import("@/lib/whatsapp-costs");
      if (!(await templateAllowed(b.businessId, category, c.phone)).ok) {
        await db.update(schema.broadcastRecipients).set({ status: "skipped", reason: "budget" }).where(eq(schema.broadcastRecipients.id, r.id));
        continue;
      }
    }
    if (!(await ensureIdentity(channel, c))) {
      await db.update(schema.broadcastRecipients).set({ status: "skipped", reason: "no_address" }).where(eq(schema.broadcastRecipients.id, r.id));
      continue;
    }
    const conv = await conversationFor(channel, c.id);
    const v = personalOf(c, products.get(c.id), biz?.name);
    let text = personalise(b.body, v).trim();
    const template =
      channel.kind === "whatsapp" && b.templateName
        ? { name: b.templateName, language: opts.templateLanguage || "en", params: (opts.templateParams ?? []).map((x) => templateParam(personalise(x, v), 1000)) }
        : undefined;
    if (!text && template) text = `[Template ${template.name}] ${template.params.join(" · ")}`.trim();
    if (channel.kind !== "whatsapp" && !/\bstop\b/i.test(text)) text = `${text}\n\n${STOP_LINE}`;
    const [m] = await db
      .insert(schema.messages)
      .values({
        businessId: b.businessId,
        conversationId: conv.id,
        channelId: channel.id,
        direction: "out",
        author: "system",
        body: text,
        status: "queued",
        meta: { broadcastId: b.id, marketing: true, ...(template ? { template } : {}), ...(opts.subject ? { subject: personalise(opts.subject, v) } : {}) },
      })
      .returning();
    // Claim the recipient before sending so a re-run of this batch never sends twice.
    const claimed = await db
      .update(schema.broadcastRecipients)
      .set({ messageId: m.id, conversationId: conv.id, sentAt: new Date() })
      .where(and(eq(schema.broadcastRecipients.id, r.id), isNull(schema.broadcastRecipients.messageId)))
      .returning({ id: schema.broadcastRecipients.id });
    if (!claimed.length) {
      await db.delete(schema.messages).where(eq(schema.messages.id, m.id));
      continue;
    }
    await db.update(schema.conversations).set({ lastMessageAt: new Date(), lastPreview: `📣 ${text}`.slice(0, 140) }).where(eq(schema.conversations.id, conv.id));
    try {
      await deliver(m.id);
    } catch {
      // Retryable (429, 5xx, network): the message stays queued and the normal send job retries it.
      await enqueue("message.send", { messageId: m.id }, { businessId: b.businessId, lockKey: `send:${conv.id}`, maxAttempts: 6, runAt: new Date(Date.now() + 30_000) });
    }
    const [after] = await db.select({ status: schema.messages.status, error: schema.messages.error }).from(schema.messages).where(eq(schema.messages.id, m.id));
    const status = after?.status === "failed" ? "failed" : after?.status === "queued" ? "queued" : "sent";
    await db.update(schema.broadcastRecipients).set({ status, reason: status === "failed" ? (after?.error ?? "failed").slice(0, 300) : null }).where(eq(schema.broadcastRecipients.id, r.id));
    if (status !== "failed") sent++;
  }
  await rollupBroadcast(b.id);
  return { sent };
}

// ------------------------------------------------------------------ results

/**
 * Brings each recipient's status up to date from its message (sent → delivered → read, or failed) and
 * any reply within 7 days, then totals the broadcast. A finished broadcast is marked sent.
 */
export async function rollupBroadcast(id: string) {
  await db.execute(sql`
    update broadcast_recipients r set status = m.status, reason = case when m.status = 'failed' then left(coalesce(m.error, 'failed'), 300) else r.reason end
    from messages m
    where r.broadcast_id = ${id} and m.id = r.message_id and r.status not in ('skipped','replied')
      and m.status in ('sent','delivered','read','failed') and m.status <> r.status`);
  await db.execute(sql`
    update broadcast_recipients r set status = 'replied', replied_at = x.at
    from (
      select r2.id, min(i.created_at) as at from broadcast_recipients r2
      join messages i on i.conversation_id = r2.conversation_id and i.direction = 'in'
        and i.created_at > r2.sent_at and i.created_at < r2.sent_at + interval '${sql.raw(String(ATTRIBUTION_DAYS))} days'
      where r2.broadcast_id = ${id} and r2.replied_at is null and r2.status in ('sent','delivered','read')
      group by r2.id
    ) x
    where r.id = x.id`);
  const counts = await statusCounts(id);
  const [b] = await db.select().from(schema.broadcasts).where(eq(schema.broadcasts.id, id));
  if (!b) return null;
  const done = b.status === "sending" && !counts.queued;
  await db
    .update(schema.broadcasts)
    .set({ stats: { ...(b.stats as object), counts }, ...(done ? { status: "sent", finishedAt: new Date() } : {}) })
    .where(eq(schema.broadcasts.id, id));
  return counts;
}

async function statusCounts(id: string) {
  const r = await db.execute<{ status: string; n: number }>(sql`select status, count(*)::int as n from broadcast_recipients where broadcast_id = ${id} group by status`);
  const c: Record<string, number> = { queued: 0, sent: 0, delivered: 0, read: 0, replied: 0, failed: 0, skipped: 0 };
  for (const row of r.rows) c[row.status] = Number(row.n);
  return c;
}

/** Delivered/read/replied rates and the orders and money within 7 days of each customer's message. */
export async function broadcastResults(businessId: string, id: string) {
  const [b] = await db.select().from(schema.broadcasts).where(and(eq(schema.broadcasts.id, id), eq(schema.broadcasts.businessId, businessId)));
  if (!b) return null;
  const c = await statusCounts(id);
  const reached = c.sent + c.delivered + c.read + c.replied;
  const attempted = reached + c.failed;
  const delivered = c.delivered + c.read + c.replied;
  const read = c.read + c.replied;
  const rate = (n: number, d: number) => (d ? Math.round((n / d) * 1000) / 10 : 0);
  const a = await db.execute<{ orders: number; revenue: number; value: number; buyers: number }>(sql`
    select count(distinct o.id)::int as orders, coalesce(sum(o.paid),0)::bigint as revenue, coalesce(sum(o.total),0)::bigint as value, count(distinct o.contact_id)::int as buyers
    from broadcast_recipients r join orders o on o.contact_id = r.contact_id and o.business_id = r.business_id
    where r.broadcast_id = ${id} and r.sent_at is not null and r.status not in ('failed','skipped')
      and o.created_at >= r.sent_at and o.created_at < r.sent_at + interval '${sql.raw(String(ATTRIBUTION_DAYS))} days' and o.status <> 'cancelled'`);
  const row = a.rows[0];
  const cost = await db.execute<{ c: number }>(sql`
    select coalesce(sum(coalesce((m.pricing->>'costMicros')::bigint, r.cost_micros)),0)::bigint as c
    from broadcast_recipients r left join messages m on m.id = r.message_id
    where r.broadcast_id = ${id} and r.status not in ('skipped','failed','queued')`);
  return {
    broadcast: b,
    counts: c,
    attempted,
    rates: { delivered: rate(delivered, attempted), read: rate(read, attempted), replied: rate(c.replied, attempted), failed: rate(c.failed, attempted) },
    attribution: { orders: Number(row?.orders ?? 0), buyers: Number(row?.buyers ?? 0), revenue: Number(row?.revenue ?? 0), value: Number(row?.value ?? 0), days: ATTRIBUTION_DAYS },
    costMicros: Number(cost.rows[0]?.c ?? 0),
  };
}

/** For the sweep: broadcasts whose time has come, and recent ones whose figures should be refreshed. */
export async function sweepBroadcasts() {
  const due = await db.execute<{ id: string; business_id: string }>(sql`select id, business_id from broadcasts where status = 'scheduled' and scheduled_at <= now() limit 50`);
  for (const r of due.rows) await enqueue("broadcast.dispatch", { broadcastId: r.id }, { businessId: r.business_id, dedupeKey: `bcast:${r.id}` });
  const recent = await db.execute<{ id: string }>(sql`
    select id from broadcasts where status in ('sending','sent') and coalesce(finished_at, started_at, created_at) > now() - interval '8 days'
    order by random() limit 5`);
  for (const r of recent.rows) await rollupBroadcast(r.id);
  return due.rows.length;
}

/** How the message reads for a few real customers, before sending. */
export async function sampleMessages(b: Broadcast, contacts: Contact[], businessName: string) {
  const opts = (b.options ?? {}) as BroadcastOptions;
  const products = await lastProducts(contacts.map((c) => c.id));
  return contacts.map((c) => {
    const v = personalOf(c, products.get(c.id), businessName);
    return { contact: c, body: personalise(b.body, v), params: (opts.templateParams ?? []).map((x) => personalise(x, v)), subject: opts.subject ? personalise(opts.subject, v) : undefined };
  });
}
