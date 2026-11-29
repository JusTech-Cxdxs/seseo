import { createHmac, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { db, pool, schema } from "@/db";
import { POST as paystackHook } from "@/app/api/webhooks/paystack/[businessId]/route";
import { POST as flutterwaveHook } from "@/app/api/webhooks/flutterwave/[businessId]/route";
import { runAgent } from "@/lib/agent/engine";
import { handleInbound } from "@/lib/conversations";
import { createAccount } from "@/lib/onboarding";
import { createOrder, paymentLink } from "@/lib/sales";
import { seal } from "@/lib/secret-box";

const SK = "sk_test_unit";
const FW = "fw_hash_unit";
let biz: string;
let contactId: string;
let productId: string;
let waId: string;

beforeAll(async () => {
  const { business } = await createAccount({ name: "O", email: `${randomUUID()}@example.com`, passwordHash: "x", businessName: "Pay Co", industry: "retail" });
  biz = business.id;
  await db
    .update(schema.businesses)
    .set({ secrets: seal(JSON.stringify({ paystackSecret: SK, flutterwaveSecret: "FLWSECK_TEST", flutterwaveHash: FW })), playbook: { replyMode: "auto", payments: { providers: ["paystack", "transfer"], bank: { bank: "B", accountNumber: "0123456789", accountName: "Pay Co" } } } })
    .where(eq(schema.businesses.id, biz));
  [{ id: productId }] = await db.insert(schema.products).values({ businessId: biz, name: "Ankara Bag", price: 25_000_00, stock: 10 }).returning();
  [{ id: contactId }] = await db.insert(schema.contacts).values({ businessId: biz, name: "Bisi", email: "bisi@example.com" }).returning();
  waId = `PN${randomUUID().slice(0, 8)}`;
  await db.insert(schema.channels).values({ businessId: biz, kind: "whatsapp", name: "WA", externalId: waId });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
afterAll(() => pool.end());

/** Pretend to be Paystack/Flutterwave's APIs. */
function providers(verified: { status: string; amount: number; currency?: string }) {
  const calls: string[] = [];
  vi.stubEnv("SESEO_DELIVERY", "live");
  vi.stubGlobal("fetch", async (url: string) => {
    calls.push(String(url));
    if (url.includes("paystack.co/transaction/initialize")) return Response.json({ status: true, data: { authorization_url: "https://checkout.paystack.com/abc123", access_code: "abc" } });
    if (url.includes("paystack.co/transaction/verify")) return Response.json({ status: true, data: { status: verified.status, amount: verified.amount, currency: verified.currency ?? "NGN" } });
    if (url.includes("flutterwave.com/v3/payments")) return Response.json({ status: "success", data: { link: "https://checkout.flutterwave.com/v3/hosted/pay/xyz" } });
    if (url.includes("flutterwave.com/v3/transactions/verify_by_reference")) return Response.json({ status: "success", data: { status: verified.status, amount: verified.amount / 100, currency: verified.currency ?? "NGN" } });
    return new Response("not mocked", { status: 500 });
  });
  return calls;
}

async function newLink(provider: "paystack" | "flutterwave") {
  const order = await createOrder({ businessId: biz, contactId, items: [{ productId, qty: 2 }], createdBy: "human" });
  const r = await paymentLink({ businessId: biz, orderReference: order.reference, provider, by: "human" });
  return { order, payment: r.payment };
}

const call = (fn: typeof paystackHook, body: string, headers: Record<string, string>) => fn(new Request("http://x", { method: "POST", body, headers }), { params: Promise.resolve({ businessId: biz }) });

describe("Paystack", () => {
  it("creates a real checkout link and confirms only after verifying with Paystack", async () => {
    const calls = providers({ status: "success", amount: 50_000_00 });
    const { order, payment } = await newLink("paystack");
    expect(payment.linkUrl).toBe("https://checkout.paystack.com/abc123");
    const body = JSON.stringify({ event: "charge.success", data: { reference: payment.reference, amount: 999 } });
    // Forged signature: refused.
    expect((await call(paystackHook, body, { "x-paystack-signature": "00" })).status).toBe(401);
    // Correct signature: verified with Paystack, then marked paid with Paystack's amount (not the webhook's).
    const sig = createHmac("sha512", SK).update(body).digest("hex");
    expect((await call(paystackHook, body, { "x-paystack-signature": sig })).status).toBe(200);
    expect(calls.some((c) => c.includes(`verify/${payment.reference}`))).toBe(true);
    const [o] = await db.select().from(schema.orders).where(eq(schema.orders.id, order.id));
    expect(o).toMatchObject({ status: "paid", paid: 50_000_00 });
    // Paystack retries webhooks: the second delivery changes nothing.
    await call(paystackHook, body, { "x-paystack-signature": sig });
    const [again] = await db.select().from(schema.orders).where(eq(schema.orders.id, order.id));
    expect(again.paid).toBe(50_000_00);
  });

  it("sends short payments and wrong currencies to a person instead of marking them paid", async () => {
    providers({ status: "success", amount: 10_000_00 });
    const short = await newLink("paystack");
    const b1 = JSON.stringify({ event: "charge.success", data: { reference: short.payment.reference } });
    await call(paystackHook, b1, { "x-paystack-signature": createHmac("sha512", SK).update(b1).digest("hex") });
    const [p1] = await db.select().from(schema.payments).where(eq(schema.payments.id, short.payment.id));
    expect(p1.status).toBe("pending_review");

    providers({ status: "success", amount: 50_000_00, currency: "USD" });
    const usd = await newLink("paystack");
    const b2 = JSON.stringify({ event: "charge.success", data: { reference: usd.payment.reference } });
    await call(paystackHook, b2, { "x-paystack-signature": createHmac("sha512", SK).update(b2).digest("hex") });
    const [p2] = await db.select().from(schema.payments).where(eq(schema.payments.id, usd.payment.id));
    expect(p2.status).toBe("pending_review");
  });

  it("ignores a webhook when Paystack says the charge did not succeed", async () => {
    providers({ status: "failed", amount: 50_000_00 });
    const { payment } = await newLink("paystack");
    const b = JSON.stringify({ event: "charge.success", data: { reference: payment.reference } });
    await call(paystackHook, b, { "x-paystack-signature": createHmac("sha512", SK).update(b).digest("hex") });
    const [p] = await db.select().from(schema.payments).where(eq(schema.payments.id, payment.id));
    expect(p.status).toBe("link_sent");
  });
});

describe("Flutterwave", () => {
  it("checks verif-hash, re-verifies, and marks paid", async () => {
    providers({ status: "successful", amount: 50_000_00 });
    const { order, payment } = await newLink("flutterwave");
    expect(payment.linkUrl).toContain("checkout.flutterwave.com");
    const body = JSON.stringify({ event: "charge.completed", data: { tx_ref: payment.reference, status: "successful" } });
    expect((await call(flutterwaveHook, body, { "verif-hash": "wrong", "content-type": "application/json" })).status).toBe(401);
    expect((await call(flutterwaveHook, body, { "verif-hash": FW, "content-type": "application/json" })).status).toBe(200);
    const [o] = await db.select().from(schema.orders).where(eq(schema.orders.id, order.id));
    expect(o.status).toBe("paid");
  });
});

describe("bank transfer receipts on WhatsApp", () => {
  it("files a receipt picture for a person to check and never confirms it itself", async () => {
    const phone = "2348035550123";
    const first = await handleInbound({ type: "message", channelKind: "whatsapp", channelExternalId: waId, from: { handle: phone, phone: `+${phone}` }, externalId: randomUUID(), text: "I want to buy the Ankara bag", attachments: [], at: new Date() });
    await runAgent(first.conversationId!);
    const [conv] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, first.conversationId!));
    const [order] = await db.select().from(schema.orders).where(and(eq(schema.orders.contactId, conv.contactId), eq(schema.orders.status, "pending")));
    expect(order).toBeTruthy();
    const r = await handleInbound({ type: "message", channelKind: "whatsapp", channelExternalId: waId, from: { handle: phone }, externalId: randomUUID(), text: "I don pay, see receipt", attachments: [{ type: "image", mediaId: "MEDIA1" }], at: new Date() });
    await runAgent(r.conversationId!);
    const [pay] = await db.select().from(schema.payments).where(and(eq(schema.payments.orderId, order.id), eq(schema.payments.provider, "transfer")));
    expect(pay).toMatchObject({ status: "pending_review" });
    expect(pay.proofUrl).toMatch(/^\/app\/media\//);
    const [o] = await db.select().from(schema.orders).where(eq(schema.orders.id, order.id));
    expect(o.status).toBe("pending");
    const out = await db.select().from(schema.messages).where(and(eq(schema.messages.conversationId, r.conversationId!), eq(schema.messages.direction, "out")));
    expect(out.at(-1)!.body).toMatch(/received your receipt/);
    expect(out.some((m) => /payment (is )?(received|confirmed)/i.test(m.body))).toBe(false);
  });
});
