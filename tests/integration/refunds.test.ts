import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { db, pool, schema } from "@/db";
import { refundPayment } from "@/lib/payments/refunds";
import { can } from "@/lib/permissions";
import { createOrder, markPaid, paymentLink, transferProof } from "@/lib/sales";
import { fakeProviders, lastOut, payBusiness, paystackEvent, say, contactOf } from "./pay-helpers";

let biz: string;
let productId: string;
let waId: string;

beforeAll(async () => {
  ({ biz, productId, waId } = await payBusiness("Refund Co"));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
afterAll(() => pool.end());

/** A paid Paystack order (₦50,000) in a WhatsApp chat. */
async function paidOrder(provider: "paystack" | "flutterwave" = "paystack") {
  const conv = await say(waId, `23482${Math.floor(10_000_000 + Math.random() * 89_999_999)}`, "Hello");
  const contactId = await contactOf(conv);
  const order = await createOrder({ businessId: biz, contactId, conversationId: conv, items: [{ productId, qty: 1 }], createdBy: "human" });
  const { payment } = await paymentLink({ businessId: biz, orderReference: order.reference, provider, by: "human" });
  await markPaid(payment.reference, { confirmedBy: provider, providerData: provider === "flutterwave" ? { id: 98765 } : {} });
  // As if it had been a live payment (the link was made in test mode).
  await db.update(schema.payments).set({ providerData: provider === "flutterwave" ? { id: 98765 } : { status: "success" } }).where(eq(schema.payments.id, payment.id));
  return { conv, contactId, order, payment };
}

const ltv = async (id: string) => (await db.select({ v: schema.contacts.lifetimeValue }).from(schema.contacts).where(eq(schema.contacts.id, id)))[0].v;

describe("refunds", () => {
  it("are for people with payments.confirm only", () => {
    expect(can("owner", "payments.confirm")).toBe(true);
    expect(can("manager", "payments.confirm")).toBe(true);
    expect(can("agent", "payments.confirm")).toBe(false);
    expect(can("viewer", "payments.confirm")).toBe(false);
  });

  it("refunds in full through Paystack: order refunded, lifetime value down, audit, customer told", async () => {
    const { order, payment, contactId, conv } = await paidOrder();
    expect(await ltv(contactId)).toBe(50_000_00);
    const calls = fakeProviders((url) => (url.endsWith("/refund") ? Response.json({ status: true, data: { id: 555, status: "pending", transaction: { reference: payment.reference } } }) : undefined));
    await expect(refundPayment({ businessId: biz, paymentId: payment.id, amount: 50_000_00, reason: "", actor: "u1" })).rejects.toThrow(/reason/);
    const r = await refundPayment({ businessId: biz, paymentId: payment.id, amount: 50_000_00, reason: "Item out of stock", actor: "u1" });
    expect(r.refund).toMatchObject({ status: "pending", providerRef: "555", amount: 50_000_00 });
    const call = calls.find((c) => c.url.endsWith("/refund"))!;
    expect(call.body).toMatchObject({ transaction: payment.reference, amount: 50_000_00 });
    const [o] = await db.select().from(schema.orders).where(eq(schema.orders.id, order.id));
    expect(o).toMatchObject({ status: "refunded", paid: 0 });
    const [p] = await db.select().from(schema.payments).where(eq(schema.payments.id, payment.id));
    expect(p.status).toBe("refunded");
    expect(await ltv(contactId)).toBe(0);
    const [log] = await db.select().from(schema.auditLogs).where(and(eq(schema.auditLogs.target, payment.id), eq(schema.auditLogs.action, "payment.refund")));
    expect(log).toMatchObject({ actor: "u1" });
    expect(log.detail).toMatchObject({ amount: 50_000_00, reason: "Item out of stock" });
    expect((await lastOut(conv)).body).toMatch(/refunded ₦50,000 for order/);
    // Nothing left to refund.
    await expect(refundPayment({ businessId: biz, paymentId: payment.id, amount: 100, reason: "again", actor: "u1" })).rejects.toThrow(/Only received payments/);
    // Paystack confirms.
    await paystackEvent(biz, "refund.processed", { id: 555, transaction_reference: payment.reference, status: "processed" });
    const [done] = await db.select().from(schema.refunds).where(eq(schema.refunds.id, r.refund.id));
    expect(done.status).toBe("processed");
  });

  it("part refunds lower the total and what was paid, and can't exceed what is left", async () => {
    const { order, payment, contactId } = await paidOrder();
    fakeProviders((url) => (url.endsWith("/refund") ? Response.json({ status: true, data: { id: 556, status: "processed" } }) : undefined));
    await refundPayment({ businessId: biz, paymentId: payment.id, amount: 10_000_00, reason: "Small scratch, goodwill", actor: "u1" });
    const [o] = await db.select().from(schema.orders).where(eq(schema.orders.id, order.id));
    expect(o).toMatchObject({ status: "paid", total: 40_000_00, paid: 40_000_00 });
    const [p] = await db.select().from(schema.payments).where(eq(schema.payments.id, payment.id));
    expect(p.status).toBe("part_refunded");
    expect(await ltv(contactId)).toBe(40_000_00);
    await expect(refundPayment({ businessId: biz, paymentId: payment.id, amount: 45_000_00, reason: "too much", actor: "u1" })).rejects.toThrow(/At most ₦40,000/);
  });

  it("a refund Paystack later fails is put back on the order", async () => {
    const { order, payment, contactId } = await paidOrder();
    fakeProviders((url) => (url.endsWith("/refund") ? Response.json({ status: true, data: { id: 557, status: "pending" } }) : undefined));
    await refundPayment({ businessId: biz, paymentId: payment.id, amount: 20_000_00, reason: "Customer changed mind", actor: "u1" });
    await paystackEvent(biz, "refund.failed", { id: 557, status: "failed" });
    const [o] = await db.select().from(schema.orders).where(eq(schema.orders.id, order.id));
    expect(o).toMatchObject({ status: "paid", total: 50_000_00, paid: 50_000_00 });
    const [p] = await db.select().from(schema.payments).where(eq(schema.payments.id, payment.id));
    expect(p.status).toBe("paid");
    expect(await ltv(contactId)).toBe(50_000_00);
  });

  it("shows Paystack's refusal and changes nothing", async () => {
    const { order, payment } = await paidOrder();
    fakeProviders((url) => (url.endsWith("/refund") ? Response.json({ status: false, message: "Transaction has been fully reversed" }, { status: 400 }) : undefined));
    await expect(refundPayment({ businessId: biz, paymentId: payment.id, amount: 1_000_00, reason: "test", actor: "u1" })).rejects.toThrow(/Paystack refused the refund: Transaction has been fully reversed/);
    const [o] = await db.select().from(schema.orders).where(eq(schema.orders.id, order.id));
    expect(o.paid).toBe(50_000_00);
  });

  it("refunds through Flutterwave with its transaction id", async () => {
    const { payment } = await paidOrder("flutterwave");
    const calls = fakeProviders((url) => (url.includes("/v3/transactions/98765/refund") ? Response.json({ status: "success", data: { id: 31, status: "completed" } }) : undefined));
    const r = await refundPayment({ businessId: biz, paymentId: payment.id, amount: 5_000_00, reason: "Late delivery", actor: "u1" });
    expect(r.refund.status).toBe("processed");
    expect(calls.find((c) => c.url.includes("/refund"))!.body).toMatchObject({ amount: 5000 });
  });

  it("records bank transfer refunds as manual (the business pays back itself)", async () => {
    const conv = await say(waId, "2348099990000", "Hello");
    const contactId = await contactOf(conv);
    const order = await createOrder({ businessId: biz, contactId, items: [{ productId, qty: 1 }], createdBy: "human" });
    const t = await transferProof({ businessId: biz, orderReference: order.reference, proofUrl: "/x" });
    await markPaid(t.reference, { confirmedBy: "u1" });
    const r = await refundPayment({ businessId: biz, paymentId: t.id, amount: 50_000_00, reason: "Duplicate transfer", actor: "u1" });
    expect(r.refund.status).toBe("manual");
  });
});
