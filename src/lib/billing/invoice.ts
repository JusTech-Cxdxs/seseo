import { formatMoney } from "@/lib/money";
import { billingConfig } from "./config";

/** Everything a printed invoice shows, worked out once for the page and the download. */
export function invoiceDoc(inv: {
  number: string;
  description: string;
  status: string;
  createdAt: Date;
  dueAt: Date;
  paidAt: Date | null;
  periodStart: Date | null;
  periodEnd: Date | null;
  listAmount: number;
  markup: number;
  subtotal: number;
  vatBps: number;
  vat: number;
  total: number;
  currency: string;
  reference: string;
  paidVia: string | null;
  billTo: { name?: string; email?: string };
}) {
  const day = (d: Date | null) => (d ? d.toLocaleDateString("en-NG", { day: "numeric", month: "long", year: "numeric", timeZone: "Africa/Lagos" }) : "");
  const period = inv.periodStart && inv.periodEnd ? `${day(inv.periodStart)} – ${day(inv.periodEnd)}` : "";
  const lines = [{ label: inv.description + (period ? ` (${period})` : ""), amount: inv.subtotal }];
  return {
    seller: billingConfig.seller,
    number: inv.number,
    status: inv.status === "paid" ? "PAID" : inv.status === "void" ? "VOID" : inv.dueAt < new Date() ? "OVERDUE" : "DUE",
    issued: day(inv.createdAt),
    due: day(inv.dueAt),
    paid: inv.paidAt ? `${day(inv.paidAt)}${inv.paidVia ? ` (${inv.paidVia.replace(/_/g, " ")})` : ""}` : "",
    billTo: inv.billTo,
    reference: inv.reference,
    lines,
    subtotal: formatMoney(inv.subtotal, inv.currency),
    vatLabel: `VAT (${(inv.vatBps / 100).toLocaleString("en-NG", { maximumFractionDigits: 2 })}%)`,
    showVat: inv.vatBps > 0,
    vat: formatMoney(inv.vat, inv.currency),
    total: formatMoney(inv.total, inv.currency),
    money: (v: number) => formatMoney(v, inv.currency),
  };
}

const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** A standalone printable HTML file (the "Download" button). Every value is escaped. */
export function invoiceHtml(d: ReturnType<typeof invoiceDoc>) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Invoice ${esc(d.number)}</title>
<style>body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#0f172a;max-width:760px;margin:40px auto;padding:0 24px}h1{font-size:28px;margin:0}table{width:100%;border-collapse:collapse;margin-top:24px}td,th{padding:10px 8px;border-bottom:1px solid #e2e8f0;text-align:left}td.r,th.r{text-align:right}.muted{color:#64748b;font-size:13px}.tag{display:inline-block;border:2px solid #0f172a;padding:2px 10px;font-weight:700;letter-spacing:.1em}.grid{display:flex;justify-content:space-between;gap:24px;margin-top:24px}.tot td{font-weight:700;font-size:18px;border-bottom:0}</style></head><body>
<div class="grid"><div><h1>Invoice</h1><p class="muted">${esc(d.number)}</p></div><div style="text-align:right"><strong>${esc(d.seller.name)}</strong><div class="muted">${esc(d.seller.address)}${d.seller.tin ? `<br>TIN ${esc(d.seller.tin)}` : ""}<br>${esc(d.seller.email)}</div></div></div>
<div class="grid"><div><div class="muted">Bill to</div><strong>${esc(d.billTo.name)}</strong><div class="muted">${esc(d.billTo.email)}</div></div><div style="text-align:right"><div class="muted">Issued ${esc(d.issued)}</div><div class="muted">Due ${esc(d.due)}</div>${d.paid ? `<div class="muted">Paid ${esc(d.paid)}</div>` : ""}<p><span class="tag">${esc(d.status)}</span></p></div></div>
<table><thead><tr><th>Description</th><th class="r">Amount</th></tr></thead><tbody>
${d.lines.map((l) => `<tr><td>${esc(l.label)}</td><td class="r">${esc(d.money(l.amount))}</td></tr>`).join("")}
<tr><td class="r">Subtotal</td><td class="r">${esc(d.subtotal)}</td></tr>
${d.showVat ? `<tr><td class="r">${esc(d.vatLabel)}</td><td class="r">${esc(d.vat)}</td></tr>` : ""}
<tr class="tot"><td class="r">Total</td><td class="r">${esc(d.total)}</td></tr></tbody></table>
<p class="muted">Payment reference ${esc(d.reference)}. Pay online from Billing in your Seseo dashboard.</p></body></html>`;
}
