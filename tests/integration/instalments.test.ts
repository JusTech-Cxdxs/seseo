import { randomUUID } from "node:crypto";
import { and, eq, like } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { db, pool, schema } from "@/db";
import type { Instalment } from "@/db/schema";
import { runFollowUp } from "@/lib/followups";
import { chargeInstalment, creditBalance, rescheduleInstalment, runCollections, saveCollectionSettings, waiveLateFee } from "@/lib/payments/collections";
import { allocate, shortDate } from "@/lib/payments/schedule";
import { open, seal } from "@/lib/secret-box";
import { createOrder, paymentLink } from "@/lib/sales";
import { addDays, localDay, zonedToUtc } from "@/lib/time";
import { contactOf, fakeProviders, lastOut, payBusiness, paystackEvent, say } from "./pay-helpers";

let biz: string;
let productId: string;
let waId: string;
const TZ = "Africa/Lagos";
const today = localDay(new Date(), TZ);
const D1 = addDays(today, 10);
const at = (day: string) => zonedToUtc(day, "10:00", TZ);

beforeAll(async () => {
  ({ biz, productId, waId } = await payBusiness("Instal Co"));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
afterAll(() => pool.end());

const phone = () => `23481${Math.floor(10_000_000 + Math.random() * 89_999_999)}`;

/** A customer in a WhatsApp chat with a ₦50,000 order on three instalments, the first (₦20,000) paid. */
async function plan(opts: { paidFirst?: boolean; due0?: string } = {}) {
  const p = phone();
  const conv = await say(waId, p, "Hello");
  const contactId = await contactOf(conv);
  await db.update(schema.contacts).set({ name: "Bisi Adebayo", email: `bisi-${randomUUID().slice(0, 6)}@example.com` }).where(eq(schema.contacts.id, contactId));
  const order = await createOrder({ businessId: biz, contactId, conversationId: conv, items: [{ productId, qty: 1 }], createdBy: "human" });
  const schedule: Instalment[] = [
    { due: opts.due0 ?? today, amount: 20_000_00 },
    { due: D1, amount: 15_000_00 },
    { due: addDays(D1, 30), amount: 15_000_00 },
  ];
  const paid = opts.paidFirst === false ? 0 : 20_000_00;
  const [o] = await db.update(schema.orders).set({ schedule: allocate(schedule, paid), paid, status: paid ? "part_paid" : "pending" }).where(eq(schema.orders.id, order.id)).returning();
  return { phone: p, conv, contactId, order: o };
}

const reminders = (orderId: string) => db.select().from(schema.followUps).where(and(eq(schema.followUps.relatedId, orderId), eq(schema.followUps.kind, "payment_reminder"), like(schema.followUps.brief, "Instalment reminder%")));

describe("instalment reminders", () => {
  it("reminds 3 and 1 days before and 1, 3 and 7 days after the due date, once each, with a link for exactly the next instalment", async () => {
    const { order, conv } = await plan();
    const sent: Record<number, number> = {};
    for (const d of [3, 2, 1, 0, -1, -2, -3, -7, -8]) {
      const before = (await reminders(order.id)).length;
      await runCollections(biz, at(addDays(D1, -d)));
      sent[d] = (await reminders(order.id)).length - before;
    }
    expect(sent).toEqual({ 3: 1, 2: 0, 1: 1, 0: 0, [-1]: 1, [-2]: 0, [-3]: 1, [-7]: 1, [-8]: 0 });
    // Running the same day again sends nothing new.
    await runCollections(biz, at(addDays(D1, -3)));
    const all = await reminders(order.id);
    expect(all).toHaveLength(5);

    const first = all.find((f) => f.fixedText?.includes("in 3 days"))!;
    expect(first.fixedText).toContain(`You've paid ₦20,000 of ₦50,000 for order ${order.reference}; next ₦15,000 due ${shortDate(D1)}.`);
    const link = first.fixedText!.match(/https?:\/\/\S+/)![0];
    const [pay] = await db.select().from(schema.payments).where(eq(schema.payments.linkUrl, link));
    expect(pay.amount).toBe(15_000_00);
    const late = all.find((f) => f.fixedText?.includes("7 days ago"))!;
    expect(late.fixedText).toMatch(/was due 7 days ago/);
    expect(late.fixedText).toMatch(/\(overdue\)/);

    // The reminder passes the outgoing checks (amounts it quotes are known) and is sent in the chat.
    await runFollowUp(first.id);
    const [f] = await db.select().from(schema.followUps).where(eq(schema.followUps.id, first.id));
    expect(f).toMatchObject({ status: "sent" });
    expect((await lastOut(conv)).body).toContain("You've paid ₦20,000 of ₦50,000");
  });

  it("stops reminding once the instalment is paid", async () => {
    const { order } = await plan();
    await runCollections(biz, at(addDays(D1, -3)));
    const [pending] = await reminders(order.id);
    const { payment } = await paymentLink({ businessId: biz, orderReference: order.reference, by: "human" });
    expect(payment.amount).toBe(15_000_00);
    const { markPaid } = await import("@/lib/sales");
    await markPaid(payment.reference, { confirmedBy: "test" });
    const [after] = await db.select().from(schema.followUps).where(eq(schema.followUps.id, pending.id));
    expect(after.status).toBe("cancelled");
    const [o] = await db.select().from(schema.orders).where(eq(schema.orders.id, order.id));
    expect(o.schedule[1].paidAt).toBeTruthy();
    // Next run looks at instalment 3 only.
    await runCollections(biz, at(addDays(D1, 27)));
    const latest = (await reminders(order.id)).at(-1)!;
    expect(latest.fixedText).toContain(`next ₦15,000 due ${shortDate(addDays(D1, 30))}`);
  });
});

describe("late fees", () => {
  it("are off by default; when switched on they are added once and can be waived with an audit entry", async () => {
    const { order } = await plan();
    await runCollections(biz, at(addDays(D1, 5)));
    let [o] = await db.select().from(schema.orders).where(eq(schema.orders.id, order.id));
    expect(o.schedule[1].lateFee).toBeUndefined();
    expect(o.total).toBe(50_000_00);

    await saveCollectionSettings(biz, { lateFeeEnabled: true, lateFeeBps: 500, lateFeeAfterDays: 3 });
    try {
      await runCollections(biz, at(addDays(D1, 5)));
      await runCollections(biz, at(addDays(D1, 6)));
      [o] = await db.select().from(schema.orders).where(eq(schema.orders.id, order.id));
      expect(o.schedule[1].lateFee).toBe(750_00);
      expect(o.total).toBe(50_750_00);
      await expect(waiveLateFee({ businessId: biz, orderId: order.id, idx: 1, reason: "", actor: "u1" })).rejects.toThrow(/reason/);
      await waiveLateFee({ businessId: biz, orderId: order.id, idx: 1, reason: "Loyal customer", actor: "u1" });
      [o] = await db.select().from(schema.orders).where(eq(schema.orders.id, order.id));
      expect(o.total).toBe(50_000_00);
      expect(o.schedule[1].lateFeeWaived).toBe(true);
      const [log] = await db.select().from(schema.auditLogs).where(and(eq(schema.auditLogs.target, order.id), eq(schema.auditLogs.action, "instalment.waive_fee")));
      expect(log).toMatchObject({ actor: "u1" });
      expect(log.detail).toMatchObject({ fee: 750_00, reason: "Loyal customer" });
    } finally {
      await saveCollectionSettings(biz, { lateFeeEnabled: false, lateFeeBps: 0 });
    }
  });
});

describe("credit from an over-payment", () => {
  it("goes to the next instalment when it is close, without counting the money twice", async () => {
    const { order, contactId } = await plan();
    await db.insert(schema.creditLedger).values({ businessId: biz, contactId, amount: 5_000_00, reason: "overpayment" });
    const [{ ltv: before }] = await db.select({ ltv: schema.contacts.lifetimeValue }).from(schema.contacts).where(eq(schema.contacts.id, contactId));
    await runCollections(biz, at(addDays(D1, -2)));
    const [o] = await db.select().from(schema.orders).where(eq(schema.orders.id, order.id));
    expect(o.paid).toBe(25_000_00);
    expect(o.schedule[1].paid).toBe(5_000_00);
    expect(await creditBalance(contactId)).toBe(0);
    const [{ ltv }] = await db.select({ ltv: schema.contacts.lifetimeValue }).from(schema.contacts).where(eq(schema.contacts.id, contactId));
    expect(ltv).toBe(before);
  });
});

/** Paystack for card payments: links, verify (with a reusable card), charge_authorization. */
function paystackCards(opts: { verify: Record<string, { amount: number; status?: string }>; charge?: (body: Record<string, unknown>) => Record<string, unknown> }) {
  return fakeProviders((url, init) => {
    if (url.includes("transaction/initialize")) return Response.json({ status: true, data: { authorization_url: `https://checkout.paystack.com/${init.json?.reference}`, access_code: "a" } });
    if (url.includes("transaction/charge_authorization")) {
      const out = opts.charge?.(init.json ?? {}) ?? { status: "success" };
      if (out.status === "success") opts.verify[String(init.json?.reference)] = { amount: Number(init.json?.amount) };
      return Response.json({ status: true, message: "Charge attempted", data: out });
    }
    const v = url.match(/transaction\/verify\/(.+)$/);
    if (v && opts.verify[decodeURIComponent(v[1])]) {
      const x = opts.verify[decodeURIComponent(v[1])];
      return Response.json({
        status: true,
        data: {
          status: x.status ?? "success",
          amount: x.amount,
          currency: "NGN",
          channel: "card",
          customer: { email: "bisi@example.com", customer_code: "CUS_card" },
          authorization: { authorization_code: "AUTH_abc123", channel: "card", reusable: true, signature: "SIG_4081", last4: "4081", bank: "GTBank", brand: "visa", exp_month: "12", exp_year: "2030" },
        },
      });
    }
    return undefined;
  });
}

async function consentedCard(contactId: string) {
  await db.insert(schema.cardAuthorizations).values({ businessId: biz, contactId, authorization: seal("AUTH_saved"), signature: `SIG_${randomUUID().slice(0, 6)}`, email: "bisi@example.com", last4: "1111", bank: "Access Bank", brand: "mastercard", reusable: true, consentAt: new Date() });
}

describe("card auto-debit", () => {
  it("offers auto-debit after the first verified card payment, charges on the due date only with consent, and verifies the charge", async () => {
    const { order, conv, phone: p } = await plan({ paidFirst: false });
    const verify: Record<string, { amount: number }> = {};
    const calls = paystackCards({ verify });
    const { payment } = await paymentLink({ businessId: biz, orderReference: order.reference, by: "human" });
    expect(payment.amount).toBe(20_000_00);
    verify[payment.reference] = { amount: 20_000_00 };
    await paystackEvent(biz, "charge.success", { reference: payment.reference });

    const [card] = await db.select().from(schema.cardAuthorizations).where(eq(schema.cardAuthorizations.contactId, order.contactId));
    expect(card).toMatchObject({ last4: "4081", bank: "GTBank", reusable: true, consentAt: null });
    expect(card.authorization).not.toContain("AUTH_abc123");
    expect(open(card.authorization)).toBe("AUTH_abc123");
    const ask = await lastOut(conv);
    expect(ask.body).toMatch(/charge your visa card ending 4081 \(GTBank\) automatically/);
    expect(((ask.meta as { buttons: Array<{ id: string }> }).buttons).map((b) => b.id)).toEqual(["autodebit:yes", "autodebit:no"]);

    // Without consent nothing is charged on the due date.
    await runCollections(biz, at(D1));
    expect(await db.select().from(schema.jobs).where(like(schema.jobs.dedupeKey, `ad:${order.id}:%`))).toHaveLength(0);

    await say(waId, p, "Yes", "autodebit:yes");
    expect((await lastOut(conv)).body).toMatch(/We'll charge your visa card ending 4081/);
    const [agreed] = await db.select().from(schema.cardAuthorizations).where(eq(schema.cardAuthorizations.id, card.id));
    expect(agreed.consentAt).toBeInstanceOf(Date);

    // The day before: the reminder says the card will be charged (no link needed).
    await runCollections(biz, at(addDays(D1, -1)));
    expect((await reminders(order.id)).at(-1)!.fixedText).toMatch(/We'll charge your visa card ending 4081 \(GTBank\) on/);

    await runCollections(biz, at(addDays(D1, 1)));
    const jobs = await db.select().from(schema.jobs).where(like(schema.jobs.dedupeKey, `ad:${order.id}:1:${D1}:1`));
    expect(jobs).toHaveLength(1);
    const r = await chargeInstalment({ orderId: order.id, idx: 1, due: D1, attempt: 1 });
    expect(r).toMatchObject({ charged: true });
    const charge = calls.find((c) => c.url.includes("charge_authorization"))!;
    expect(charge.body).toMatchObject({ authorization_code: "AUTH_abc123", email: "bisi@example.com", amount: 15_000_00, currency: "NGN" });
    expect(calls.some((c) => c.url.includes(`verify/${charge.body?.reference}`))).toBe(true);
    const [o] = await db.select().from(schema.orders).where(eq(schema.orders.id, order.id));
    expect(o.paid).toBe(35_000_00);
    expect(o.schedule[1].paidAt).toBeTruthy();
    // A rerun of the same job never charges twice.
    expect(await chargeInstalment({ orderId: order.id, idx: 1, due: D1, attempt: 1 })).toMatchObject({ skipped: expect.any(String) });
    expect(calls.filter((c) => c.url.includes("charge_authorization"))).toHaveLength(1);
  });

  it("does not keep the card from a one-off payment", async () => {
    const conv = await say(waId, phone(), "Hello");
    const contactId = await contactOf(conv);
    const order = await createOrder({ businessId: biz, contactId, conversationId: conv, items: [{ productId, qty: 1 }], createdBy: "human" });
    const verify: Record<string, { amount: number }> = {};
    paystackCards({ verify });
    const { payment } = await paymentLink({ businessId: biz, orderReference: order.reference, by: "human" });
    verify[payment.reference] = { amount: 50_000_00 };
    await paystackEvent(biz, "charge.success", { reference: payment.reference });
    const [o] = await db.select().from(schema.orders).where(eq(schema.orders.id, order.id));
    expect(o.status).toBe("paid");
    expect(await db.select().from(schema.cardAuthorizations).where(eq(schema.cardAuthorizations.contactId, contactId))).toHaveLength(0);
  });

  it("retries a failed charge tomorrow, then succeeds; the customer gets a link meanwhile", async () => {
    const { order, contactId, conv } = await plan();
    await consentedCard(contactId);
    let fail = true;
    paystackCards({ verify: {}, charge: () => (fail ? { status: "failed", gateway_response: "Insufficient Funds" } : { status: "success" }) });
    const r1 = await chargeInstalment({ orderId: order.id, idx: 1, due: D1, attempt: 1 });
    expect(r1).toMatchObject({ failed: "Insufficient Funds" });
    const [p1] = await db.select().from(schema.payments).where(and(eq(schema.payments.orderId, order.id), eq(schema.payments.status, "failed")));
    expect(p1.providerData).toMatchObject({ autoDebit: true, attempt: 1, error: "Insufficient Funds" });
    const [retry] = await db.select().from(schema.jobs).where(eq(schema.jobs.dedupeKey, `ad:${order.id}:1:${D1}:2`));
    expect(retry.kind).toBe("autodebit.charge");
    expect(retry.runAt.getTime() - Date.now()).toBeGreaterThan(23 * 3600_000);
    const msg = await lastOut(conv);
    expect(msg.body).toMatch(/couldn't charge your mastercard card ending 1111/);
    expect(msg.body).toMatch(/try again on/);
    expect(msg.body).toMatch(/checkout\.paystack\.com/);

    fail = false;
    expect(await chargeInstalment({ orderId: order.id, idx: 1, due: D1, attempt: 2 })).toMatchObject({ charged: true });
    const [o] = await db.select().from(schema.orders).where(eq(schema.orders.id, order.id));
    expect(o.paid).toBe(35_000_00);
  });

  it("gives up after the last retry and tells the owner instead of retrying forever", async () => {
    const { order, contactId } = await plan();
    await consentedCard(contactId);
    paystackCards({ verify: {}, charge: () => ({ status: "failed", gateway_response: "Do Not Honor" }) });
    expect(await chargeInstalment({ orderId: order.id, idx: 1, due: D1, attempt: 3 })).toMatchObject({ failed: "Do Not Honor", retryAt: null });
    expect(await db.select().from(schema.jobs).where(eq(schema.jobs.dedupeKey, `ad:${order.id}:1:${D1}:4`))).toHaveLength(0);
  });
});

describe("what the customer owes, and paying later", () => {
  it("answers 'how much do I still owe?' with a statement", async () => {
    const { phone: p, order, conv } = await plan();
    await say(waId, p, "How much do I still owe?");
    expect((await lastOut(conv)).body).toBe(`You've paid ₦20,000 of ₦50,000 for order ${order.reference}; next ₦15,000 due ${shortDate(D1)}.`);
  });

  it("'can I pay the rest next month?' goes to a person unless the business allows it", async () => {
    const a = await plan();
    await say(waId, a.phone, "Can I pay the rest next month?");
    const [c] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, a.conv));
    expect(c.status).toBe("needs_human");
    const [o] = await db.select().from(schema.orders).where(eq(schema.orders.id, a.order.id));
    expect(o.schedule[1].due).toBe(D1);

    await saveCollectionSettings(biz, { customerRescheduleDays: 35, customerReschedulesPerOrder: 1 });
    try {
      const b = await plan();
      await say(waId, b.phone, "Can I pay the rest next month?");
      const reply = await lastOut(b.conv);
      expect(reply.body).toMatch(/is now due/);
      const [moved] = await db.select().from(schema.orders).where(eq(schema.orders.id, b.order.id));
      expect(moved.schedule[1].originalDue).toBe(D1);
      expect(moved.schedule[1].due > D1).toBe(true);
      const [log] = await db.select().from(schema.auditLogs).where(and(eq(schema.auditLogs.target, b.order.id), eq(schema.auditLogs.action, "instalment.reschedule")));
      expect(log.actor).toBe("ai");
      // Only once per order through the chat; the second time a person decides.
      await say(waId, b.phone, "Can I pay the rest next month again?");
      const [c2] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, b.conv));
      expect(c2.status).toBe("needs_human");
    } finally {
      await saveCollectionSettings(biz, { customerRescheduleDays: 0 });
    }
  });

  it("a person can reschedule with a reason; past dates and empty reasons are refused", async () => {
    const { order } = await plan();
    await expect(rescheduleInstalment({ businessId: biz, orderId: order.id, idx: 1, newDue: addDays(today, -1), reason: "late salary", actor: "u1" })).rejects.toThrow(/past/);
    await expect(rescheduleInstalment({ businessId: biz, orderId: order.id, idx: 1, newDue: addDays(D1, 5), reason: " ", actor: "u1" })).rejects.toThrow(/reason/);
    await expect(rescheduleInstalment({ businessId: biz, orderId: order.id, idx: 0, newDue: addDays(D1, 5), reason: "x", actor: "u1" })).rejects.toThrow();
    const o = await rescheduleInstalment({ businessId: biz, orderId: order.id, idx: 1, newDue: addDays(D1, 5), reason: "Salary comes late this month", actor: "u1" });
    expect(o.schedule[1]).toMatchObject({ due: addDays(D1, 5), originalDue: D1 });
    const [log] = await db.select().from(schema.auditLogs).where(and(eq(schema.auditLogs.target, order.id), eq(schema.auditLogs.action, "instalment.reschedule")));
    expect(log.detail).toMatchObject({ from: D1, to: addDays(D1, 5), reason: "Salary comes late this month" });
  });
});
