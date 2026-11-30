import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { db, pool, schema } from "@/db";
import { creditBalance, saveCollectionSettings } from "@/lib/payments/collections";
import { requestVirtualAccount } from "@/lib/payments/virtual-accounts";
import { createOrder } from "@/lib/sales";
import { contactOf, fakeProviders, flutterwaveEvent, lastOut, payBusiness, paystackEvent, say } from "./pay-helpers";

let biz: string;
let productId: string;
let waId: string;

beforeAll(async () => {
  ({ biz, productId, waId } = await payBusiness("Adire Pay"));
  await saveCollectionSettings(biz, { virtualAccounts: true, preferredBank: "test-bank" });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
afterAll(() => pool.end());

const phone = () => `23480${Math.floor(10_000_000 + Math.random() * 89_999_999)}`;
const nuban = () => `99${Math.floor(10_000_000 + Math.random() * 89_999_999)}`;

/** Paystack: customer + dedicated account (or a validation refusal), verify for the given transfers. */
function paystack(opts: { account?: string; validation?: boolean; transfers?: Record<string, Record<string, unknown>> } = {}) {
  return fakeProviders((url, init) => {
    if (url.includes("transaction/initialize")) return Response.json({ status: true, data: { authorization_url: "https://checkout.paystack.com/x1", access_code: "x1" } });
    if (url.endsWith("api.paystack.co/customer")) return Response.json({ status: true, data: { customer_code: `CUS_${String(init.json?.first_name).toLowerCase()}_${randomUUID().slice(0, 4)}` } });
    if (url.endsWith("/dedicated_account")) {
      if (opts.validation) return Response.json({ status: false, message: "Customer validation is required before a dedicated account can be assigned" }, { status: 400 });
      return Response.json({ status: true, data: { id: 77, account_number: opts.account ?? nuban(), account_name: "ADIRE PAY/BISI ADEBAYO", bank: { name: "Wema Bank" } } });
    }
    const v = url.match(/transaction\/verify\/(.+)$/);
    if (v) {
      const t = opts.transfers?.[decodeURIComponent(v[1])];
      return t ? Response.json({ status: true, data: t }) : Response.json({ status: false, message: "Transaction reference not found" }, { status: 400 });
    }
    return undefined;
  });
}

/** A customer with an open order and an active account number. */
async function customerWithAccount(total = 1) {
  const account = nuban();
  paystack({ account });
  const conv = await say(waId, phone(), "Hello");
  const contactId = await contactOf(conv);
  await db.update(schema.contacts).set({ name: "Bisi Adebayo" }).where(eq(schema.contacts.id, contactId));
  const va = await requestVirtualAccount({ businessId: biz, contactId });
  expect(va.status).toBe("active");
  const orders = [];
  for (let i = 0; i < total; i++) orders.push(await createOrder({ businessId: biz, contactId, conversationId: conv, items: [{ productId, qty: 1 }], createdBy: "human" }));
  vi.unstubAllGlobals();
  return { conv, contactId, account, va, orders };
}

const transfer = (account: string, amount: number, narration = "") => ({ status: "success", amount, currency: "NGN", channel: "dedicated_nuban", authorization: { channel: "dedicated_nuban", receiver_bank_account_number: account, sender_name: "BISI ADEBAYO", sender_bank: "GTBank", narration }, customer: { customer_code: "CUS_x" } });

describe("creating a personal account number", () => {
  it("asks for consent in chat, stores it, then creates the Paystack customer and dedicated account", async () => {
    const account = nuban();
    const calls = paystack({ account });
    const p = phone();
    const conv = await say(waId, p, "I want to buy the Ankara bag");
    await db.update(schema.contacts).set({ name: "Bisi Adebayo" }).where(eq(schema.contacts.id, await contactOf(conv)));
    const asked = await say(waId, p, "Please send me your account number");
    expect(asked).toBe(conv);
    const q = await lastOut(conv);
    expect(q.body).toMatch(/personal account number just for you/);
    expect(((q.meta as { buttons: Array<{ id: string }> }).buttons).map((b) => b.id)).toContain("dva:yes");
    // Nothing is created before the customer agrees.
    expect(await db.select().from(schema.virtualAccounts).where(eq(schema.virtualAccounts.contactId, await contactOf(conv)))).toHaveLength(0);
    expect(calls.some((c) => c.url.includes("dedicated_account"))).toBe(false);

    await say(waId, p, "Yes, create it", "dva:yes");
    const reply = await lastOut(conv);
    expect(reply.body).toContain(account);
    expect(reply.body).toMatch(/matched to order SO-\d{4}-\w+ automatically/);
    const [va] = await db.select().from(schema.virtualAccounts).where(eq(schema.virtualAccounts.contactId, await contactOf(conv)));
    expect(va).toMatchObject({ status: "active", accountNumber: account, bankName: "Wema Bank", provider: "paystack" });
    expect(va.consentAt).toBeInstanceOf(Date);
    expect(va.consentMessageId).toBeTruthy();
    const dva = calls.find((c) => c.url.endsWith("/dedicated_account"))!;
    expect(dva.body).toMatchObject({ preferred_bank: "test-bank", first_name: "Bisi", last_name: "Adebayo" });
    expect(String(dva.body?.customer)).toMatch(/^CUS_/);
    const audit = await db.select().from(schema.auditLogs).where(and(eq(schema.auditLogs.businessId, biz), eq(schema.auditLogs.action, "virtual_account.consent")));
    expect(audit.length).toBeGreaterThan(0);
  });

  it("records 'needs validation' with a plain reason, then finishes when Paystack validates the customer", async () => {
    paystack({ validation: true });
    const conv = await say(waId, phone(), "Hi there");
    const contactId = await contactOf(conv);
    await db.update(schema.contacts).set({ name: "Chidi Okafor" }).where(eq(schema.contacts.id, contactId));
    const va = await requestVirtualAccount({ businessId: biz, contactId });
    expect(va.status).toBe("needs_validation");
    expect(va.failureReason).toMatch(/validation/i);
    // Paystack later validates the customer: Seseo asks for the account again and tells the customer.
    const account = nuban();
    paystack({ account });
    const r = await paystackEvent(biz, "customeridentification.success", { customer_code: va.providerCustomer, identification: { country: "NG", type: "bank_account" } });
    expect(await r.json()).toMatchObject({ status: "active" });
    const [after] = await db.select().from(schema.virtualAccounts).where(eq(schema.virtualAccounts.id, va.id));
    expect(after).toMatchObject({ status: "active", accountNumber: account });
    expect((await lastOut(conv)).body).toContain(account);
  });

  it("takes the account number from dedicatedaccount.assign.success, and a failure from assign.failed", async () => {
    fakeProviders((url) => {
      if (url.endsWith("/customer")) return Response.json({ status: true, data: { customer_code: "CUS_async1" } });
      if (url.endsWith("/dedicated_account")) return Response.json({ status: true, message: "Assign dedicated account in progress", data: {} });
      return undefined;
    });
    const conv = await say(waId, phone(), "Hello");
    const contactId = await contactOf(conv);
    await db.update(schema.contacts).set({ name: "Ada Eze" }).where(eq(schema.contacts.id, contactId));
    const va = await requestVirtualAccount({ businessId: biz, contactId });
    expect(va.status).toBe("pending");
    const account = nuban();
    await paystackEvent(biz, "dedicatedaccount.assign.success", { customer: { customer_code: "CUS_async1" }, dedicated_account: { id: 9, account_number: account, account_name: "ADA EZE", bank: { name: "Wema Bank" } } });
    const [after] = await db.select().from(schema.virtualAccounts).where(eq(schema.virtualAccounts.id, va.id));
    expect(after).toMatchObject({ status: "active", accountNumber: account });
    await paystackEvent(biz, "dedicatedaccount.assign.failed", { customer: { customer_code: "CUS_async1" }, reason: "bank unavailable" });
    const [failed] = await db.select().from(schema.virtualAccounts).where(eq(schema.virtualAccounts.id, va.id));
    expect(failed.status).toBe("failed");
  });

  it("refuses when the business has not switched account numbers on", async () => {
    const other = await payBusiness("No VA");
    const [c] = await db.insert(schema.contacts).values({ businessId: other.biz, name: "Tolu Ade" }).returning();
    await expect(requestVirtualAccount({ businessId: other.biz, contactId: c.id })).rejects.toThrow(/not switched on/);
  });
});

describe("transfers into an account number", () => {
  it("verifies with Paystack, matches the order by amount, marks it paid, and ignores the retried webhook", async () => {
    const { account, orders, contactId, conv } = await customerWithAccount();
    const ref = `T${randomUUID().slice(0, 10)}`;
    const calls = paystack({ transfers: { [ref]: transfer(account, 50_000_00) } });
    // The webhook says ₦1; only Paystack's verified amount counts.
    const r = await paystackEvent(biz, "charge.success", { reference: ref, channel: "dedicated_nuban", amount: 100 });
    expect(await r.json()).toMatchObject({ paid: true, matchedBy: "amount", order: orders[0].reference });
    expect(calls.some((c) => c.url.includes(`verify/${ref}`))).toBe(true);
    const [o] = await db.select().from(schema.orders).where(eq(schema.orders.id, orders[0].id));
    expect(o).toMatchObject({ status: "paid", paid: 50_000_00 });
    const [p] = await db.select().from(schema.payments).where(eq(schema.payments.reference, ref));
    expect(p).toMatchObject({ status: "paid", contactId, orderId: o.id, confirmedBy: "paystack" });
    expect((p.providerData as { matchedBy: string }).matchedBy).toBe("amount");
    // Customer told, with a receipt link.
    const thanks = await lastOut(conv);
    expect(thanks.body).toMatch(/Payment for order .* is complete/);
    expect(thanks.body).toMatch(/\/r\/.+\?t=/);
    // Retried webhook: nothing changes.
    expect(await (await paystackEvent(biz, "charge.success", { reference: ref, channel: "dedicated_nuban" })).json()).toMatchObject({ already: true });
    const [again] = await db.select().from(schema.orders).where(eq(schema.orders.id, o.id));
    expect(again.paid).toBe(50_000_00);
    const [{ ltv }] = await db.select({ ltv: schema.contacts.lifetimeValue }).from(schema.contacts).where(eq(schema.contacts.id, contactId));
    expect(ltv).toBe(50_000_00);
  });

  it("matches by the order reference in the narration when the amount matches nothing", async () => {
    const { account, orders } = await customerWithAccount(2);
    const ref = `T${randomUUID().slice(0, 10)}`;
    paystack({ transfers: { [ref]: transfer(account, 12_000_00, `part payment for ${orders[1].reference.toLowerCase()}`) } });
    const r = await paystackEvent(biz, "charge.success", { reference: ref, channel: "dedicated_nuban" });
    expect(await r.json()).toMatchObject({ paid: true, matchedBy: "narration", order: orders[1].reference });
    const [newer] = await db.select().from(schema.orders).where(eq(schema.orders.id, orders[1].id));
    expect(newer).toMatchObject({ status: "part_paid", paid: 12_000_00 });
    const [older] = await db.select().from(schema.orders).where(eq(schema.orders.id, orders[0].id));
    expect(older.paid).toBe(0);
  });

  it("an under-payment is a part payment on the oldest open order; an over-payment leaves credit", async () => {
    const { account, orders, contactId, conv } = await customerWithAccount();
    const under = `T${randomUUID().slice(0, 10)}`;
    const over = `T${randomUUID().slice(0, 10)}`;
    paystack({ transfers: { [under]: transfer(account, 20_000_00), [over]: transfer(account, 35_000_00) } });
    expect(await (await paystackEvent(biz, "charge.success", { reference: under, channel: "dedicated_nuban" })).json()).toMatchObject({ matchedBy: "oldest_open_order" });
    let [o] = await db.select().from(schema.orders).where(eq(schema.orders.id, orders[0].id));
    expect(o).toMatchObject({ status: "part_paid", paid: 20_000_00 });
    expect((await lastOut(conv)).body).toMatch(/Balance: ₦30,000/);
    expect(await (await paystackEvent(biz, "charge.success", { reference: over, channel: "dedicated_nuban" })).json()).toMatchObject({ paid: true, credit: 5_000_00 });
    [o] = await db.select().from(schema.orders).where(eq(schema.orders.id, orders[0].id));
    expect(o).toMatchObject({ status: "paid", paid: 50_000_00 });
    expect(await creditBalance(contactId)).toBe(5_000_00);
    expect((await lastOut(conv)).body).toMatch(/extra ₦5,000 as credit/);
  });

  it("keeps a transfer with no open order as credit", async () => {
    const { account, orders, contactId } = await customerWithAccount();
    await db.update(schema.orders).set({ status: "cancelled" }).where(eq(schema.orders.id, orders[0].id));
    const ref = `T${randomUUID().slice(0, 10)}`;
    paystack({ transfers: { [ref]: transfer(account, 7_500_00) } });
    expect(await (await paystackEvent(biz, "charge.success", { reference: ref, channel: "dedicated_nuban" })).json()).toMatchObject({ paid: true, order: null });
    expect(await creditBalance(contactId)).toBe(7_500_00);
  });

  it("refuses a transfer Paystack cannot verify, and a forged signature", async () => {
    const { account, orders } = await customerWithAccount();
    const fake = `T${randomUUID().slice(0, 10)}`;
    paystack({ transfers: { [`${fake}-failed`]: { ...transfer(account, 50_000_00), status: "failed" } } });
    // Unknown to Paystack (a "fake alert" replayed with a valid-looking body): nothing recorded.
    expect(await (await paystackEvent(biz, "charge.success", { reference: fake, channel: "dedicated_nuban", amount: 50_000_00 })).json()).toMatchObject({ ignored: expect.stringMatching(/could not verify/) });
    expect(await (await paystackEvent(biz, "charge.success", { reference: `${fake}-failed`, channel: "dedicated_nuban" })).json()).toMatchObject({ ignored: expect.stringMatching(/could not verify/) });
    expect((await paystackEvent(biz, "charge.success", { reference: fake, channel: "dedicated_nuban" }, "deadbeef")).status).toBe(401);
    expect(await db.select().from(schema.payments).where(eq(schema.payments.reference, fake))).toHaveLength(0);
    const [o] = await db.select().from(schema.orders).where(eq(schema.orders.id, orders[0].id));
    expect(o.status).toBe("pending");
  });

  it("sends a verified transfer into an unknown account number to a person", async () => {
    const ref = `T${randomUUID().slice(0, 10)}`;
    paystack({ transfers: { [ref]: transfer("9911111111", 9_000_00) } });
    expect(await (await paystackEvent(biz, "charge.success", { reference: ref, channel: "dedicated_nuban" })).json()).toMatchObject({ review: true });
    const [p] = await db.select().from(schema.payments).where(eq(schema.payments.reference, ref));
    expect(p.status).toBe("pending_review");
  });
});

describe("Flutterwave virtual accounts", () => {
  it("creates a permanent account behind the same interface and reconciles a verified transfer", async () => {
    const other = await payBusiness("Flw Co");
    await saveCollectionSettings(other.biz, { virtualAccounts: true, virtualAccountProvider: "flutterwave" });
    const [c] = await db.insert(schema.contacts).values({ businessId: other.biz, name: "Kemi Bello", phone: "+2348030000001" }).returning();
    const account = nuban();
    let txRef = "";
    fakeProviders((url, init) => {
      if (url.endsWith("/v3/virtual-account-numbers")) {
        txRef = String(init.json?.tx_ref);
        expect(init.json).toMatchObject({ is_permanent: true, firstname: "Kemi", lastname: "Bello" });
        return Response.json({ status: "success", data: { account_number: account, bank_name: "WEMA BANK", order_ref: "URF_1" } });
      }
      if (url.endsWith("/v3/transactions/4455/verify")) return Response.json({ status: "success", data: { id: 4455, status: "successful", amount: 50_000, currency: "NGN", tx_ref: txRef } });
      return undefined;
    });
    const va = await requestVirtualAccount({ businessId: other.biz, contactId: c.id });
    expect(va).toMatchObject({ provider: "flutterwave", status: "active", accountNumber: account });
    const order = await createOrder({ businessId: other.biz, contactId: c.id, items: [{ productId: other.productId, qty: 1 }], createdBy: "human" });
    const r = await flutterwaveEvent(other.biz, { id: 4455, tx_ref: txRef, status: "successful", amount: 1, payment_type: "bank_transfer" });
    expect(await r.json()).toMatchObject({ paid: true, matchedBy: "amount" });
    const [o] = await db.select().from(schema.orders).where(eq(schema.orders.id, order.id));
    expect(o.status).toBe("paid");
    expect(await (await flutterwaveEvent(other.biz, { id: 4455, tx_ref: txRef, status: "successful" })).json()).toMatchObject({ already: true });
  });

  it("explains when Flutterwave wants the customer's BVN", async () => {
    const other = await payBusiness("Flw Two");
    await saveCollectionSettings(other.biz, { virtualAccounts: true, virtualAccountProvider: "flutterwave" });
    const [c] = await db.insert(schema.contacts).values({ businessId: other.biz, name: "Musa Bello" }).returning();
    fakeProviders((url) => (url.endsWith("/virtual-account-numbers") ? Response.json({ status: "error", message: "BVN is required for static account number" }, { status: 400 }) : undefined));
    const va = await requestVirtualAccount({ businessId: other.biz, contactId: c.id });
    expect(va.status).toBe("needs_validation");
    expect(va.failureReason).toMatch(/BVN/);
  });
});
