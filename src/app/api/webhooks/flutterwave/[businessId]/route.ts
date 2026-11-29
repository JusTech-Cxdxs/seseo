import { eq } from "drizzle-orm";
import { db, schema } from "@/db";
import { verifyFlutterwave } from "@/lib/channels/signature";
import { confirmFromProvider, businessKeys } from "@/lib/sales";

export const dynamic = "force-dynamic";

/** Flutterwave: the verif-hash header must equal the business's secret hash; the payment is then re-verified. */
export async function POST(req: Request, { params }: { params: Promise<{ businessId: string }> }) {
  const { businessId } = await params;
  const [biz] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, businessId));
  const hash = biz ? businessKeys(biz).flutterwaveHash : "";
  const ok = !!hash && verifyFlutterwave(req.headers.get("verif-hash"), hash);
  const body = (await req.json().catch(() => ({}))) as { event?: string; data?: { tx_ref?: string; status?: string } };
  await db.insert(schema.webhookEvents).values({ source: "flutterwave", signatureOk: ok, body });
  if (!ok) return new Response("Bad signature", { status: 401 });
  if (body.data?.tx_ref && body.data.status === "successful") return Response.json(await confirmFromProvider("flutterwave", body.data.tx_ref));
  return new Response("ok");
}
