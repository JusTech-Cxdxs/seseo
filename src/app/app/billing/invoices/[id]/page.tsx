import { and, eq } from "drizzle-orm";
import Link from "next/link";
import { notFound } from "next/navigation";
import { db, schema } from "@/db";
import { requireWorkspace } from "@/lib/auth";
import { invoiceDoc } from "@/lib/billing/invoice";
import { PrintButton } from "./print-button";

export const metadata = { title: "Invoice" };
export const dynamic = "force-dynamic";

/** Printable invoice (Print → Save as PDF), or download it as a file. Only the account's owner sees it. */
export default async function InvoicePage({ params }: { params: Promise<{ id: string }> }) {
  const ws = await requireWorkspace("billing.manage");
  const { id } = await params;
  const [inv] = await db.select().from(schema.platformInvoices).where(and(eq(schema.platformInvoices.id, id), eq(schema.platformInvoices.accountId, ws.account.id)));
  if (!inv) notFound();
  const d = invoiceDoc(inv);
  return (
    <div className="mx-auto max-w-3xl">
      {/* Print only the invoice, not the dashboard around it. */}
      <style>{`@media print { body * { visibility: hidden !important; } #invoice, #invoice * { visibility: visible !important; } #invoice { position: absolute; inset: 0 auto auto 0; width: 100%; box-shadow: none !important; border: 0 !important; } }`}</style>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <Link href="/app/billing" className="btn-ghost">← Billing</Link>
        <div className="flex gap-2">
          <a className="btn-ghost" href={`/app/billing/invoices/${inv.id}/download`} data-testid="invoice-download">Download</a>
          <PrintButton />
        </div>
      </div>
      <article id="invoice" className="card bg-white p-8 text-slate-900" data-testid="invoice">
        <header className="flex flex-wrap justify-between gap-6">
          <div>
            <h1 className="text-3xl font-extrabold">Invoice</h1>
            <p className="text-sm text-slate-500" data-testid="invoice-number">{d.number}</p>
          </div>
          <div className="text-right text-sm">
            <p className="font-bold">{d.seller.name}</p>
            <p className="text-slate-500">{d.seller.address}</p>
            {d.seller.tin ? <p className="text-slate-500">TIN {d.seller.tin}</p> : null}
            <p className="text-slate-500">{d.seller.email}</p>
          </div>
        </header>
        <div className="mt-6 flex flex-wrap justify-between gap-6 text-sm">
          <div>
            <p className="text-slate-500">Bill to</p>
            <p className="font-bold">{d.billTo.name}</p>
            <p className="text-slate-500">{d.billTo.email}</p>
          </div>
          <div className="text-right">
            <p className="text-slate-500">Issued {d.issued}</p>
            <p className="text-slate-500">Due {d.due}</p>
            {d.paid ? <p className="text-slate-500">Paid {d.paid}</p> : null}
            <p className="mt-2 inline-block border-2 border-slate-900 px-3 py-0.5 font-bold tracking-widest" data-testid="invoice-status">{d.status}</p>
          </div>
        </div>
        <table className="mt-8 w-full text-sm">
          <thead><tr className="border-b border-slate-200 text-left"><th className="py-2">Description</th><th className="py-2 text-right">Amount</th></tr></thead>
          <tbody>
            {d.lines.map((l, n) => (
              <tr key={n} className="border-b border-slate-200"><td className="py-2">{l.label}</td><td className="py-2 text-right tabular-nums">{d.money(l.amount)}</td></tr>
            ))}
            <tr><td className="py-2 text-right">Subtotal</td><td className="py-2 text-right tabular-nums">{d.subtotal}</td></tr>
            {d.showVat ? <tr><td className="py-2 text-right" data-testid="invoice-vat-label">{d.vatLabel}</td><td className="py-2 text-right tabular-nums">{d.vat}</td></tr> : null}
            <tr className="text-lg font-extrabold"><td className="py-2 text-right">Total</td><td className="py-2 text-right tabular-nums" data-testid="invoice-total">{d.total}</td></tr>
          </tbody>
        </table>
        <p className="mt-6 text-xs text-slate-500">Payment reference {d.reference}. Amounts in Nigerian naira.</p>
      </article>
    </div>
  );
}
