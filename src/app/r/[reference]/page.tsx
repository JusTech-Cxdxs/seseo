import { and, eq, ne } from "drizzle-orm";
import { notFound } from "next/navigation";
import { db, schema } from "@/db";
import { formatMoney } from "@/lib/money";
import { receiptTokenOk } from "@/lib/payments/receipts";
import { nextInstalment, shortDate } from "@/lib/payments/schedule";
import { formatLocal } from "@/lib/time";
import { PrintButton } from "./print-button";

export const dynamic = "force-dynamic";
export const metadata = { title: "Receipt", robots: { index: false, follow: false } };

const METHOD: Record<string, string> = { paystack: "Paystack", flutterwave: "Flutterwave", transfer: "Bank transfer", cash: "Cash", pos: "POS", credit: "Credit on account" };

/** A printable receipt for one payment. Public, but only with the unguessable token sent to the customer. */
export default async function Receipt({ params, searchParams }: { params: Promise<{ reference: string }>; searchParams: Promise<{ t?: string }> }) {
  const { reference } = await params;
  const { t } = await searchParams;
  const ref = decodeURIComponent(reference);
  if (!receiptTokenOk(ref, t)) notFound();
  const [p] = await db.select().from(schema.payments).where(eq(schema.payments.reference, ref));
  if (!p || !["paid", "refunded", "part_refunded"].includes(p.status)) notFound();
  const [biz] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, p.businessId));
  const [order] = p.orderId ? await db.select().from(schema.orders).where(eq(schema.orders.id, p.orderId)) : [];
  const [contact] = p.contactId ? await db.select({ name: schema.contacts.name }).from(schema.contacts).where(eq(schema.contacts.id, p.contactId)) : [];
  const refunds = await db.select().from(schema.refunds).where(and(eq(schema.refunds.paymentId, p.id), ne(schema.refunds.status, "failed")));
  const m = (n: number) => formatMoney(n, p.currency);
  const next = order ? nextInstalment(order.schedule) : null;
  const balance = order ? Math.max(0, order.total - order.paid) : 0;
  const logo = biz.logoUrl && /^https:\/\//i.test(biz.logoUrl) ? biz.logoUrl : null;
  const via = (p.providerData as { channel?: string; autoDebit?: boolean }) ?? {};

  return (
    <main className="mx-auto max-w-xl px-4 py-8 print:py-0">
      <article className="card p-6 print:border-0 print:shadow-none" data-testid="receipt">
        <header className="flex items-center justify-between gap-4 border-b border-line pb-4">
          <div className="flex items-center gap-3">
            {logo ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={logo} alt="" className="h-12 w-12 rounded-lg object-contain" />
            ) : (
              <div className="grid h-12 w-12 place-items-center rounded-lg text-lg font-extrabold text-white" style={{ background: biz.brandColor ?? "#1D4ED8" }} aria-hidden>
                {biz.name.slice(0, 1)}
              </div>
            )}
            <div>
              <p className="font-display text-lg font-extrabold">{biz.name}</p>
              <p className="text-xs text-ink-3">Payment receipt</p>
            </div>
          </div>
          <PrintButton />
        </header>

        <dl className="mt-4 grid grid-cols-2 gap-y-2 text-sm">
          <dt className="text-ink-3">Receipt</dt>
          <dd className="text-right font-mono">{p.reference}</dd>
          <dt className="text-ink-3">Date</dt>
          <dd className="text-right">{p.paidAt ? formatLocal(p.paidAt, biz.timezone) : "—"}</dd>
          {contact?.name ? (
            <>
              <dt className="text-ink-3">Received from</dt>
              <dd className="text-right">{contact.name}</dd>
            </>
          ) : null}
          <dt className="text-ink-3">Paid by</dt>
          <dd className="text-right">{via.channel === "virtual_account" ? "Transfer to personal account number" : via.autoDebit ? "Card (automatic)" : (METHOD[p.provider] ?? p.provider)}</dd>
          {order ? (
            <>
              <dt className="text-ink-3">Order</dt>
              <dd className="text-right">{order.reference}</dd>
            </>
          ) : null}
        </dl>

        {order ? (
          <table className="mt-4 w-full text-sm">
            <thead>
              <tr className="border-b border-line text-left text-xs text-ink-3">
                <th className="py-1 font-medium">Item</th>
                <th className="py-1 text-right font-medium">Qty</th>
                <th className="py-1 text-right font-medium">Amount</th>
              </tr>
            </thead>
            <tbody>
              {order.items.map((i, n) => (
                <tr key={n} className="border-b border-line/60">
                  <td className="py-1">{i.name}</td>
                  <td className="py-1 text-right">{i.qty}</td>
                  <td className="py-1 text-right">{m(i.unitPrice * i.qty)}</td>
                </tr>
              ))}
              {order.discount ? (
                <tr><td className="py-1 text-ink-3" colSpan={2}>Discount</td><td className="py-1 text-right">−{m(order.discount)}</td></tr>
              ) : null}
              {order.subtotal - order.discount !== order.total ? (
                <tr><td className="py-1 text-ink-3" colSpan={2}>{order.total > order.subtotal - order.discount ? "Late fees" : "Refunds"}</td><td className="py-1 text-right">{order.total > order.subtotal - order.discount ? "" : "−"}{m(Math.abs(order.total - (order.subtotal - order.discount)))}</td></tr>
              ) : null}
              <tr className="font-semibold"><td className="py-1" colSpan={2}>Order total</td><td className="py-1 text-right">{m(order.total)}</td></tr>
            </tbody>
          </table>
        ) : null}

        <div className="mt-5 rounded-xl bg-panel-2 p-4">
          <p className="text-xs text-ink-3">Amount paid</p>
          <p className="font-display text-3xl font-extrabold" data-testid="receipt-amount">{m(p.amount)}</p>
          {refunds.length ? <p className="mt-1 text-sm text-bad">Refunded: {m(refunds.reduce((s, r) => s + r.amount, 0))}</p> : null}
          {order ? (
            <p className="mt-2 text-sm" data-testid="receipt-balance">
              {balance > 0 ? (
                <>Paid so far {m(order.paid)} of {m(order.total)}. Balance {m(balance)}{next ? <>; next {m(Math.min(next.amount, balance))} due {shortDate(next.due)}</> : null}.</>
              ) : order.status === "refunded" ? (
                <>This order was refunded.</>
              ) : (
                <>Order fully paid. Thank you!</>
              )}
            </p>
          ) : (
            <p className="mt-2 text-sm">Kept as credit towards your next purchase.</p>
          )}
        </div>
        <p className="mt-4 text-center text-xs text-ink-3">Issued by {biz.name} through Seseo. Keep this receipt for your records.</p>
      </article>
    </main>
  );
}
