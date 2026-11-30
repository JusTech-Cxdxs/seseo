import { eq } from "drizzle-orm";
import { db, schema } from "@/db";
import { verifyPaystack } from "@/lib/channels/signature";
import { refundEvent } from "@/lib/payments/refunds";
import { paystackAccountEvent, reconcileVirtualTransfer } from "@/lib/payments/virtual-accounts";
import { confirmFromProvider, businessKeys } from "@/lib/sales";

export const dynamic = "force-dynamic";

/**
 * Paystack: x-paystack-signature is HMAC-SHA512 of the body with the business's own secret key. Every money
 * event is then re-verified with Paystack's API; the webhook's own amount is never used. Handled events:
 * charge.success (payment links, auto-debit, and transfers into a customer's account number),
 * dedicatedaccount.assign.success/failed, customeridentification.success/failed, refund.processed/failed.
 * Retried deliveries change nothing.
 */
export async function POST(req: Request, { params }: { params: Promise<{ businessId: string }> }) {
  const { businessId } = await params;
  const raw = await req.text();
  const [biz] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, businessId));
  const secret = biz ? businessKeys(biz).paystackSecret : "";
  const ok = !!secret && verifyPaystack(raw, req.headers.get("x-paystack-signature"), secret);
  await db.insert(schema.webhookEvents).values({ source: "paystack", signatureOk: ok, body: safe(raw) });
  if (!ok) return new Response("Bad signature", { status: 401 });
  const ev = safe(raw) as { event?: string; data?: Record<string, unknown> & { reference?: string; channel?: string } };
  const data = ev.data ?? {};
  const event = ev.event ?? "";
  if (event === "charge.success" && data.reference) {
    // A transfer into a customer's account number carries Paystack's own reference: reconcile it.
    if (data.channel === "dedicated_nuban") return Response.json(await reconcileVirtualTransfer({ businessId, provider: "paystack", providerTxId: String(data.reference) }));
    const r = await confirmFromProvider("paystack", String(data.reference));
    return Response.json(r);
  }
  if (event.startsWith("dedicatedaccount.assign.") || event.startsWith("customeridentification.")) return Response.json(await paystackAccountEvent(businessId, event, data));
  if (event === "refund.processed" || event === "refund.failed") return Response.json(await refundEvent(businessId, event, data));
  return new Response("ok");
}

function safe(raw: string) {
  try {
    return JSON.parse(raw);
  } catch {
    return { raw: raw.slice(0, 1000) };
  }
}
