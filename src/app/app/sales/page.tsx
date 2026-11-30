import { and, desc, eq, inArray } from "drizzle-orm";
import Link from "next/link";
import { db, schema } from "@/db";
import { ActionForm, Submit } from "@/components/forms";
import { Empty, Money, PageHeader, Stat, Status } from "@/components/ui";
import { confirmTransfer, newOrder, rejectTransfer, sendPaymentLink } from "@/lib/actions/crm";
import { refundAction } from "@/lib/actions/payments";
import { receiptUrl } from "@/lib/payments/receipts";
import { InstalmentBook } from "./instalments";
import { requireWorkspace } from "@/lib/auth";
import { formatMoney } from "@/lib/money";
import { can } from "@/lib/permissions";
import { formatLocal, localDay } from "@/lib/time";

export const metadata = { title: "Orders & payments" };

const TABS = [
  { key: "orders", label: "Orders" },
  { key: "instalments", label: "Instalment book" },
  { key: "payments", label: "Payments" },
  { key: "transfers", label: "Transfers to confirm" },
] as const;
type Tab = (typeof TABS)[number]["key"];

const safeUrl = (u: string | null) => (u && /^(https?:\/\/|\/)/i.test(u) ? u : null);

function attributionLabel(a: unknown) {
  const x = (a ?? {}) as { referral?: { headline?: string; sourceId?: string; sourceType?: string }; channel?: string; campaign?: string; partner?: string; adId?: string };
  if (x.referral) return `Ad: ${x.referral.headline ?? x.referral.sourceId ?? "click-to-chat"}`;
  if (x.campaign) return `Campaign: ${x.campaign}`;
  if (x.partner) return `Partner: ${x.partner}`;
  if (x.adId) return `Ad ${x.adId}`;
  if (x.channel) return x.channel;
  return "Direct";
}

export default async function SalesPage({ searchParams }: { searchParams: Promise<{ tab?: string; status?: string }> }) {
  const ws = await requireWorkspace("payments.read");
  const sp = await searchParams;
  const tab: Tab = TABS.some((t) => t.key === sp.tab) ? (sp.tab as Tab) : "orders";
  const biz = ws.business.id;
  const tz = ws.business.timezone;
  const cur = ws.business.currency;
  const canConfirm = can(ws.role, "payments.confirm");
  const canSell = can(ws.role, "customers.edit");
  const today = localDay(new Date(), tz);

  const [transfers, orders, payments, products] = await Promise.all([
    db
      .select({ p: schema.payments, name: schema.contacts.name, phone: schema.contacts.phone, orderRef: schema.orders.reference, orderTotal: schema.orders.total, orderPaid: schema.orders.paid })
      .from(schema.payments)
      .leftJoin(schema.contacts, eq(schema.contacts.id, schema.payments.contactId))
      .leftJoin(schema.orders, eq(schema.orders.id, schema.payments.orderId))
      .where(and(eq(schema.payments.businessId, biz), eq(schema.payments.status, "pending_review")))
      .orderBy(desc(schema.payments.createdAt))
      .limit(100),
    tab === "orders"
      ? db
          .select({ o: schema.orders, name: schema.contacts.name, phone: schema.contacts.phone })
          .from(schema.orders)
          .innerJoin(schema.contacts, eq(schema.contacts.id, schema.orders.contactId))
          .where(and(eq(schema.orders.businessId, biz), ...(sp.status && ["pending", "part_paid", "paid", "cancelled", "refunded"].includes(sp.status) ? [eq(schema.orders.status, sp.status)] : [])))
          .orderBy(desc(schema.orders.createdAt))
          .limit(100)
      : Promise.resolve([]),
    tab === "payments"
      ? db
          .select({ p: schema.payments, name: schema.contacts.name, orderRef: schema.orders.reference })
          .from(schema.payments)
          .leftJoin(schema.contacts, eq(schema.contacts.id, schema.payments.contactId))
          .leftJoin(schema.orders, eq(schema.orders.id, schema.payments.orderId))
          .where(eq(schema.payments.businessId, biz))
          .orderBy(desc(schema.payments.createdAt))
          .limit(100)
      : Promise.resolve([]),
    canSell && tab === "orders"
      ? db
          .select({ id: schema.products.id, name: schema.products.name, price: schema.products.price, stock: schema.products.stock, instalmentMonths: schema.products.instalmentMonths })
          .from(schema.products)
          .where(and(eq(schema.products.businessId, biz), eq(schema.products.active, true)))
          .orderBy(schema.products.name)
      : Promise.resolve([]),
  ]);
  const openOrders = tab === "orders" ? orders.filter((r) => ["pending", "part_paid"].includes(r.o.status)) : [];
  const toCollect = openOrders.reduce((s, r) => s + (r.o.total - r.o.paid), 0);
  const waiting = transfers.reduce((s, r) => s + r.p.amount, 0);
  const linkCounts =
    tab === "orders" && orders.length
      ? await db
          .select({ orderId: schema.payments.orderId, status: schema.payments.status })
          .from(schema.payments)
          .where(and(eq(schema.payments.businessId, biz), inArray(schema.payments.orderId, orders.map((r) => r.o.id))))
      : [];

  return (
    <div className="mx-auto max-w-6xl">
      <PageHeader title="Orders & payments" subtitle="Every order, every naira in, and bank transfers waiting for you to check." />

      <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-3">
        <Stat label="Transfers to confirm" value={transfers.length} tone={transfers.length ? "warn" : "ok"} hint={<Money v={waiting} currency={cur} />} href="/app/sales?tab=transfers" />
        {tab === "orders" ? <Stat label="Open orders" value={openOrders.length} hint={<>To collect: <Money v={toCollect} currency={cur} /></>} /> : null}
      </div>

      <nav className="mb-4 flex flex-wrap gap-2" aria-label="Sections">
        {TABS.map((t) => (
          <Link
            key={t.key}
            href={`/app/sales?tab=${t.key}`}
            aria-current={tab === t.key ? "page" : undefined}
            className={tab === t.key ? "btn-primary" : "btn-ghost"}
            data-testid={`tab-${t.key}`}
          >
            {t.label}
            {t.key === "transfers" && transfers.length ? <span className="chip bg-warn-soft text-warn">{transfers.length}</span> : null}
          </Link>
        ))}
      </nav>

      {tab === "transfers" ? (
        transfers.length ? (
          <ul className="space-y-3" data-testid="transfers">
            {transfers.map(({ p, name, phone, orderRef, orderTotal, orderPaid }) => {
              const proof = safeUrl(p.proofUrl);
              return (
                <li key={p.id} className="card flex flex-wrap items-center gap-4 p-4" data-testid="transfer-row">
                  <div className="min-w-0 flex-1">
                    <p className="font-display text-xl font-extrabold"><Money v={p.amount} currency={p.currency} /></p>
                    <p className="text-sm">
                      {name ?? phone ?? "Customer"}
                      {orderRef ? <> · order {orderRef} (<Money v={orderPaid ?? 0} currency={p.currency} compact /> of <Money v={orderTotal ?? 0} currency={p.currency} compact /> paid)</> : null}
                    </p>
                    <p className="text-xs text-ink-3">{p.reference} · sent {formatLocal(p.createdAt, tz)}</p>
                    {proof ? (
                      <a href={proof} target="_blank" rel="noopener noreferrer" className="mt-1 inline-block text-sm font-semibold text-brand underline" data-testid="transfer-proof">
                        View their receipt
                      </a>
                    ) : (
                      <p className="mt-1 text-sm text-ink-3">No receipt attached</p>
                    )}
                  </div>
                  {canConfirm ? (
                    <div className="flex flex-wrap gap-2">
                      <form action={confirmTransfer}>
                        <input type="hidden" name="paymentId" value={p.id} />
                        <button className="btn-primary" data-testid="confirm-transfer">✓ Confirm received</button>
                      </form>
                      <form action={rejectTransfer}>
                        <input type="hidden" name="paymentId" value={p.id} />
                        <button className="btn-ghost text-bad" data-testid="reject-transfer">Reject</button>
                      </form>
                    </div>
                  ) : (
                    <p className="text-sm text-ink-3">A manager needs to confirm this.</p>
                  )}
                </li>
              );
            })}
            <li className="text-xs text-ink-3">Only confirm after you see the money in your bank account. Receipts can be faked.</li>
          </ul>
        ) : (
          <Empty title="Nothing to confirm">When a customer sends a transfer receipt, it waits here for you to check against your bank.</Empty>
        )
      ) : null}

      {tab === "instalments" ? <InstalmentBook businessId={biz} tz={tz} currency={cur} canConfirm={canConfirm} canManage={can(ws.role, "business.manage")} /> : null}

      {tab === "payments" ? (
        payments.length ? (
          <div className="card overflow-x-auto">
            <table className="table" data-testid="payments-table">
              <thead>
                <tr>
                  <th scope="col">Reference</th>
                  <th scope="col">Customer</th>
                  <th scope="col">Order</th>
                  <th scope="col">How</th>
                  <th scope="col" className="text-right">Amount</th>
                  <th scope="col">Status</th>
                  <th scope="col">When</th>
                  <th scope="col"><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {payments.map(({ p, name, orderRef }) => (
                  <tr key={p.id} data-testid="payment-row">
                    <td className="whitespace-nowrap">{p.reference}</td>
                    <td>{p.contactId ? <Link href={`/app/customers/${p.contactId}`} className="hover:text-brand">{name ?? "Customer"}</Link> : "—"}</td>
                    <td className="whitespace-nowrap">{orderRef ?? "—"}</td>
                    <td>{p.provider}</td>
                    <td className="text-right"><Money v={p.amount} currency={p.currency} /></td>
                    <td><Status s={p.status} /></td>
                    <td className="whitespace-nowrap text-ink-2">{formatLocal(p.paidAt ?? p.createdAt, tz)}</td>
                    <td className="min-w-48">
                      {["paid", "part_refunded", "refunded"].includes(p.status) ? (
                        <a href={receiptUrl(p.reference)} target="_blank" rel="noopener noreferrer" className="text-sm font-semibold text-brand underline">Receipt</a>
                      ) : null}
                      {canConfirm && ["paid", "part_refunded"].includes(p.status) && p.provider !== "credit" ? (
                        <details className="mt-1">
                          <summary className="cursor-pointer text-sm text-ink-2" data-testid="refund-open">Refund…</summary>
                          <ActionForm action={refundAction} className="mt-2 space-y-2">
                            <input type="hidden" name="paymentId" value={p.id} />
                            <div>
                              <label className="label" htmlFor={`rf-a-${p.id}`}>Amount (₦)</label>
                              <input id={`rf-a-${p.id}`} name="amount" inputMode="decimal" className="input" defaultValue={p.amount / 100} required />
                            </div>
                            <div>
                              <label className="label" htmlFor={`rf-r-${p.id}`}>Reason</label>
                              <input id={`rf-r-${p.id}`} name="reason" className="input" required minLength={3} placeholder="Item returned" />
                            </div>
                            <p className="text-xs text-ink-3">{p.provider === "paystack" || p.provider === "flutterwave" ? `Sent back through ${p.provider}.` : "Recorded only: pay the customer back yourself."}</p>
                            <Submit className="btn-danger" pending="Refunding…">Refund</Submit>
                          </ActionForm>
                        </details>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty title="No payments yet">Payment links and transfers show up here.</Empty>
        )
      ) : null}

      {tab === "orders" ? (
        <div className="grid gap-6 xl:grid-cols-[1fr_320px]">
          <section aria-label="Orders">
            <form className="mb-3 flex flex-wrap items-end gap-2" aria-label="Filter orders">
              <input type="hidden" name="tab" value="orders" />
              <div>
                <label htmlFor="o-status" className="label">Status</label>
                <select id="o-status" name="status" defaultValue={sp.status ?? ""} className="input">
                  <option value="">All</option>
                  <option value="pending">pending</option>
                  <option value="part_paid">part paid</option>
                  <option value="paid">paid</option>
                  <option value="cancelled">cancelled</option>
                  <option value="refunded">refunded</option>
                </select>
              </div>
              <button className="btn-ghost" type="submit">Show</button>
            </form>
            {orders.length ? (
              <ul className="space-y-3" data-testid="orders">
                {orders.map(({ o, name, phone }) => {
                  const links = linkCounts.filter((l) => l.orderId === o.id);
                  return (
                    <li key={o.id} className="card p-4" data-testid="order-row">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0">
                          <p className="font-semibold">
                            {o.reference} <Status s={o.status} />
                          </p>
                          <p className="text-sm">
                            <Link href={`/app/customers/${o.contactId}`} className="hover:text-brand">{name ?? phone ?? "Customer"}</Link>
                            <span className="text-ink-3"> · {o.items.map((i) => `${i.qty}× ${i.name}`).join(", ")}</span>
                          </p>
                          <p className="text-xs text-ink-3">
                            {formatLocal(o.createdAt, tz)} · by {o.createdBy === "ai" ? "the agent" : o.createdBy === "human" ? "the team" : "API"} · {attributionLabel(o.attribution)}
                            {links.length ? ` · ${links.length} payment${links.length === 1 ? "" : "s"}` : ""}
                          </p>
                        </div>
                        <div className="text-right">
                          <p className="font-display text-lg font-extrabold"><Money v={o.total} currency={o.currency} /></p>
                          <p className="text-xs text-ink-2">Paid <Money v={o.paid} currency={o.currency} />{o.discount ? <> · discount <Money v={o.discount} currency={o.currency} /></> : null}</p>
                        </div>
                      </div>
                      {o.schedule.length ? (
                        <details className="mt-2">
                          <summary className="cursor-pointer text-sm font-semibold text-brand">Instalments ({o.schedule.filter((s) => s.paidAt).length} of {o.schedule.length} paid)</summary>
                          <ol className="mt-2 space-y-1 text-sm" data-testid="instalments">
                            {o.schedule.map((s, i) => {
                              const overdue = !s.paidAt && s.due < today;
                              return (
                                <li key={i} className="flex justify-between gap-2 rounded-lg bg-panel-2 px-2 py-1">
                                  <span>{s.due}</span>
                                  <span className="flex items-center gap-2">
                                    <Money v={s.amount} currency={o.currency} />
                                    {s.paidAt ? <Status s="paid" /> : overdue ? <span className="chip bg-bad-soft text-bad">overdue</span> : <Status s="pending" />}
                                  </span>
                                </li>
                              );
                            })}
                          </ol>
                        </details>
                      ) : null}
                      {canSell && ["pending", "part_paid"].includes(o.status) ? (
                        <ActionForm action={sendPaymentLink} className="mt-3 flex flex-wrap items-center gap-2">
                          <input type="hidden" name="orderId" value={o.id} />
                          <Submit className="btn-ghost" pending="Making link…">🔗 Send payment link</Submit>
                        </ActionForm>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            ) : (
              <Empty title="No orders yet">Orders the agent or your team create show up here.</Empty>
            )}
          </section>

          {canSell ? (
            <aside className="card h-fit p-4" aria-labelledby="new-order-h">
              <h2 id="new-order-h" className="font-display text-lg font-bold">New order</h2>
              {products.length ? (
                <ActionForm action={newOrder} className="mt-3 space-y-3" resetOnOk>
                  <div>
                    <label htmlFor="no-phone" className="label">Customer’s phone</label>
                    <input id="no-phone" name="phone" className="input" inputMode="tel" required placeholder="0803 123 4567" />
                  </div>
                  <div>
                    <label htmlFor="no-name" className="label">Name (only if new)</label>
                    <input id="no-name" name="name" className="input" />
                  </div>
                  <div>
                    <label htmlFor="no-product" className="label">Product</label>
                    <select id="no-product" name="productId" className="input" required>
                      {products.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name} · {formatMoney(p.price, cur)}{p.stock !== null ? ` · ${p.stock} left` : ""}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    <div>
                      <label htmlFor="no-qty" className="label">Qty</label>
                      <input id="no-qty" name="qty" type="number" min={1} max={1000} defaultValue={1} className="input" />
                    </div>
                    <div>
                      <label htmlFor="no-discount" className="label">Discount %</label>
                      <input id="no-discount" name="discount" type="number" min={0} max={100} step="0.5" defaultValue={0} className="input" />
                    </div>
                    <div>
                      <label htmlFor="no-months" className="label">Months</label>
                      <input id="no-months" name="months" type="number" min={0} max={36} defaultValue={0} className="input" aria-describedby="no-months-hint" />
                    </div>
                  </div>
                  <p id="no-months-hint" className="text-xs text-ink-3">Months: 0 for one payment, or spread it into instalments.</p>
                  <div>
                    <label htmlFor="no-note" className="label">Note</label>
                    <input id="no-note" name="note" className="input" placeholder="Delivery to Lekki on Friday" />
                  </div>
                  <Submit className="btn-primary w-full">Create order</Submit>
                </ActionForm>
              ) : (
                <p className="mt-2 text-sm text-ink-2">Add products to your <Link href="/app/catalogue" className="text-brand underline">catalogue</Link> first.</p>
              )}
            </aside>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
