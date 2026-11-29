import { and, asc, eq, inArray } from "drizzle-orm";
import { db, schema } from "@/db";
import { audit } from "@/lib/audit";
import { currentWorkspace } from "@/lib/auth";
import { can } from "@/lib/permissions";

export const dynamic = "force-dynamic";

/** NDPA 2023 access request: everything this business holds about one person, as JSON. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const ws = await currentWorkspace();
  if (!ws?.business || !ws.account) return new Response("Please sign in.", { status: 401 });
  if (!can(ws.role, "customers.export")) return new Response("Your role does not allow downloading customer data.", { status: 403 });
  const { id } = await params;
  const biz = ws.business.id;
  const [contact] = await db.select().from(schema.contacts).where(and(eq(schema.contacts.id, id), eq(schema.contacts.businessId, biz)));
  if (!contact) return new Response("Customer not found.", { status: 404 });

  const [identities, facts, conversations, orders, payments, bookings, followUps] = await Promise.all([
    db.select().from(schema.contactIdentities).where(and(eq(schema.contactIdentities.contactId, id), eq(schema.contactIdentities.businessId, biz))),
    db.select().from(schema.contactFacts).where(and(eq(schema.contactFacts.contactId, id), eq(schema.contactFacts.businessId, biz))),
    db.select().from(schema.conversations).where(and(eq(schema.conversations.contactId, id), eq(schema.conversations.businessId, biz))),
    db.select().from(schema.orders).where(and(eq(schema.orders.contactId, id), eq(schema.orders.businessId, biz))),
    db.select().from(schema.payments).where(and(eq(schema.payments.contactId, id), eq(schema.payments.businessId, biz))),
    db.select().from(schema.bookings).where(and(eq(schema.bookings.contactId, id), eq(schema.bookings.businessId, biz))),
    db.select().from(schema.followUps).where(and(eq(schema.followUps.contactId, id), eq(schema.followUps.businessId, biz))),
  ]);
  const convIds = conversations.map((c) => c.id);
  const messages = convIds.length
    ? await db
        .select({
          id: schema.messages.id,
          conversationId: schema.messages.conversationId,
          direction: schema.messages.direction,
          author: schema.messages.author,
          body: schema.messages.body,
          attachments: schema.messages.attachments,
          status: schema.messages.status,
          createdAt: schema.messages.createdAt,
        })
        .from(schema.messages)
        .where(and(inArray(schema.messages.conversationId, convIds), eq(schema.messages.businessId, biz)))
        .orderBy(asc(schema.messages.createdAt))
    : [];

  const body = {
    exportedAt: new Date().toISOString(),
    business: { name: ws.business.name },
    note: "All personal data this business holds about this person in Seseo (NDPA 2023 access request). Money amounts are in minor units (kobo for NGN).",
    contact: {
      id: contact.id,
      name: contact.name,
      phone: contact.phone,
      email: contact.email,
      birthday: contact.birthday,
      language: contact.language,
      city: contact.city,
      stage: contact.stage,
      tags: contact.tags,
      summary: contact.summary,
      lifetimeValue: contact.lifetimeValue,
      marketingConsent: contact.marketingConsent,
      consentAt: contact.consentAt,
      source: contact.source,
      lastSeenAt: contact.lastSeenAt,
      createdAt: contact.createdAt,
      deletedAt: contact.deletedAt,
    },
    identities: identities.map((i) => ({ channel: i.channelKind, handle: i.handle, displayName: i.displayName, createdAt: i.createdAt })),
    facts: facts.map((f) => ({ kind: f.kind, label: f.label, value: f.value, addedBy: f.addedBy, createdAt: f.createdAt })),
    conversations: conversations.map((c) => ({
      id: c.id,
      kind: c.kind,
      status: c.status,
      createdAt: c.createdAt,
      referral: c.referral,
      messages: messages.filter((m) => m.conversationId === c.id).map((m) => ({ direction: m.direction, author: m.author, body: m.body, attachments: m.attachments, status: m.status, createdAt: m.createdAt })),
    })),
    orders: orders.map((o) => ({ reference: o.reference, items: o.items, total: o.total, paid: o.paid, currency: o.currency, status: o.status, schedule: o.schedule, createdAt: o.createdAt })),
    payments: payments.map((p) => ({ reference: p.reference, provider: p.provider, amount: p.amount, currency: p.currency, status: p.status, paidAt: p.paidAt, createdAt: p.createdAt })),
    bookings: bookings.map((b) => ({ reference: b.reference, startsAt: b.startsAt, endsAt: b.endsAt, status: b.status, notes: b.notes, createdAt: b.createdAt })),
    followUps: followUps.map((f) => ({ kind: f.kind, dueAt: f.dueAt, status: f.status, brief: f.brief, result: f.result })),
  };
  await audit({ accountId: ws.account.id, businessId: biz, actor: ws.user.id, action: "contact.data_export", target: id });
  return new Response(JSON.stringify(body, null, 2), {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="customer-${id.slice(0, 8)}-data.json"`,
      "cache-control": "no-store",
    },
  });
}
