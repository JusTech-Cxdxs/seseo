import { eq } from "drizzle-orm";
import { notFound } from "next/navigation";
import { db, schema } from "@/db";
import { Mascot } from "@/components/Mascot";
import { formatMoney } from "@/lib/money";
import { confirmFromProvider } from "@/lib/sales";

export const dynamic = "force-dynamic";
export const metadata = { title: "Thank you", robots: { index: false } };

export default async function Done({ params }: { params: Promise<{ ref: string }> }) {
  const { ref } = await params;
  let [p] = await db.select().from(schema.payments).where(eq(schema.payments.reference, decodeURIComponent(ref)));
  if (!p) notFound();
  // Coming back from Paystack/Flutterwave: ask them directly in case the webhook is still on its way.
  if (p.status !== "paid" && (p.provider === "paystack" || p.provider === "flutterwave")) {
    await confirmFromProvider(p.provider, p.reference).catch(() => null);
    [p] = await db.select().from(schema.payments).where(eq(schema.payments.id, p.id));
  }
  const [biz] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, p.businessId));
  const paid = p.status === "paid";
  return (
    <main className="grid min-h-dvh place-items-center px-4">
      <div className={`card w-full max-w-md p-6 text-center ${paid ? "border-t-4 border-t-brand" : ""}`}>
        <Mascot size={paid ? 112 : 88} mood={paid ? "celebrate" : "thinking"} className="mx-auto" label={paid ? "Seso celebrating your payment" : "Seso checking your payment"} />
        <h1 className="mt-4 text-2xl font-extrabold" data-testid="pay-result">{paid ? "Payment received. Thank you!" : "We're confirming your payment"}</h1>
        <p className="mt-2 text-ink-2">
          {paid ? `${formatMoney(p.amount, p.currency)} to ${biz.name}. You'll get a confirmation in your chat.` : "This can take a minute. You'll get a message in your chat as soon as it's confirmed."}
        </p>
      </div>
    </main>
  );
}
