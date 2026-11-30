import { and, eq } from "drizzle-orm";
import { db, schema } from "@/db";
import { verifyFlutterwave } from "@/lib/channels/signature";
import { reconcileVirtualTransfer } from "@/lib/payments/virtual-accounts";
import { confirmFromProvider, businessKeys } from "@/lib/sales";

export const dynamic = "force-dynamic";

/**
 * Flutterwave: the verif-hash header must equal the business's secret hash; the payment is then re-verified.
 * A transfer into a customer's permanent virtual account carries the account's tx_ref and is reconciled by
 * its transaction id.
 */
export async function POST(req: Request, { params }: { params: Promise<{ businessId: string }> }) {
  const { businessId } = await params;
  const [biz] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, businessId));
  const hash = biz ? businessKeys(biz).flutterwaveHash : "";
  const ok = !!hash && verifyFlutterwave(req.headers.get("verif-hash"), hash);
  const body = (await req.json().catch(() => ({}))) as { event?: string; data?: { id?: number | string; tx_ref?: string; status?: string } };
  await db.insert(schema.webhookEvents).values({ source: "flutterwave", signatureOk: ok, body });
  if (!ok) return new Response("Bad signature", { status: 401 });
  const d = body.data;
  if (d?.tx_ref && d.status === "successful") {
    const [va] = await db
      .select({ id: schema.virtualAccounts.id })
      .from(schema.virtualAccounts)
      .where(and(eq(schema.virtualAccounts.businessId, businessId), eq(schema.virtualAccounts.provider, "flutterwave"), eq(schema.virtualAccounts.providerRef, d.tx_ref)));
    if (va && d.id !== undefined) return Response.json(await reconcileVirtualTransfer({ businessId, provider: "flutterwave", providerTxId: String(d.id) }));
    return Response.json(await confirmFromProvider("flutterwave", d.tx_ref));
  }
  return new Response("ok");
}
