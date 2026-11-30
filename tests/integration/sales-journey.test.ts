import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db, pool, schema } from "@/db";
import { runAgent } from "@/lib/agent/engine";
import { runTool } from "@/lib/agent/tools";
import { loadContext } from "@/lib/agent/context";
import { apiAuth, ApiError, issueKey } from "@/lib/api-auth";
import { briefFigures, briefText } from "@/lib/brief";
import { handleInbound } from "@/lib/conversations";
import { runFollowUp } from "@/lib/followups";
import { createAccount } from "@/lib/onboarding";
import { claim, complete, enqueue, fail } from "@/lib/queue";
import { createOrder, markPaid, SaleError } from "@/lib/sales";
import { seal } from "@/lib/secret-box";

let A: { businessId: string; webKey: string; waId: string; productId: string; pickupId: string };
let B: { businessId: string; productId: string };

async function setupBusiness(name: string, industry = "automotive") {
  const { business } = await createAccount({ name: "Owner", email: `${randomUUID()}@example.com`, passwordHash: "x", businessName: name, industry });
  const [web] = await db.select().from(schema.channels).where(and(eq(schema.channels.businessId, business.id), eq(schema.channels.kind, "webchat")));
  const waId = `PN${randomUUID().slice(0, 8)}`;
  await db.insert(schema.channels).values({ businessId: business.id, kind: "whatsapp", name: "WA", externalId: waId, secrets: seal(JSON.stringify({ accessToken: "t" })) });
  await db
    .update(schema.businesses)
    .set({ playbook: { maxDiscountPercent: 2, payments: { providers: ["paystack", "transfer"], bank: { bank: "Test Bank", accountNumber: "0123456789", accountName: name }, allowInstalments: true, minDepositPercent: 30 } } })
    .where(eq(schema.businesses.id, business.id));
  const [truck, pickup] = await db
    .insert(schema.products)
    .values([
      { businessId: business.id, name: "Atlas Truck", category: "Trucks", price: 38_500_000_00, floorPrice: 37_800_000_00, stock: 5, bookingKind: "test_drive", instalmentMonths: 12, attributes: { Payload: "3.5 t" } },
      { businessId: business.id, name: "Ranger Pickup", category: "Pickups", price: 29_900_000_00, stock: 4, bookingKind: "test_drive" },
    ])
    .returning();
  return { businessId: business.id, webKey: web.externalId, waId, productId: truck.id, pickupId: pickup.id };
}

const visitor = () => `v_${randomUUID().replace(/-/g, "")}`;
async function say(key: string, from: string, text: string, buttonId?: string) {
  const r = await handleInbound({ type: "message", channelKind: "webchat", channelExternalId: key, from: { handle: from }, externalId: randomUUID(), text, buttonId, attachments: [], at: new Date() });
  await runAgent(r.conversationId!);
  return r.conversationId!;
}
async function lastOut(conversationId: string) {
  const r = await db.execute<{ body: string; meta: Record<string, unknown>; author: string }>(sql`select body, meta, author from messages where conversation_id = ${conversationId} and direction = 'out' order by created_at desc limit 1`);
  return r.rows[0];
}

beforeAll(async () => {
  A = await setupBusiness("Alpha Motors");
  const b = await setupBusiness("Bravo Motors");
  B = { businessId: b.businessId, productId: b.productId };
});
afterAll(async () => {
  await pool.end();
});

describe("a customer buys through website chat (agent on rules, no model key)", () => {
  it("answers a price question from the catalogue with Buy and Test-drive buttons", async () => {
    const v = visitor();
    const conv = await say(A.webKey, v, "How much is the Ranger pickup?");
    const m = await lastOut(conv);
    expect(m.author).toBe("ai");
    expect(m.body).toContain("₦29,900,000");
    const buttons = (m.meta.buttons as Array<{ id: string }>).map((b) => b.id);
    expect(buttons).toContain(`buy:${A.pickupId}`);
    expect(buttons).toContain("book:test_drive");
  });

  it("creates the order, sends a payment link and bank details, then thanks them when paid", async () => {
    const v = visitor();
    const conv = await say(A.webKey, v, "I want to buy the Ranger pickup");
    const m = await lastOut(conv);
    expect(m.body).toMatch(/SO-\d{4}-/);
    expect(m.body).toMatch(/http:\/\/localhost:3000\/pay\/PAY-/);
    expect(m.body).toContain("0123456789");
    const [order] = await db.select().from(schema.orders).where(eq(schema.orders.conversationId, conv));
    expect(order.total).toBe(29_900_000_00);
    const [pay] = await db.select().from(schema.payments).where(eq(schema.payments.orderId, order.id));
    // Two unpaid reminders are planned, and cancelled by the payment.
    const before = await db.select().from(schema.followUps).where(and(eq(schema.followUps.relatedId, order.id), eq(schema.followUps.status, "pending")));
    expect(before.length).toBe(2);

    const r = await markPaid(pay.reference, { confirmedBy: "test" });
    expect(r.already).toBe(false);
    const again = await markPaid(pay.reference, { confirmedBy: "test" });
    expect(again.already).toBe(true); // idempotent: webhooks are re-delivered

    const [paidOrder] = await db.select().from(schema.orders).where(eq(schema.orders.id, order.id));
    expect(paidOrder.status).toBe("paid");
    const [contact] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, order.contactId));
    expect(contact.stage).toBe("customer");
    expect(contact.lifetimeValue).toBe(29_900_000_00);
    const [stock] = await db.select({ stock: schema.products.stock }).from(schema.products).where(eq(schema.products.id, A.pickupId));
    expect(stock.stock).toBe(3);
    expect((await lastOut(conv)).body).toMatch(/Payment for order .* is complete/);
    const pending = await db.select().from(schema.followUps).where(and(eq(schema.followUps.relatedId, order.id), eq(schema.followUps.kind, "payment_reminder"), eq(schema.followUps.status, "pending")));
    expect(pending).toHaveLength(0);
    const afterSale = await db.select().from(schema.followUps).where(and(eq(schema.followUps.relatedId, order.id), eq(schema.followUps.kind, "after_sale")));
    expect(afterSale).toHaveLength(1);
  });

  it("books a test drive from the slot buttons and plans a reminder", async () => {
    const v = visitor();
    const conv = await say(A.webKey, v, "My name is Kemi Bello. Can I book a test drive for the Atlas truck?");
    const m = await lastOut(conv);
    const slots = (m.meta.buttons as Array<{ id: string }>).filter((b) => b.id.startsWith("slot:"));
    expect(slots.length).toBeGreaterThan(0);
    // The latest slot offered: the first can be under two hours away (then no reminder is due), depending on the time of day.
    const slot = slots.at(-1)!;
    await say(A.webKey, v, "That one", slot.id);
    expect((await lastOut(conv)).body).toMatch(/phone number/);
    await say(A.webKey, v, "0803 444 5555");
    const reply = await lastOut(conv);
    expect(reply.body).toMatch(/Booked! .*BK-\d{4}-/);
    const [booking] = await db.select().from(schema.bookings).where(eq(schema.bookings.conversationId, conv));
    expect(booking.status).toBe("confirmed");
    expect(booking.productId).toBe(A.productId);
    const reminder = await db.select().from(schema.followUps).where(and(eq(schema.followUps.relatedId, booking.id), eq(schema.followUps.kind, "booking_reminder")));
    expect(reminder).toHaveLength(1);
    // The same slot can't be double-booked beyond capacity (2 for test drives).
    const v2 = visitor();
    const c2 = await say(A.webKey, v2, "My name is Joy Ade, 08035550001. Test drive please");
    await say(A.webKey, v2, "ok", slot.id);
    const v3 = visitor();
    const c3 = await say(A.webKey, v3, "My name is Ola Ade, 08035550002. Test drive please");
    await say(A.webKey, v3, "ok", slot.id);
    expect((await lastOut(c2)).body).toMatch(/Booked!/);
    expect((await lastOut(c3)).body).toMatch(/not available/);
  });

  it("doesn't offer to sell something that is out of stock", async () => {
    await db.update(schema.products).set({ stock: 0 }).where(eq(schema.products.id, A.pickupId));
    const conv = await say(A.webKey, visitor(), "How much is the Ranger pickup?");
    const m = await lastOut(conv);
    expect(m.body).toMatch(/out of stock/);
    expect((m.meta.buttons as Array<{ id: string }>).map((b) => b.id)).not.toContain(`buy:${A.pickupId}`);
    await db.update(schema.products).set({ stock: 3 }).where(eq(schema.products.id, A.pickupId));
  });

  it("remembers what the customer shares", async () => {
    const v = visitor();
    const conv = await say(A.webKey, v, "Hello, my birthday is 14th March and I prefer white. Budget is ₦30m");
    const [c] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, conv));
    const [contact] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, c.contactId));
    expect(contact.birthday).toBe("1900-03-14");
    const facts = await db.select().from(schema.contactFacts).where(eq(schema.contactFacts.contactId, c.contactId));
    expect(facts.map((f) => f.label).sort()).toEqual(expect.arrayContaining(["Birthday", "Budget", "Colour preference"]));
  });

  it("hands upset customers to a person and then stays quiet", async () => {
    const v = visitor();
    const conv = await say(A.webKey, v, "This is a scam, I want my money back");
    const [c] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, conv));
    expect(c.mode).toBe("human");
    expect(c.status).toBe("needs_human");
    const count = async () => Number((await db.execute(sql`select count(*)::int as n from messages where conversation_id = ${conv} and direction = 'out'`)).rows[0].n);
    const n = await count();
    await say(A.webKey, v, "Hello??");
    expect(await count()).toBe(n);
  });

  it("warns customers who paste card details", async () => {
    const conv = await say(A.webKey, visitor(), "my card is 5399 8300 1234 5678 and pin 1234");
    const r = await db.execute<{ body: string }>(sql`select body from messages where conversation_id = ${conv} and direction = 'out' order by created_at`);
    expect(r.rows[0].body).toMatch(/don't send card numbers/);
  });
});

describe("business rules the model cannot talk past", () => {
  it("caps discounts at the business's limit", async () => {
    const [contact] = await db.insert(schema.contacts).values({ businessId: A.businessId, name: "X" }).returning();
    await expect(createOrder({ businessId: A.businessId, contactId: contact.id, items: [{ productId: A.productId, qty: 1 }], discountPercent: 10, createdBy: "ai" })).rejects.toThrow(SaleError);
    const ok = await createOrder({ businessId: A.businessId, contactId: contact.id, items: [{ productId: A.productId, qty: 1 }], discountPercent: 1, createdBy: "ai" });
    expect(ok.total).toBe(Math.round(38_500_000_00 * 0.99));
    const instal = await createOrder({ businessId: A.businessId, contactId: contact.id, items: [{ productId: A.productId, qty: 1 }], instalmentMonths: 6, createdBy: "ai" });
    expect(instal.schedule).toHaveLength(7);
    expect(instal.schedule[0].amount).toBe(Math.round(38_500_000_00 * 0.3));
  });

  it("never sells another business's products (tenant isolation)", async () => {
    const [contact] = await db.insert(schema.contacts).values({ businessId: A.businessId, name: "Y" }).returning();
    await expect(createOrder({ businessId: A.businessId, contactId: contact.id, items: [{ productId: B.productId, qty: 1 }], createdBy: "ai" })).rejects.toThrow(/not in the catalogue/);
    const conv = await say(A.webKey, visitor(), "hi");
    const ctx = (await loadContext(conv))!;
    expect(ctx.products.every((p) => p.businessId === A.businessId)).toBe(true);
    const r = await runTool("create_order", { items: [{ product_id: B.productId, qty: 1 }] }, ctx);
    expect(r.ok).toBe(false);
  });
});

describe("WhatsApp", () => {
  it("stores a re-delivered webhook once and links the customer across channels by phone", async () => {
    const ev = { type: "message" as const, channelKind: "whatsapp" as const, channelExternalId: A.waId, from: { handle: "2348031110000", name: "Uche", phone: "+2348031110000" }, externalId: "wamid.dupe", text: "hi", attachments: [], at: new Date() };
    const first = await handleInbound(ev);
    const second = await handleInbound(ev);
    expect(second.duplicate).toBe(true);
    const n = await db.execute(sql`select count(*)::int as n from messages where conversation_id = ${first.conversationId}`);
    expect(Number(n.rows[0].n)).toBe(1);
    // The same person later uses website chat and gives the same number: one customer.
    const w = await handleInbound({ type: "message", channelKind: "webchat", channelExternalId: A.webKey, from: { handle: visitor(), phone: "08031110000" }, externalId: randomUUID(), text: "hello again", attachments: [], at: new Date() });
    const [c1] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, first.conversationId!));
    const [c2] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, w.conversationId!));
    expect(c2.contactId).toBe(c1.contactId);
  });

  it("handles the same first message arriving twice at once (parallel workers)", async () => {
    const ev = { type: "message" as const, channelKind: "whatsapp" as const, channelExternalId: A.waId, from: { handle: "2348036660000", name: "Race", phone: "+2348036660000" }, externalId: "wamid.race", text: "hello", attachments: [], at: new Date() };
    await Promise.all([handleInbound(ev), handleInbound(ev), handleInbound(ev)]);
    const c = await db.execute(sql`select count(*)::int as n from contacts where business_id = ${A.businessId} and phone = '+2348036660000'`);
    const v = await db.execute(sql`select count(*)::int as n from conversations cv join contacts ct on ct.id = cv.contact_id where ct.phone = '+2348036660000'`);
    const m = await db.execute(sql`select count(*)::int as n from messages where external_id = 'wamid.race'`);
    expect([Number(c.rows[0].n), Number(v.rows[0].n), Number(m.rows[0].n)]).toEqual([1, 1, 1]);
  });

  it("does not send free-form follow-ups outside the 24-hour window without a template", async () => {
    const r = await handleInbound({ type: "message", channelKind: "whatsapp", channelExternalId: A.waId, from: { handle: "2348032220000", phone: "+2348032220000" }, externalId: randomUUID(), text: "price?", attachments: [], at: new Date(Date.now() - 30 * 3600_000) });
    await db.update(schema.conversations).set({ lastInboundAt: new Date(Date.now() - 30 * 3600_000) }).where(eq(schema.conversations.id, r.conversationId!));
    const [conv] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, r.conversationId!));
    const [f] = await db.insert(schema.followUps).values({ businessId: A.businessId, contactId: conv.contactId, conversationId: conv.id, kind: "nudge", dueAt: new Date(), brief: "Check in" }).returning();
    await runFollowUp(f.id);
    const [after] = await db.select().from(schema.followUps).where(eq(schema.followUps.id, f.id));
    expect(after.status).toBe("skipped");
    expect(after.result).toMatch(/window/);
  });
});

describe("work queue", () => {
  it("never gives the same job to two workers, and keeps one conversation's jobs in order", async () => {
    await db.execute(sql`delete from jobs`);
    const ids: string[] = [];
    for (let i = 0; i < 30; i++) ids.push((await enqueue("sweep", { i }, { lockKey: i < 3 ? "conv:same" : null }))!);
    const [a, b, c] = await Promise.all([claim("w1", 20), claim("w2", 20), claim("w3", 20)]);
    const all = [...a, ...b, ...c].map((j) => j.id);
    expect(new Set(all).size).toBe(all.length);
    // Only the first job of the shared conversation is out; the other two wait.
    const same = [...a, ...b, ...c].filter((j) => j.lockKey === "conv:same");
    expect(same).toHaveLength(1);
    expect((same[0].payload as { i: number }).i).toBe(0);
    for (const j of [...a, ...b, ...c]) await complete(j.id);
    const next = await claim("w1", 50);
    expect(next.filter((j) => j.lockKey === "conv:same").map((j) => (j.payload as { i: number }).i)).toEqual([1]);
  });

  it("retries with backoff and then gives up", async () => {
    const id = (await enqueue("sweep", {}, { maxAttempts: 2, dedupeKey: "retry-test" }))!;
    expect(await enqueue("sweep", {}, { dedupeKey: "retry-test" })).toBeNull(); // deduplicated while waiting
    await db.execute(sql`update jobs set status = 'done' where id <> ${id}`);
    let [j] = await claim("w", 1);
    expect(await fail(j, new Error("boom"))).toBe("retry");
    await db.execute(sql`update jobs set run_at = now() where id = ${id}`);
    [j] = await claim("w", 1);
    expect(await fail(j, new Error("boom again"))).toBe("dead");
  });
});

describe("integration API and the brief", () => {
  it("checks API keys and their permissions", async () => {
    const { key } = await issueKey(A.businessId, "EJO", ["contacts:write"]);
    const req = (k: string) => new Request("http://x/api/v1/contacts", { headers: { authorization: `Bearer ${k}` } });
    await expect(apiAuth(req(key), "contacts:write")).resolves.toMatchObject({ businessId: A.businessId });
    await expect(apiAuth(req(key), "orders:read")).rejects.toBeInstanceOf(ApiError);
    await expect(apiAuth(req("ssk_live_wrong"), "contacts:write")).rejects.toMatchObject({ status: 401 });
  });

  it("counts yesterday's money for the morning brief", async () => {
    const tomorrow = new Date(Date.now() + 86400_000);
    const f = await briefFigures(A.businessId, tomorrow);
    expect(f.collected).toBeGreaterThanOrEqual(29_900_000_00);
    expect(f.ordersPaid).toBeGreaterThanOrEqual(1);
    expect(briefText(f, "Alpha Motors")).toMatch(/Collected ₦29,900,000/);
  });
});
