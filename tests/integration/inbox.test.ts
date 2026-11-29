import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db, pool, schema } from "@/db";
import { handleInbound } from "@/lib/conversations";
import { createAccount } from "@/lib/onboarding";
import { monthlyCosts } from "@/lib/whatsapp-costs";

let biz: string;
let waId: string;
let igId: string;

beforeAll(async () => {
  const { business } = await createAccount({ name: "O", email: `${randomUUID()}@example.com`, passwordHash: "x", businessName: "Inbox Co", industry: "retail" });
  biz = business.id;
  waId = `PN${randomUUID().slice(0, 8)}`;
  igId = `IG${randomUUID().slice(0, 8)}`;
  await db.insert(schema.channels).values([
    { businessId: biz, kind: "whatsapp", name: "WA", externalId: waId },
    { businessId: biz, kind: "instagram", name: "IG", externalId: igId },
  ]);
});
afterAll(() => pool.end());

async function outbound(externalId: string) {
  const r = await handleInbound({ type: "message", channelKind: "whatsapp", channelExternalId: waId, from: { handle: "2348030001111", phone: "+2348030001111" }, externalId: randomUUID(), text: "hi", attachments: [], at: new Date() });
  const [ch] = await db.select().from(schema.channels).where(eq(schema.channels.externalId, waId));
  await db.insert(schema.messages).values({ businessId: biz, conversationId: r.conversationId!, channelId: ch.id, direction: "out", author: "ai", body: "hello", externalId, status: "sent" });
}

describe("WhatsApp statuses and costs", () => {
  it("records each message's cost once, however many status updates arrive", async () => {
    await outbound("wamid.cost1");
    const status = (s: "sent" | "delivered" | "read") => handleInbound({ type: "status", channelKind: "whatsapp", channelExternalId: waId, externalId: "wamid.cost1", status: s, pricing: { billable: true, category: "marketing" }, recipient: "2348030001111" });
    await status("sent");
    await status("delivered");
    await status("read");
    const c = await monthlyCosts(biz);
    const marketing = c.rows.find((r) => r.category === "marketing")!;
    expect(marketing.messages).toBe(1);
    expect(marketing.costMicros).toBe(51_600);
    const [m] = await db.select().from(schema.messages).where(eq(schema.messages.externalId, "wamid.cost1"));
    expect(m.pricing).toMatchObject({ category: "marketing", costMicros: 51_600, currency: "USD" });
  });

  it("never moves a message's status backwards", async () => {
    await outbound("wamid.order");
    await handleInbound({ type: "status", channelKind: "whatsapp", channelExternalId: waId, externalId: "wamid.order", status: "read" });
    await handleInbound({ type: "status", channelKind: "whatsapp", channelExternalId: waId, externalId: "wamid.order", status: "delivered" });
    const [m] = await db.select().from(schema.messages).where(eq(schema.messages.externalId, "wamid.order"));
    expect(m.status).toBe("read");
    await handleInbound({ type: "status", channelKind: "whatsapp", channelExternalId: waId, externalId: "wamid.order", status: "failed", error: "blocked" });
    const [f] = await db.select().from(schema.messages).where(eq(schema.messages.externalId, "wamid.order"));
    expect(f).toMatchObject({ status: "failed", error: "blocked" });
  });
});

describe("Instagram senders", () => {
  it("queues a profile lookup so the inbox shows a name, not 'Visitor'", async () => {
    await handleInbound({ type: "message", channelKind: "instagram", channelExternalId: igId, from: { handle: "IGSID-1" }, externalId: randomUUID(), text: "price?", attachments: [], at: new Date() });
    const jobs = await db.execute(sql`select payload from jobs where kind = 'contact.enrich' and business_id = ${biz}`);
    expect(jobs.rows).toHaveLength(1);
    expect((jobs.rows[0].payload as { handle: string }).handle).toBe("IGSID-1");
    const [c] = await db.select().from(schema.contacts).where(and(eq(schema.contacts.businessId, biz), sql`${schema.contacts.id} = ${(jobs.rows[0].payload as { contactId: string }).contactId}`));
    expect(c.name).toBeNull();
  });
});
