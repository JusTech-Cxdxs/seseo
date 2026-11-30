import { and, asc, desc, eq, gte, inArray, ne, notInArray } from "drizzle-orm";
import { db, schema } from "@/db";
import { readPlaybook, type Playbook } from "./playbook";

/** Everything the agent may see for one reply. Nothing from another business can be loaded here. */
export type AgentContext = Awaited<ReturnType<typeof loadContext>>;

export async function loadContext(conversationId: string) {
  const [conv] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, conversationId));
  if (!conv) return null;
  const businessId = conv.businessId;
  const [[business], [channel], [contact]] = await Promise.all([
    db.select().from(schema.businesses).where(eq(schema.businesses.id, businessId)),
    db.select().from(schema.channels).where(eq(schema.channels.id, conv.channelId)),
    db.select().from(schema.contacts).where(eq(schema.contacts.id, conv.contactId)),
  ]);
  const [history, facts, products, knowledge, orders, bookings, bookingTypes, otherChannels] = await Promise.all([
    db.select().from(schema.messages).where(and(eq(schema.messages.conversationId, conversationId), notInArray(schema.messages.status, ["discarded"]))).orderBy(desc(schema.messages.createdAt)).limit(24),
    db.select().from(schema.contactFacts).where(eq(schema.contactFacts.contactId, conv.contactId)).orderBy(desc(schema.contactFacts.createdAt)).limit(40),
    db.select().from(schema.products).where(and(eq(schema.products.businessId, businessId), eq(schema.products.active, true))).orderBy(asc(schema.products.name)).limit(400),
    db.select().from(schema.knowledge).where(and(eq(schema.knowledge.businessId, businessId), eq(schema.knowledge.approved, true))).limit(200),
    db.select().from(schema.orders).where(and(eq(schema.orders.contactId, conv.contactId), ne(schema.orders.status, "cancelled"))).orderBy(desc(schema.orders.createdAt)).limit(5),
    db
      .select()
      .from(schema.bookings)
      .where(and(eq(schema.bookings.contactId, conv.contactId), gte(schema.bookings.startsAt, new Date(Date.now() - 86400_000)), inArray(schema.bookings.status, ["requested", "confirmed"])))
      .limit(5),
    db.select().from(schema.bookingTypes).where(and(eq(schema.bookingTypes.businessId, businessId), eq(schema.bookingTypes.active, true))),
    // Other conversations of the same person (other channels) so the agent knows the whole relationship.
    db
      .select({ id: schema.conversations.id, channelId: schema.conversations.channelId, lastPreview: schema.conversations.lastPreview, lastMessageAt: schema.conversations.lastMessageAt })
      .from(schema.conversations)
      .where(and(eq(schema.conversations.contactId, conv.contactId), ne(schema.conversations.id, conversationId)))
      .orderBy(desc(schema.conversations.lastMessageAt))
      .limit(5),
  ]);
  const payments = orders.length
    ? await db.select().from(schema.payments).where(inArray(schema.payments.orderId, orders.map((o) => o.id)))
    : [];
  const playbook: Playbook = readPlaybook(business.playbook);
  // How this business collects money (lib/payments/collections.ts); null = defaults (no account numbers).
  const [collections] = await db.select().from(schema.collectionSettings).where(eq(schema.collectionSettings.businessId, businessId));
  const [virtualAccount] = await db.select().from(schema.virtualAccounts).where(and(eq(schema.virtualAccounts.businessId, businessId), eq(schema.virtualAccounts.contactId, conv.contactId))).limit(1);
  return { conv, business, channel, contact, history: history.reverse(), facts, products, knowledge, orders, payments, bookings, bookingTypes, otherChannels, playbook, collections: collections ?? null, virtualAccount: virtualAccount ?? null };
}

/** Simple relevance search over a small catalogue: words in name, category, attributes and description. */
export function searchProducts<T extends { name: string; category: string | null; description: string; attributes: Record<string, string>; sku: string | null }>(products: T[], query: string, limit = 5): T[] {
  const words = query
    .toLowerCase()
    .split(/[^a-z0-9.]+/)
    .filter((w) => w.length > 1 && !STOP.has(w));
  if (!words.length) return products.slice(0, limit);
  const scored = products.map((p) => {
    const name = `${p.name} ${p.sku ?? ""}`.toLowerCase();
    const rest = `${p.category ?? ""} ${Object.entries(p.attributes ?? {}).map(([k, v]) => `${k} ${v}`).join(" ")} ${p.description}`.toLowerCase();
    let score = 0;
    for (const w of words) {
      if (name.includes(w)) score += 3;
      else if (rest.includes(w)) score += 1;
    }
    return { p, score };
  });
  return scored
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.p);
}

export function searchKnowledge<T extends { title: string; body: string; tags: string[] }>(items: T[], query: string, limit = 3): T[] {
  const words = query.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !STOP.has(w));
  return items
    .map((k) => {
      const t = `${k.title} ${k.tags.join(" ")}`.toLowerCase();
      const b = k.body.toLowerCase();
      return { k, score: words.reduce((s, w) => s + (t.includes(w) ? 3 : b.includes(w) ? 1 : 0), 0) };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.k);
}

const STOP = new Set(["the", "and", "for", "you", "your", "how", "much", "what", "is", "are", "do", "does", "have", "please", "abeg", "can", "i", "me", "my", "want", "need", "price", "cost", "about", "this", "that", "with", "of", "to", "a", "an", "in", "on", "it", "dey", "na", "wetin", "una", "get", "any", "show", "tell", "info", "information", "hello", "hi"]);
