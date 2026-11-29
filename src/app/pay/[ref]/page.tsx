import { eq } from "drizzle-orm";
import { notFound, redirect } from "next/navigation";
import { db, schema } from "@/db";
import { Mascot } from "@/components/Mascot";
import { env } from "@/lib/env";
import { formatMoney } from "@/lib/money";
import { payTest } from "../actions";

export const dynamic = "force-dynamic";
export const metadata = { title: "Payment", robots: { index: false } };

/** Where a payment link lands. Live links open Paystack/Flutterwave directly; this page is the test checkout. */
export default async function Pay({ params }: { params: Promise<{ ref: string }> }) {
  const { ref } = await params;
  const [p] = await db.select().from(schema.payments).where(eq(schema.payments.reference, decodeURIComponent(ref)));
  if (!p) notFound();
  if (p.status === "paid") redirect(`/pay/${encodeURIComponent(p.reference)}/done`);
  const [biz] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, p.businessId));
  const [order] = p.orderId ? await db.select().from(schema.orders).where(eq(schema.orders.id, p.orderId)) : [];
  if (p.linkUrl && !p.linkUrl.includes("/pay/")) redirect(p.linkUrl);
  const test = env.deliveryMode === "dry-run";
  return (
    <main className="grid min-h-dvh place-items-center px-4 py-10">
      <div className="card w-full max-w-md p-6 text-center">
        <Mascot size={72} className="mx-auto" />
        <p className="mt-4 text-sm text-ink-3">Pay {biz.name}</p>
        <p className="mt-1 font-display text-4xl font-extrabold" data-testid="pay-amount">{formatMoney(p.amount, p.currency)}</p>
        {order ? (
          <ul className="mt-4 space-y-1 rounded-xl bg-panel-2 p-3 text-left text-sm">
            {order.items.map((i, n) => (
              <li key={n} className="flex justify-between"><span>{i.qty} × {i.name}</span><span>{formatMoney(i.unitPrice * i.qty, order.currency)}</span></li>
            ))}
            <li className="flex justify-between border-t border-line pt-1 font-semibold"><span>Order {order.reference}</span><span>{formatMoney(order.total, order.currency)}</span></li>
          </ul>
        ) : null}
        {test ? (
          <form action={payTest} className="mt-6">
            <input type="hidden" name="reference" value={p.reference} />
            <button className="btn-primary w-full" data-testid="pay-test">Pay now (test mode)</button>
            <p className="mt-2 text-xs text-ink-3">Test mode: no money moves. Live links open Paystack or Flutterwave.</p>
          </form>
        ) : (
          <p className="mt-6 text-sm text-ink-2">This link is not active. Please ask {biz.name} for a new one.</p>
        )}
      </div>
    </main>
  );
}
