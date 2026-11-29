import { eq } from "drizzle-orm";
import { db, schema } from "@/db";
import { verifyPaystack } from "@/lib/channels/signature";
import { confirmFromProvider, businessKeys } from "@/lib/sales";

export const dynamic = "force-dynamic";

/** Paystack: x-paystack-signature is HMAC-SHA512 of the body with the business's own secret key. */
export async function POST(req: Request, { params }: { params: Promise<{ businessId: string }> }) {
  const { businessId } = await params;
  const raw = await req.text();
  const [biz] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, businessId));
  const secret = biz ? businessKeys(biz).paystackSecret : "";
  const ok = !!secret && verifyPaystack(raw, req.headers.get("x-paystack-signature"), secret);
  await db.insert(schema.webhookEvents).values({ source: "paystack", signatureOk: ok, body: safe(raw) });
  if (!ok) return new Response("Bad signature", { status: 401 });
  const ev = safe(raw) as { event?: string; data?: { reference?: string } };
  if (ev.event === "charge.success" && ev.data?.reference) {
    const r = await confirmFromProvider("paystack", ev.data.reference);
    return Response.json(r);
  }
  return new Response("ok");
}

function safe(raw: string) {
  try {
    return JSON.parse(raw);
  } catch {
    return { raw: raw.slice(0, 1000) };
  }
}
