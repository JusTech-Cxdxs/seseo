import { db, schema } from "@/db";
import { handlePlatformEvent } from "@/lib/billing/core";
import { billingConfig } from "@/lib/billing/config";
import { verifyTransaction } from "@/lib/billing/paystack";
import { verifyPaystack } from "@/lib/channels/signature";

export const dynamic = "force-dynamic";

/**
 * Seseo's own Paystack account (platform billing): x-paystack-signature is HMAC-SHA512 of the raw body
 * with PLATFORM_PAYSTACK_SECRET. charge.success is re-verified with Paystack before anything is marked paid.
 */
export async function POST(req: Request) {
  const raw = await req.text();
  const secret = billingConfig.paystackSecret;
  const ok = !!secret && verifyPaystack(raw, req.headers.get("x-paystack-signature"), secret);
  const body = safe(raw);
  await db.insert(schema.webhookEvents).values({ source: "platform-paystack", signatureOk: ok, body, processed: false });
  if (!ok) return new Response("Bad signature", { status: 401 });
  try {
    const r = await handlePlatformEvent(body as { event?: string; data?: Record<string, unknown> }, verifyTransaction);
    return Response.json(r);
  } catch (e) {
    console.error("[platform-paystack]", e instanceof Error ? e.message : e);
    // 500 so Paystack retries; processing is idempotent.
    return new Response("Try again", { status: 500 });
  }
}

function safe(raw: string): Record<string, unknown> {
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" ? v : { raw: String(v).slice(0, 1000) };
  } catch {
    return { raw: raw.slice(0, 1000) };
  }
}
