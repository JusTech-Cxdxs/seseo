import { and, eq, inArray, lte, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { checkReply, MAX_LENGTH } from "@/lib/agent/guardrails";
import { readPlaybook } from "@/lib/agent/playbook";
import { writeFollowUp } from "@/lib/agent/engine";
import { adapter, inWindow } from "@/lib/channels";
import { sendMessage } from "@/lib/conversations";
import { env } from "@/lib/env";
import { owedOn } from "@/lib/payments/schedule";
import { localDay } from "@/lib/time";

/**
 * Runs one due follow-up. Inside the platform's 24-hour window the agent writes a free-form message;
 * outside it, WhatsApp needs an approved template (set per kind on the channel), otherwise the follow-up
 * is skipped with the reason shown, never sent against the rules.
 */
export async function runFollowUp(id: string) {
  const [f] = await db.select().from(schema.followUps).where(eq(schema.followUps.id, id));
  if (!f || f.status !== "pending") return;
  const [contact] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, f.contactId));
  if (!contact || contact.deletedAt) return finish(id, "skipped", "customer removed");
  // Marketing-style follow-ups need consent; service ones (booking and payment reminders) do not.
  if (["birthday", "reengage"].includes(f.kind) && contact.marketingConsent !== true) return finish(id, "skipped", "no marketing consent");

  let conversationId = f.conversationId;
  if (!conversationId) {
    const [c] = await db
      .select({ id: schema.conversations.id })
      .from(schema.conversations)
      .where(and(eq(schema.conversations.contactId, f.contactId), eq(schema.conversations.kind, "dm")))
      .orderBy(sql`last_inbound_at desc nulls last`)
      .limit(1);
    conversationId = c?.id ?? null;
  }
  if (!conversationId) return finish(id, "skipped", "no conversation to send in");
  const [conv] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, conversationId));
  const [channel] = await db.select().from(schema.channels).where(eq(schema.channels.id, conv.channelId));
  if (conv.mode === "human" && f.kind === "nudge") return finish(id, "skipped", "a person is handling this chat");

  const templates = ((channel.config as { templates?: Record<string, string> }).templates ?? {}) as Record<string, string>;
  const open = inWindow(channel.kind, conv.lastInboundAt);
  if (!open && !templates[f.kind] && !f.templateName) return finish(id, "skipped", `outside the ${adapter(channel.kind).windowHours}h window and no template set for ${f.kind}`);

  const text = f.fixedText ?? (await writeFollowUp(conversationId, f.brief)) ?? f.brief;
  const [biz] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, f.businessId));
  const products = await db.select({ price: schema.products.price }).from(schema.products).where(eq(schema.products.businessId, f.businessId));
  const orders = await db.select({ total: schema.orders.total, paid: schema.orders.paid, schedule: schema.orders.schedule }).from(schema.orders).where(eq(schema.orders.contactId, f.contactId));
  const pays = await db.select({ amount: schema.payments.amount, link: schema.payments.linkUrl }).from(schema.payments).where(eq(schema.payments.contactId, f.contactId));
  const hosts = new Set([new URL(env.appUrl).hostname, "checkout.paystack.com", "paystack.com", "checkout.flutterwave.com", "flutterwave.com"]);
  const site = readPlaybook(biz.playbook).website;
  for (const u of [site && (site.startsWith("http") ? site : `https://${site}`), ...pays.map((p) => p.link)]) {
    try {
      if (u) hosts.add(new URL(u).hostname);
    } catch {}
  }
  const check = checkReply(text, {
    allowedHosts: [...hosts],
    knownAmounts: [
      ...products.map((p) => p.price),
      ...orders.flatMap((o) => [o.total, o.total - o.paid, o.paid, ...o.schedule.flatMap((s) => [s.amount, s.lateFee ?? 0, owedOn(s) - (s.paid ?? 0)])]),
      ...pays.map((p) => p.amount),
    ],
    paymentConfirmed: false,
    maxLength: MAX_LENGTH[channel.kind] ?? 1000,
  });
  if (!check.ok) return finish(id, "failed", `held back: ${check.reason}`);
  const templateName = open ? undefined : (f.templateName ?? templates[f.kind]);
  await sendMessage(
    conversationId,
    { text: check.text, template: templateName ? { name: templateName, language: "en", params: [contact.name?.split(" ")[0] ?? "there", check.text.slice(0, 900)] } : undefined },
    { author: "ai", meta: { followUp: f.kind }, draft: readPlaybook(biz.playbook).replyMode === "approve_all" },
  );
  return finish(id, "sent", null);
}

async function finish(id: string, status: string, result: string | null) {
  await db.update(schema.followUps).set({ status, result }).where(eq(schema.followUps.id, id));
}

export async function dueFollowUps(limit = 200) {
  return db
    .select({ id: schema.followUps.id, businessId: schema.followUps.businessId })
    .from(schema.followUps)
    .where(and(eq(schema.followUps.status, "pending"), lte(schema.followUps.dueAt, new Date())))
    .limit(limit);
}

/** Once a day per business: birthday greetings for customers who agreed to hear from the business. */
export async function planBirthdays(businessId: string) {
  const [biz] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, businessId));
  if (!readPlaybook(biz.playbook).birthdayGreetings) return 0;
  const today = localDay(new Date(), biz.timezone);
  const people = await db
    .select({ id: schema.contacts.id, name: schema.contacts.name })
    .from(schema.contacts)
    .where(and(eq(schema.contacts.businessId, businessId), eq(schema.contacts.marketingConsent, true), sql`to_char(${schema.contacts.birthday}, 'MM-DD') = ${today.slice(5)}`));
  if (!people.length) return 0;
  const already = await db
    .select({ contactId: schema.followUps.contactId })
    .from(schema.followUps)
    .where(and(eq(schema.followUps.kind, "birthday"), inArray(schema.followUps.contactId, people.map((p) => p.id)), sql`${schema.followUps.createdAt} > now() - interval '300 days'`));
  const skip = new Set(already.map((a) => a.contactId));
  let n = 0;
  for (const p of people) {
    if (skip.has(p.id)) continue;
    await db.insert(schema.followUps).values({
      businessId,
      contactId: p.id,
      kind: "birthday",
      dueAt: new Date(),
      brief: `Wish ${p.name?.split(" ")[0] ?? "them"} a happy birthday from ${biz.name}. Warm and personal, using what you know about them. No hard sell.`,
      cancelOn: [],
      createdBy: "system",
    });
    n++;
  }
  return n;
}
