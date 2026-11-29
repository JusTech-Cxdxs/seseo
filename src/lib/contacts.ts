import { and, eq, isNull, or } from "drizzle-orm";
import { db, schema } from "@/db";
import { allowedFact } from "@/lib/agent/memory";
import { emit } from "@/lib/events";
import { normalizePhone } from "@/lib/phone";

/** Create or update a customer from another system (EJO, a website form, an import), matched by phone or email. */
export async function upsertContact(
  businessId: string,
  input: { name?: string; phone?: string; email?: string; birthday?: string; city?: string; tags?: string[]; marketingConsent?: boolean; facts?: Record<string, string>; source?: Record<string, unknown>; externalRef?: string },
  country = "NG",
) {
  const phone = normalizePhone(input.phone, country);
  const email = input.email?.trim().toLowerCase() || null;
  if (!phone && !email) throw new Error("A phone number or an email is needed.");
  const match = await db
    .select()
    .from(schema.contacts)
    .where(and(eq(schema.contacts.businessId, businessId), isNull(schema.contacts.deletedAt), or(phone ? eq(schema.contacts.phone, phone) : undefined, email ? eq(schema.contacts.email, email) : undefined)))
    .limit(1);
  let contact = match[0];
  const patch = {
    ...(input.name ? { name: input.name.slice(0, 120) } : {}),
    ...(phone ? { phone } : {}),
    ...(email ? { email } : {}),
    ...(input.birthday && /^\d{4}-\d{2}-\d{2}$/.test(input.birthday) ? { birthday: input.birthday } : {}),
    ...(input.city ? { city: input.city.slice(0, 80) } : {}),
    ...(input.marketingConsent !== undefined ? { marketingConsent: input.marketingConsent, consentAt: new Date() } : {}),
  };
  if (contact) {
    const tags = [...new Set([...(contact.tags ?? []), ...(input.tags ?? [])])].slice(0, 50);
    [contact] = await db.update(schema.contacts).set({ ...patch, tags, updatedAt: new Date() }).where(eq(schema.contacts.id, contact.id)).returning();
    await emit(businessId, "contact.updated", { contactId: contact.id });
  } else {
    [contact] = await db
      .insert(schema.contacts)
      .values({ businessId, ...patch, tags: input.tags ?? [], source: { ...(input.source ?? {}), ...(input.externalRef ? { externalRef: input.externalRef } : {}) } })
      .returning();
    await emit(businessId, "contact.created", { contactId: contact.id, name: contact.name, phone: contact.phone, email: contact.email });
  }
  if (phone) {
    await db.insert(schema.contactIdentities).values({ businessId, contactId: contact.id, channelKind: "whatsapp", handle: phone.slice(1), displayName: contact.name }).onConflictDoNothing();
  }
  if (email) await db.insert(schema.contactIdentities).values({ businessId, contactId: contact.id, channelKind: "email", handle: email, displayName: contact.name }).onConflictDoNothing();
  for (const [label, value] of Object.entries(input.facts ?? {}).slice(0, 30)) {
    if (!allowedFact({ label, value: String(value) })) continue;
    await db
      .insert(schema.contactFacts)
      .values({ businessId, contactId: contact.id, label: label.slice(0, 60), value: String(value).slice(0, 300), addedBy: "import", kind: "other" })
      .onConflictDoUpdate({ target: [schema.contactFacts.contactId, schema.contactFacts.label], set: { value: String(value).slice(0, 300) } });
  }
  return contact;
}

/** The conversation for a customer on a channel kind, created when missing (for outbound starts). */
export async function conversationOn(businessId: string, contactId: string, kind: string) {
  const [channel] = await db.select().from(schema.channels).where(and(eq(schema.channels.businessId, businessId), eq(schema.channels.kind, kind), eq(schema.channels.status, "active"))).limit(1);
  if (!channel) return null;
  const [existing] = await db
    .select()
    .from(schema.conversations)
    .where(and(eq(schema.conversations.channelId, channel.id), eq(schema.conversations.contactId, contactId), eq(schema.conversations.kind, "dm")));
  if (existing) return existing;
  const [c] = await db.insert(schema.conversations).values({ businessId, channelId: channel.id, contactId, status: "waiting_customer" }).onConflictDoNothing().returning();
  return c ?? (await db.select().from(schema.conversations).where(and(eq(schema.conversations.channelId, channel.id), eq(schema.conversations.contactId, contactId), eq(schema.conversations.kind, "dm"))))[0];
}
