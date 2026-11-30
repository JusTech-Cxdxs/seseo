import { and, desc, eq, inArray } from "drizzle-orm";
import Link from "next/link";
import { db, schema } from "@/db";
import { ActionForm, Submit } from "@/components/forms";
import { Empty, Money, Stat, Status } from "@/components/ui";
import { rescheduleAction, saveCollectionsAction, waiveFeeAction } from "@/lib/actions/payments";
import { collectionSettings, instalmentBook } from "@/lib/payments/collections";
import { owedOn, shortDate } from "@/lib/payments/schedule";
import { VA_STATUS_HELP } from "@/lib/payments/virtual-accounts";
import { formatLocal } from "@/lib/time";

/** The owner's instalment book on /app/sales: due this week, overdue, collected, each plan, and the collection rules. */
export async function InstalmentBook({ businessId, tz, currency, canConfirm, canManage }: { businessId: string; tz: string; currency: string; canConfirm: boolean; canManage: boolean }) {
  const [book, settings, accounts] = await Promise.all([
    instalmentBook(businessId, tz),
    collectionSettings(businessId),
    db
      .select({ va: schema.virtualAccounts, name: schema.contacts.name })
      .from(schema.virtualAccounts)
      .innerJoin(schema.contacts, eq(schema.contacts.id, schema.virtualAccounts.contactId))
      .where(eq(schema.virtualAccounts.businessId, businessId))
      .orderBy(desc(schema.virtualAccounts.updatedAt))
      .limit(100),
  ]);
  const openPlans = book.plans.filter((r) => r.o.status !== "paid");
  const history = openPlans.length
    ? await db
        .select()
        .from(schema.auditLogs)
        .where(and(eq(schema.auditLogs.businessId, businessId), inArray(schema.auditLogs.target, openPlans.map((r) => r.o.id)), inArray(schema.auditLogs.action, ["instalment.reschedule", "instalment.waive_fee"])))
        .orderBy(desc(schema.auditLogs.createdAt))
        .limit(200)
    : [];
  const sum = (xs: Array<{ owed: number }>) => xs.reduce((s, x) => s + x.owed, 0);
  const collected = book.collected.reduce((s, r) => s + r.p.amount, 0);

  const Line = ({ l, overdue }: { l: (typeof book.overdue)[number]; overdue?: boolean }) => (
    <li className="card flex flex-wrap items-start justify-between gap-3 p-4" data-testid={overdue ? "overdue-row" : "due-row"}>
      <div className="min-w-0">
        <p className="font-semibold">
          <Link href={`/app/customers/${l.order.contactId}`} className="hover:text-brand">{l.name ?? l.phone ?? "Customer"}</Link>
          <span className="text-ink-3"> · {l.order.reference} · instalment {l.idx + 1} of {l.order.schedule.length}</span>
        </p>
        <p className="text-sm">
          Due {shortDate(l.due)}
          {overdue ? <span className="chip ml-2 bg-bad-soft text-bad">{l.daysLate} day{l.daysLate === 1 ? "" : "s"} overdue</span> : null}
          {l.paid ? <span className="text-ink-3"> · <Money v={l.paid} currency={currency} /> paid so far</span> : null}
          {l.lateFee ? <span className={l.waived ? "text-ink-3 line-through" : "text-warn"}> · late fee <Money v={l.lateFee} currency={currency} /></span> : null}
        </p>
      </div>
      <p className="font-display text-lg font-extrabold"><Money v={l.owed} currency={currency} /></p>
    </li>
  );

  return (
    <div className="space-y-6" data-testid="instalment-book">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
        <Stat label="Due this week" value={book.dueThisWeek.length} hint={<Money v={sum(book.dueThisWeek)} currency={currency} />} />
        <Stat label="Overdue" value={book.overdue.length} tone={book.overdue.length ? "warn" : "ok"} hint={<Money v={sum(book.overdue)} currency={currency} />} />
        <Stat label="Collected (30 days)" value={book.collected.length} hint={<Money v={collected} currency={currency} />} />
      </div>

      <section aria-labelledby="ov-h">
        <h2 id="ov-h" className="mb-2 font-display text-lg font-bold">Overdue</h2>
        {book.overdue.length ? <ul className="space-y-2">{book.overdue.map((l) => <Line key={`${l.order.id}-${l.idx}`} l={l} overdue />)}</ul> : <p className="text-sm text-ink-3">Nothing overdue.</p>}
      </section>

      <section aria-labelledby="wk-h">
        <h2 id="wk-h" className="mb-2 font-display text-lg font-bold">Due in the next 7 days</h2>
        {book.dueThisWeek.length ? <ul className="space-y-2">{book.dueThisWeek.map((l) => <Line key={`${l.order.id}-${l.idx}`} l={l} />)}</ul> : <p className="text-sm text-ink-3">Nothing due this week.</p>}
        <p className="mt-2 text-xs text-ink-3">Customers get a reminder 3 days and 1 day before, and 1, 3 and 7 days after a due date, with a link for exactly that instalment (or their own account number).</p>
      </section>

      <section aria-labelledby="plans-h">
        <h2 id="plans-h" className="mb-2 font-display text-lg font-bold">Plans</h2>
        {openPlans.length ? (
          <ul className="space-y-3">
            {openPlans.map(({ o, name, phone }) => {
              const log = history.filter((h) => h.target === o.id);
              return (
                <li key={o.id} className="card p-4" data-testid="plan-row">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <p className="font-semibold">
                      {name ?? phone ?? "Customer"} <span className="text-ink-3">· {o.reference}</span> <Status s={o.status} />
                    </p>
                    <p className="text-sm">Paid <Money v={o.paid} currency={o.currency} /> of <Money v={o.total} currency={o.currency} /></p>
                  </div>
                  <details className="mt-2">
                    <summary className="cursor-pointer text-sm font-semibold text-brand">Edit schedule</summary>
                    <ol className="mt-2 space-y-2 text-sm">
                      {o.schedule.map((s, i) => (
                        <li key={i} className="rounded-lg bg-panel-2 p-2" data-testid="plan-instalment">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span>
                              {i + 1}. {s.due}
                              {s.originalDue && s.originalDue !== s.due ? <span className="text-ink-3"> (was {s.originalDue})</span> : null}
                            </span>
                            <span className="flex items-center gap-2">
                              <Money v={owedOn(s)} currency={o.currency} />
                              {s.paidAt ? <Status s="paid" /> : s.due < book.today ? <span className="chip bg-bad-soft text-bad">overdue</span> : <Status s="pending" />}
                            </span>
                          </div>
                          {canConfirm && !s.paidAt ? (
                            <div className="mt-2 flex flex-wrap gap-3">
                              <ActionForm action={rescheduleAction} className="flex flex-wrap items-end gap-2">
                                <input type="hidden" name="orderId" value={o.id} />
                                <input type="hidden" name="idx" value={i} />
                                <div>
                                  <label className="label" htmlFor={`rs-${o.id}-${i}`}>New due date</label>
                                  <input id={`rs-${o.id}-${i}`} name="due" type="date" min={book.today} defaultValue={s.due} className="input" required />
                                </div>
                                <div>
                                  <label className="label" htmlFor={`rr-${o.id}-${i}`}>Reason</label>
                                  <input id={`rr-${o.id}-${i}`} name="reason" className="input" required minLength={3} placeholder="Customer asked; salary late" />
                                </div>
                                <Submit className="btn-ghost" pending="Saving…">Reschedule</Submit>
                              </ActionForm>
                              {s.lateFee && !s.lateFeeWaived ? (
                                <ActionForm action={waiveFeeAction} className="flex flex-wrap items-end gap-2">
                                  <input type="hidden" name="orderId" value={o.id} />
                                  <input type="hidden" name="idx" value={i} />
                                  <div>
                                    <label className="label" htmlFor={`wr-${o.id}-${i}`}>Why waive?</label>
                                    <input id={`wr-${o.id}-${i}`} name="reason" className="input" required minLength={3} />
                                  </div>
                                  <Submit className="btn-ghost" pending="Waiving…">Waive late fee</Submit>
                                </ActionForm>
                              ) : null}
                            </div>
                          ) : null}
                        </li>
                      ))}
                    </ol>
                    {log.length ? (
                      <ul className="mt-3 space-y-1 text-xs text-ink-3" aria-label="Changes" data-testid="plan-audit">
                        {log.map((h) => {
                          const d = h.detail as { instalment?: number; from?: string; to?: string; reason?: string; fee?: number };
                          return (
                            <li key={h.id}>
                              {formatLocal(h.createdAt, tz)} · {h.actor === "ai" ? "the agent (customer asked)" : "a team member"}:{" "}
                              {h.action === "instalment.reschedule" ? `instalment ${d.instalment} moved ${d.from} → ${d.to}` : `late fee waived on instalment ${d.instalment}`}
                              {d.reason ? ` — “${d.reason}”` : ""}
                            </li>
                          );
                        })}
                      </ul>
                    ) : null}
                  </details>
                </li>
              );
            })}
          </ul>
        ) : (
          <Empty title="No open instalment plans">Orders with instalments show up here with their due dates.</Empty>
        )}
      </section>

      <section aria-labelledby="col-h">
        <h2 id="col-h" className="mb-2 font-display text-lg font-bold">Collected in the last 30 days</h2>
        {book.collected.length ? (
          <div className="card overflow-x-auto">
            <table className="table">
              <thead><tr><th scope="col">When</th><th scope="col">Customer</th><th scope="col">Order</th><th scope="col">How</th><th scope="col" className="text-right">Amount</th></tr></thead>
              <tbody>
                {book.collected.map(({ p, orderRef, name }) => (
                  <tr key={p.id}>
                    <td className="whitespace-nowrap">{p.paidAt ? formatLocal(p.paidAt, tz) : ""}</td>
                    <td>{name ?? "Customer"}</td>
                    <td>{orderRef}</td>
                    <td>{(p.providerData as { channel?: string; autoDebit?: boolean }).channel === "virtual_account" ? "account number" : (p.providerData as { autoDebit?: boolean }).autoDebit ? "auto-debit" : p.provider}</td>
                    <td className="text-right"><Money v={p.amount} currency={p.currency} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="text-sm text-ink-3">Nothing collected on instalment plans yet.</p>
        )}
      </section>

      {accounts.length ? (
        <section aria-labelledby="va-h">
          <h2 id="va-h" className="mb-2 font-display text-lg font-bold">Customer account numbers</h2>
          <ul className="space-y-2" data-testid="virtual-accounts">
            {accounts.map(({ va, name }) => (
              <li key={va.id} className="card p-3 text-sm">
                <p className="font-semibold">
                  {name ?? "Customer"} <Status s={va.status} /> {va.accountNumber ? <span className="font-mono">{va.accountNumber}</span> : null} {va.bankName ? <span className="text-ink-3">· {va.bankName}</span> : null}
                </p>
                <p className="text-xs text-ink-3">{va.failureReason ? `${va.failureReason}. ` : ""}{VA_STATUS_HELP[va.status] ?? ""} Agreed in chat {formatLocal(va.consentAt, tz)}.</p>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {canManage ? (
        <section className="card p-5" aria-labelledby="rules-h">
          <h2 id="rules-h" className="text-lg font-bold">Collection rules</h2>
          <ActionForm action={saveCollectionsAction} className="mt-3 space-y-4">
            <fieldset className="space-y-2">
              <legend className="label">Personal account numbers</legend>
              <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="virtualAccounts" defaultChecked={settings.virtualAccounts} data-testid="va-toggle" /> Give each customer their own account number (asked in chat first)</label>
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="label" htmlFor="va-prov">Provider</label>
                  <select id="va-prov" name="virtualAccountProvider" className="input" defaultValue={settings.virtualAccountProvider}>
                    <option value="paystack">Paystack (dedicated virtual accounts)</option>
                    <option value="flutterwave">Flutterwave (permanent virtual accounts; needs the customer&apos;s BVN)</option>
                  </select>
                </div>
                <div>
                  <label className="label" htmlFor="va-bank">Paystack preferred bank</label>
                  <input id="va-bank" name="preferredBank" className="input" defaultValue={settings.preferredBank} placeholder="wema-bank" />
                  <p className="mt-1 text-xs text-ink-3">wema-bank or titan-paystack; test-bank with test keys.</p>
                </div>
              </div>
              <p className="text-xs text-ink-3">Transfers to these numbers are checked with the provider and matched to the customer&apos;s orders automatically. No receipts to check, no fake alerts.</p>
            </fieldset>
            <fieldset className="space-y-2">
              <legend className="label">Instalments</legend>
              <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="reminders" defaultChecked={settings.reminders} /> Send reminders (3 and 1 days before, 1, 3 and 7 days after)</label>
              <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="autoDebit" defaultChecked={settings.autoDebit} /> Offer card auto-debit to customers who paid by card and agree</label>
              <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="lateFeeEnabled" defaultChecked={settings.lateFeeEnabled} /> Add a late fee</label>
              <div className="grid gap-3 sm:grid-cols-3">
                <div>
                  <label className="label" htmlFor="lf-pct">Late fee (% of instalment)</label>
                  <input id="lf-pct" name="lateFeePercent" inputMode="decimal" className="input" defaultValue={settings.lateFeeBps / 100} />
                </div>
                <div>
                  <label className="label" htmlFor="lf-flat">Plus a flat amount (₦)</label>
                  <input id="lf-flat" name="lateFeeFlat" inputMode="decimal" className="input" defaultValue={settings.lateFeeFlat ? settings.lateFeeFlat / 100 : ""} />
                </div>
                <div>
                  <label className="label" htmlFor="lf-days">After how many days late</label>
                  <input id="lf-days" name="lateFeeAfterDays" type="number" min={1} max={60} className="input" defaultValue={settings.lateFeeAfterDays} />
                </div>
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="label" htmlFor="rs-days">The agent may move a due date by up to (days)</label>
                  <input id="rs-days" name="customerRescheduleDays" type="number" min={0} max={90} className="input" defaultValue={settings.customerRescheduleDays} />
                  <p className="mt-1 text-xs text-ink-3">0 = a person always decides.</p>
                </div>
                <div>
                  <label className="label" htmlFor="rs-times">Times per order</label>
                  <input id="rs-times" name="customerReschedulesPerOrder" type="number" min={0} max={6} className="input" defaultValue={settings.customerReschedulesPerOrder} />
                </div>
              </div>
            </fieldset>
            <Submit>Save collection rules</Submit>
          </ActionForm>
        </section>
      ) : null}
    </div>
  );
}
