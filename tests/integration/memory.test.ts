import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db, pool, schema } from "@/db";
import { handleInbound } from "@/lib/conversations";
import { factSummary, mergeContacts, possibleDuplicates, summarizeContact } from "@/lib/memory";
import { createAccount } from "@/lib/onboarding";

let biz: string;
let other: string;
let wa: string;
let ig: string;

beforeAll(async () => {
  const a = await createAccount({ name: "O", email: `${randomUUID()}@example.com`, passwordHash: "x", businessName: "Mem Co", industry: "retail" });
  const b = await createAccount({ name: "O", email: `${randomUUID()}@example.com`, passwordHash: "x", businessName: "Other Co", industry: "retail" });
  biz = a.business.id;
  other = b.business.id;
  wa = `PN${randomUUID().slice(0, 8)}`;
  ig = `IG${randomUUID().slice(0, 8)}`;
  await db.insert(schema.channels).values([
    { businessId: biz, kind: "whatsapp", name: "WA", externalId: wa },
    { businessId: biz, kind: "instagram", name: "IG", externalId: ig },
  ]);
});
afterAll(() => pool.end());

describe("summaries", () => {
  it("summarises from facts and orders without a model", async () => {
    const s = factSummary({ name: "Ada", city: "Enugu", stage: "customer", lifetimeValue: 45_000_00 }, [{ label: "Colour preference", value: "red" }, { label: "Interested in", value: "uuid" }], [{ status: "paid", items: [{ name: "Adire set" }] }]);
    expect(s).toBe("Ada in Enugu, customer, has spent ₦45,000. Bought: Adire set. Colour preference: red.");
  });
  it("writes the summary onto the customer", async () => {
    const r = await handleInbound({ type: "message", channelKind: "whatsapp", channelExternalId: wa, from: { handle: "2348037770001", name: "Ngozi" }, externalId: randomUUID(), text: "I prefer white and my budget is ₦50k", attachments: [], at: new Date() });
    const [c] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, r.conversationId!));
    const s = await summarizeContact(c.contactId);
    expect(s).toContain("Colour preference: white");
    const [contact] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, c.contactId));
    expect(contact.summary).toBe(s);
  });
});

describe("merging the same person from two channels", () => {
  it("moves chats, facts, orders and identities onto one record", async () => {
    const w = await handleInbound({ type: "message", channelKind: "whatsapp", channelExternalId: wa, from: { handle: "2348037770002", name: "Kola Ade", phone: "+2348037770002" }, externalId: randomUUID(), text: "My budget is ₦80k", attachments: [], at: new Date() });
    const i = await handleInbound({ type: "message", channelKind: "instagram", channelExternalId: ig, from: { handle: "IGSID-KOLA", name: "Kola Ade" }, externalId: randomUUID(), text: "I prefer black", attachments: [], at: new Date() });
    const [cw] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, w.conversationId!));
    const [ci] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, i.conversationId!));
    expect(cw.contactId).not.toBe(ci.contactId);
    const dupes = await possibleDuplicates(biz, cw.contactId);
    expect(dupes.map((d) => d.id)).toContain(ci.contactId);
    await db.insert(schema.orders).values({ businessId: biz, reference: `SO-T-${randomUUID().slice(0, 6)}`, contactId: ci.contactId, items: [], subtotal: 100, total: 100 });

    await mergeContacts(biz, cw.contactId, ci.contactId);
    const facts = await db.select().from(schema.contactFacts).where(eq(schema.contactFacts.contactId, cw.contactId));
    expect(facts.map((f) => f.label).sort()).toEqual(["Budget", "Colour preference"]);
    const [moved] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, ci.id));
    expect(moved.contactId).toBe(cw.contactId);
    const orders = await db.select().from(schema.orders).where(eq(schema.orders.contactId, cw.contactId));
    expect(orders).toHaveLength(1);
    const [gone] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, ci.contactId));
    expect(gone.mergedInto).toBe(cw.contactId);
    // A new Instagram message from the same person now lands on the merged record.
    const again = await handleInbound({ type: "message", channelKind: "instagram", channelExternalId: ig, from: { handle: "IGSID-KOLA" }, externalId: randomUUID(), text: "hello again", attachments: [], at: new Date() });
    const [ca] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, again.conversationId!));
    expect(ca.contactId).toBe(cw.contactId);
  });

  it("refuses to merge across businesses", async () => {
    const [x] = await db.insert(schema.contacts).values({ businessId: other, name: "X" }).returning();
    const [y] = await db.insert(schema.contacts).values({ businessId: biz, name: "Y" }).returning();
    await expect(mergeContacts(biz, y.id, x.id)).rejects.toThrow(/not found/);
    const n = await db.execute(sql`select count(*)::int as n from contacts where id = ${x.id} and merged_into is null`);
    expect(Number(n.rows[0].n)).toBe(1);
    void and;
  });
});
