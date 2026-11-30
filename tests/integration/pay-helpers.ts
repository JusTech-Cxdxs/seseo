import { createHmac, randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { vi } from "vitest";
import { db, schema } from "@/db";
import { POST as paystackHook } from "@/app/api/webhooks/paystack/[businessId]/route";
import { POST as flutterwaveHook } from "@/app/api/webhooks/flutterwave/[businessId]/route";
import { runAgent } from "@/lib/agent/engine";
import { handleInbound } from "@/lib/conversations";
import { createAccount } from "@/lib/onboarding";
import { seal } from "@/lib/secret-box";

/** Shared set-up for the payments tests: a business with its own Paystack/Flutterwave keys and a WhatsApp number. */
export const SK = "sk_test_pay";
export const FW_HASH = "fw_hash_pay";

export async function payBusiness(name = "Pay Co") {
  const { business } = await createAccount({ name: "O", email: `${randomUUID()}@example.com`, passwordHash: "x", businessName: name, industry: "retail" });
  await db
    .update(schema.businesses)
    .set({
      secrets: seal(JSON.stringify({ paystackSecret: SK, flutterwaveSecret: "FLWSECK_TEST", flutterwaveHash: FW_HASH })),
      playbook: { replyMode: "auto", nudgeAfterHours: 0, payments: { providers: ["paystack", "transfer"], bank: { bank: "GTBank", accountNumber: "0123456789", accountName: name }, allowInstalments: true, minDepositPercent: 30 } },
    })
    .where(eq(schema.businesses.id, business.id));
  const [product] = await db.insert(schema.products).values({ businessId: business.id, name: "Ankara Bag", price: 50_000_00, stock: 100, instalmentMonths: 6 }).returning();
  const waId = `PN${randomUUID().slice(0, 8)}`;
  await db.insert(schema.channels).values({ businessId: business.id, kind: "whatsapp", name: "WA", externalId: waId });
  return { biz: business.id, productId: product.id, waId };
}

/** A customer writes on WhatsApp (optionally tapping a button) and the agent answers on its rules. */
export async function say(waId: string, phone: string, text: string, buttonId?: string) {
  const r = await handleInbound({ type: "message", channelKind: "whatsapp", channelExternalId: waId, from: { handle: phone, phone: `+${phone}`, name: "Bisi Adebayo" }, externalId: randomUUID(), text, attachments: [], at: new Date(), buttonId });
  await runAgent(r.conversationId!);
  return r.conversationId!;
}

export async function lastOut(conversationId: string) {
  const [m] = await db.select().from(schema.messages).where(and(eq(schema.messages.conversationId, conversationId), eq(schema.messages.direction, "out"))).orderBy(desc(schema.messages.createdAt)).limit(1);
  return m;
}

export async function contactOf(conversationId: string) {
  const [c] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, conversationId));
  return c.contactId;
}

type Handler = (url: string, init: RequestInit & { json?: Record<string, unknown> }) => Response | undefined | Promise<Response | undefined>;

/** Pretend to be Paystack and Flutterwave. Each call is recorded with its parsed JSON body. */
export function fakeProviders(handler: Handler) {
  const calls: Array<{ url: string; method: string; body: Record<string, unknown> | null }> = [];
  vi.stubEnv("SESEO_DELIVERY", "live");
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const body = typeof init.body === "string" ? JSON.parse(init.body) : null;
    calls.push({ url: String(url), method: init.method ?? "GET", body });
    const r = await handler(String(url), { ...init, json: body ?? undefined });
    return r ?? new Response(JSON.stringify({ status: false, message: "not mocked" }), { status: 500 });
  });
  return calls;
}

export const paystackSign = (body: string) => createHmac("sha512", SK).update(body).digest("hex");

export function paystackEvent(biz: string, event: string, data: Record<string, unknown>, signature?: string) {
  const body = JSON.stringify({ event, data });
  return paystackHook(new Request("http://x", { method: "POST", body, headers: { "x-paystack-signature": signature ?? paystackSign(body) } }), { params: Promise.resolve({ businessId: biz }) });
}

export function flutterwaveEvent(biz: string, data: Record<string, unknown>) {
  const body = JSON.stringify({ event: "charge.completed", data });
  return flutterwaveHook(new Request("http://x", { method: "POST", body, headers: { "verif-hash": FW_HASH, "content-type": "application/json" } }), { params: Promise.resolve({ businessId: biz }) });
}
