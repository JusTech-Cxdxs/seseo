import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { allowedFact } from "@/lib/agent/memory";
import { chat, llmAvailable, textOf } from "@/lib/ai/llm";
import { formatMoney } from "@/lib/money";
import { redact } from "@/lib/redact";

/**
 * Customer memory beyond single facts: a short summary of the whole relationship, kept up to date after
 * conversations, and merging two records that turn out to be the same person.
 */

/** Plain summary from what we know, used without a model and as the model's starting point. */
export function factSummary(c: { name: string | null; city: string | null; stage: string; lifetimeValue: number }, facts: Array<{ label: string; value: string }>, orders: Array<{ status: string; items: Array<{ name: string }> }>, currency = "NGN") {
  const parts: string[] = [];
  parts.push(`${c.name ?? "Customer"}${c.city ? ` in ${c.city}` : ""}, ${c.stage}${c.lifetimeValue ? `, has spent ${formatMoney(c.lifetimeValue, currency)}` : ""}.`);
  const bought = orders.filter((o) => o.status === "paid").flatMap((o) => o.items.map((i) => i.name));
  const open = orders.filter((o) => o.status === "pending" || o.status === "part_paid").flatMap((o) => o.items.map((i) => i.name));
  if (bought.length) parts.push(`Bought: ${[...new Set(bought)].slice(0, 4).join(", ")}.`);
  if (open.length) parts.push(`Waiting to pay for: ${[...new Set(open)].slice(0, 3).join(", ")}.`);
  const useful = facts.filter((f) => f.label !== "Interested in" && f.label !== "Pending booking").slice(0, 6);
  if (useful.length) parts.push(useful.map((f) => `${f.label}: ${f.value}`).join("; ") + ".");
  return parts.join(" ").slice(0, 600);
}

/** The contact.summarize job: refresh the summary after a conversation has settled. */
export async function summarizeContact(contactId: string) {
  const [c] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, contactId));
  if (!c || c.deletedAt) return null;
  const [biz] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, c.businessId));
  const facts = await db.select().from(schema.contactFacts).where(eq(schema.contactFacts.contactId, contactId)).orderBy(desc(schema.contactFacts.createdAt)).limit(30);
  const orders = await db.select().from(schema.orders).where(eq(schema.orders.contactId, contactId)).orderBy(desc(schema.orders.createdAt)).limit(10);
  let summary = factSummary(c, facts, orders, biz.currency);
  if (llmAvailable()) {
    const msgs = await db
      .select({ direction: schema.messages.direction, body: schema.messages.body })
      .from(schema.messages)
      .innerJoin(schema.conversations, eq(schema.conversations.id, schema.messages.conversationId))
      .where(eq(schema.conversations.contactId, contactId))
      .orderBy(desc(schema.messages.createdAt))
      .limit(30);
    try {
      const r = await chat({
        system:
          "You keep a sales team's note about one customer. Write at most three short sentences: who they are, what they want or bought, what matters to them (preferences, timing, objections), and the next sensible step. Use only the material given. Never include health, religion, ethnicity, politics, card or account numbers.",
        messages: [{ role: "user", content: `Known: ${summary}\n\nRecent messages (newest first):\n${msgs.map((m) => `${m.direction === "in" ? "Customer" : "Us"}: ${redact(m.body).slice(0, 300)}`).join("\n")}` }],
        fast: true,
        maxTokens: 220,
      });
      const text = textOf(r.content).trim();
      if (text && allowedFact({ label: "summary", value: text.slice(0, 290) })) summary = text.slice(0, 600);
    } catch (e) {
      console.error("[memory] summary model failed", e instanceof Error ? e.message : e);
    }
  }
  await db.update(schema.contacts).set({ summary, updatedAt: new Date() }).where(eq(schema.contacts.id, contactId));
  return summary;
}

/**
 * Two records are the same person (they wrote on Instagram and later on WhatsApp). Everything moves to
 * `keepId`; the other record is marked merged so links to it still resolve. Both must be in the business.
 */
export async function mergeContacts(businessId: string, keepId: string, mergeId: string) {
  if (keepId === mergeId) throw new Error("Pick two different customers.");
  return db.transaction(async (tx) => {
    const rows = await tx.select().from(schema.contacts).where(and(eq(schema.contacts.businessId, businessId), inArray(schema.contacts.id, [keepId, mergeId])));
    const keep = rows.find((r) => r.id === keepId);
    const other = rows.find((r) => r.id === mergeId);
    if (!keep || !other) throw new Error("Customer not found in this business.");
    if (other.mergedInto) throw new Error("That record was already merged.");

    // Conversations on the same channel would collide: move the messages into the kept conversation.
    const keepConvs = await tx.select().from(schema.conversations).where(eq(schema.conversations.contactId, keepId));
    const otherConvs = await tx.select().from(schema.conversations).where(eq(schema.conversations.contactId, mergeId));
    for (const oc of otherConvs) {
      const twin = keepConvs.find((k) => k.channelId === oc.channelId && k.kind === oc.kind && (k.threadRef ?? null) === (oc.threadRef ?? null));
      if (twin) {
        await tx.update(schema.messages).set({ conversationId: twin.id }).where(eq(schema.messages.conversationId, oc.id));
        await tx.update(schema.notes).set({ conversationId: twin.id }).where(eq(schema.notes.conversationId, oc.id));
        await tx
          .update(schema.conversations)
          .set({ lastInboundAt: sql`greatest(${schema.conversations.lastInboundAt}, ${oc.lastInboundAt})`, lastMessageAt: sql`greatest(${schema.conversations.lastMessageAt}, ${oc.lastMessageAt})` })
          .where(eq(schema.conversations.id, twin.id));
        await tx.delete(schema.conversations).where(eq(schema.conversations.id, oc.id));
      } else {
        await tx.update(schema.conversations).set({ contactId: keepId }).where(eq(schema.conversations.id, oc.id));
      }
    }
    await tx.update(schema.contactIdentities).set({ contactId: keepId }).where(eq(schema.contactIdentities.contactId, mergeId));
    for (const t of [schema.orders, schema.payments, schema.bookings, schema.followUps] as const) {
      await tx.update(t).set({ contactId: keepId }).where(eq(t.contactId, mergeId));
    }
    // Facts: keep the kept record's value where both have the same label.
    const keepLabels = new Set((await tx.select({ label: schema.contactFacts.label }).from(schema.contactFacts).where(eq(schema.contactFacts.contactId, keepId))).map((f) => f.label));
    const otherFacts = await tx.select().from(schema.contactFacts).where(eq(schema.contactFacts.contactId, mergeId));
    for (const f of otherFacts) {
      if (keepLabels.has(f.label)) await tx.delete(schema.contactFacts).where(eq(schema.contactFacts.id, f.id));
      else await tx.update(schema.contactFacts).set({ contactId: keepId }).where(eq(schema.contactFacts.id, f.id));
    }
    await tx
      .update(schema.contacts)
      .set({
        name: keep.name ?? other.name,
        phone: keep.phone ?? other.phone,
        email: keep.email ?? other.email,
        birthday: keep.birthday ?? other.birthday,
        city: keep.city ?? other.city,
        tags: [...new Set([...(keep.tags ?? []), ...(other.tags ?? [])])],
        lifetimeValue: keep.lifetimeValue + other.lifetimeValue,
        marketingConsent: keep.marketingConsent === false || other.marketingConsent === false ? false : (keep.marketingConsent ?? other.marketingConsent),
        updatedAt: new Date(),
      })
      .where(eq(schema.contacts.id, keepId));
    await tx.update(schema.contacts).set({ mergedInto: keepId, phone: null, email: null, deletedAt: new Date() }).where(eq(schema.contacts.id, mergeId));
    return keepId;
  });
}

/** Likely duplicates for a customer: same phone, same email, or same name in the business. */
export async function possibleDuplicates(businessId: string, contactId: string) {
  const [c] = await db.select().from(schema.contacts).where(and(eq(schema.contacts.id, contactId), eq(schema.contacts.businessId, businessId)));
  if (!c) return [];
  const r = await db.execute<{ id: string; name: string | null; phone: string | null; email: string | null }>(sql`
    select id, name, phone, email from contacts
    where business_id = ${businessId} and id <> ${contactId} and deleted_at is null and merged_into is null
      and ((${c.phone}::text is not null and phone = ${c.phone}) or (${c.email}::text is not null and email = ${c.email})
           or (${c.name}::text is not null and length(${c.name}) > 3 and lower(name) = lower(${c.name})))
    limit 10`);
  return r.rows;
}
