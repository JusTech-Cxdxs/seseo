import { desc, eq, sql } from "drizzle-orm";
import Link from "next/link";
import { db, schema } from "@/db";
import { ActionForm, Submit } from "@/components/forms";
import { CHANNEL_META, Money, PageHeader, Status } from "@/components/ui";
import { payInvoice, selectLicence, selectPlan, setAutoCharge, setBillingEmail, toggleCancel } from "@/lib/actions/billing";
import { requireWorkspace } from "@/lib/auth";
import { access, billingEmail, confirmReturn, licenceSchedule, quote, savedAuthorization } from "@/lib/billing/core";
import { billingConfig, DAY } from "@/lib/billing/config";
import { ALL_CHANNELS, PLANS, planInfo } from "@/lib/pricing";

export const metadata = { title: "Billing" };
export const dynamic = "force-dynamic";

const day = (d: Date | null | undefined) => (d ? d.toLocaleDateString("en-NG", { day: "numeric", month: "short", year: "numeric", timeZone: "Africa/Lagos" }) : "—");

function Bar({ value, max, testId }: { value: number; max: number; testId?: string }) {
  const pct = Math.min(100, Math.round((value / Math.max(1, max)) * 100));
  return (
    <div className="h-2 overflow-hidden rounded-full bg-panel-2" data-testid={testId} role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
      <div className={`h-full ${pct >= 100 ? "bg-bad" : pct >= 80 ? "bg-warn" : "bg-ok"}`} style={{ width: `${pct}%` }} />
    </div>
  );
}

/** The owner's billing page: plan, trial, usage against the plan, paying, the card, invoices. */
export default async function BillingPage({ searchParams }: { searchParams: Promise<{ reference?: string; paid?: string; error?: string; pilot?: string }> }) {
  const ws = await requireWorkspace("billing.manage");
  const sp = await searchParams;
  const accountId = ws.account.id;
  const returned = sp.reference ? await confirmReturn(accountId, sp.reference) : false;
  const a = await access(accountId);
  const b = a.billing;
  const invoices = await db.select().from(schema.platformInvoices).where(eq(schema.platformInvoices.accountId, accountId)).orderBy(desc(schema.platformInvoices.dueAt)).limit(100);
  const open = invoices.filter((i) => i.status === "open").sort((x, y) => x.dueAt.getTime() - y.dueAt.getTime());
  const [counts] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.businesses).where(eq(schema.businesses.accountId, accountId));
  const [licence] = await db.select().from(schema.licences).where(eq(schema.licences.accountId, accountId)).orderBy(desc(schema.licences.createdAt)).limit(1);
  const card = savedAuthorization(b);
  const prices = { starter: await quote(accountId, "starter"), growth: await quote(accountId, "growth"), enterprise: await quote(accountId, "enterprise") };
  const preview = licenceSchedule(prices.enterprise.subtotal, 40, 3, new Date(Date.now() + billingConfig.pilotDays * DAY));
  const email = await billingEmail(accountId);
  const subPlan = b.plan === "starter" || b.plan === "growth";
  const vat = billingConfig.vatBps > 0 ? ` + ${(billingConfig.vatBps / 100).toLocaleString("en-NG")}% VAT` : "";

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <PageHeader title="Billing" subtitle={`${ws.account.name} · your Seseo plan, payments and invoices`} />

      {sp.paid || returned ? <p role="status" className="rounded-xl bg-ok-soft px-4 py-3 text-sm text-ok" data-testid="billing-paid">Thank you: payment received.</p> : null}
      {sp.pilot ? <p role="status" className="rounded-xl bg-ok-soft px-4 py-3 text-sm text-ok">Your 30-day guided pilot has started. Your payment schedule is below: pay whenever you&apos;re ready, or let us charge your saved card on each due date.</p> : null}
      {sp.error ? <p role="alert" className="rounded-xl bg-bad-soft px-4 py-3 text-sm text-bad">{sp.error === "card" ? "Your saved card was declined. Pay by card or transfer through Paystack instead." : "We couldn't start the payment. Please try again."}</p> : null}

      <section className="grid gap-4 md:grid-cols-3" aria-label="Your plan">
        <div className="card p-5 md:col-span-2" data-testid="billing-plan">
          <p className="text-xs font-semibold tracking-wide text-ink-3 uppercase">Current plan</p>
          <p className="mt-1 flex items-center gap-3 font-display text-3xl font-extrabold">
            {planInfo(b.plan)?.name ?? "Free trial"} <Status s={b.status} />
          </p>
          <div className="mt-3 space-y-1 text-sm text-ink-2">
            {a.trialDaysLeft !== null ? <p data-testid="trial-days">Free trial: <strong>{a.trialDaysLeft} days left</strong> (ends {day(b.trialEndsAt)}).</p> : null}
            {a.pilotDaysLeft !== null ? <p>Guided pilot: <strong>{a.pilotDaysLeft} days left</strong> (ends {day(b.pilotEndsAt)}). We train the agent with your team.</p> : null}
            {subPlan && b.currentPeriodEnd ? <p>{b.cancelAtPeriodEnd ? "Ends" : "Renews"} on <strong>{day(b.currentPeriodEnd)}</strong>{b.pendingPlan ? ` (moving to ${planInfo(b.pendingPlan)?.name})` : ""}.</p> : null}
            {a.graceDaysLeft !== null ? <p className="text-warn">Payment overdue: read-only in {a.graceDaysLeft} days ({day(b.graceEndsAt)}).</p> : null}
            {b.status === "comped" ? <p>Managed by Seseo: no payment needed.</p> : null}
            {licence ? <p>Enterprise licence: {licence.mode === "outright" ? "paid outright" : `${licence.depositPercent}% deposit + ${licence.months} monthly`} · <Status s={licence.status} /></p> : null}
          </div>
          {subPlan && b.currentPeriodEnd && b.status !== "read_only" ? (
            <form action={toggleCancel} className="mt-4">
              <input type="hidden" name="cancel" value={b.cancelAtPeriodEnd ? "0" : "1"} />
              <button className="btn-ghost text-sm">{b.cancelAtPeriodEnd ? "Keep my subscription" : "Cancel at the end of this period"}</button>
            </form>
          ) : null}
        </div>
        <div className="card space-y-4 p-5" data-testid="billing-usage">
          <div>
            <p className="flex justify-between text-sm"><span className="font-semibold">Agent replies this month</span><span className="tabular-nums">{a.replies.toLocaleString("en-NG")} / {a.limits.replies.toLocaleString("en-NG")}</span></p>
            <Bar value={a.replies} max={a.limits.replies} testId="usage-replies" />
            {a.overCap ? <p className="mt-1 text-xs text-warn">Limit reached: replies now wait for your approval.</p> : null}
          </div>
          <div>
            <p className="flex justify-between text-sm"><span className="font-semibold">Businesses</span><span className="tabular-nums">{Number(counts?.n ?? 0)} / {a.limits.businesses}</span></p>
            <Bar value={Number(counts?.n ?? 0)} max={a.limits.businesses} />
          </div>
          <div>
            <p className="text-sm font-semibold">Channels on your plan</p>
            <p className="mt-1 flex flex-wrap gap-1">
              {ALL_CHANNELS.map((c) => (
                <span key={c} className={`chip ${a.limits.channels.includes(c) ? "bg-ok-soft text-ok" : "bg-panel-2 text-ink-3 line-through"}`}>{CHANNEL_META[c]?.label ?? c}</span>
              ))}
            </p>
          </div>
        </div>
      </section>

      {open.length ? (
        <section className="card p-5" aria-labelledby="due-h">
          <h2 id="due-h" className="text-lg font-bold">To pay</h2>
          <table className="table mt-3">
            <thead><tr><th>Invoice</th><th>For</th><th>Due</th><th className="text-right">Amount</th><th /></tr></thead>
            <tbody>
              {open.map((i) => (
                <tr key={i.id}>
                  <td><Link className="font-semibold text-brand" href={`/app/billing/invoices/${i.id}`}>{i.number}</Link></td>
                  <td>{i.description}</td>
                  <td className={i.dueAt < new Date() ? "text-bad" : ""}>{day(i.dueAt)}</td>
                  <td className="text-right"><Money v={i.total} /></td>
                  <td>
                    <form action={payInvoice} className="flex flex-wrap justify-end gap-2">
                      <input type="hidden" name="invoiceId" value={i.id} />
                      {card ? <button className="btn-ghost px-3 py-1.5 text-sm" name="method" value="saved">Pay with {b.cardBrand ?? "card"} ••{b.cardLast4}</button> : null}
                      <button className="btn-primary px-3 py-1.5 text-sm" name="method" value="checkout" data-testid={`pay-${i.number}`}>Pay now</button>
                    </form>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ) : null}

      {b.plan !== "enterprise" || b.status === "read_only" ? (
        <section aria-labelledby="plans-h">
          <h2 id="plans-h" className="mb-3 text-lg font-bold">{subPlan ? "Change plan" : "Choose a plan"}</h2>
          <div className="grid gap-4 md:grid-cols-3">
            {PLANS.map((p) => (
              <div key={p.key} className={`card flex flex-col p-5 ${"highlight" in p && p.highlight ? "ring-2 ring-brand" : ""}`} data-testid={`plan-${p.key}`}>
                <h3 className="font-bold">{p.name}</h3>
                <p className="mt-1 font-display text-2xl font-extrabold">
                  <Money v={prices[p.key].subtotal} />
                  <span className="text-sm font-semibold text-ink-3">{"monthly" in p ? "/month" : " licence"}{vat}</span>
                </p>
                <p className="mt-1 text-sm text-ink-2">{p.blurb}</p>
                <ul className="mt-3 flex-1 space-y-1 text-sm text-ink-2">{p.features.map((f) => <li key={f}>✓ {f}</li>)}</ul>
                {p.key === "enterprise" ? (
                  <ActionForm action={selectLicence} className="mt-4 space-y-2">
                    <fieldset className="space-y-1 text-sm">
                      <legend className="label">How would you like to pay?</legend>
                      <label className="flex items-center gap-2"><input type="radio" name="mode" value="instalments" defaultChecked /> Deposit + monthly instalments</label>
                      <label className="flex items-center gap-2"><input type="radio" name="mode" value="outright" /> Outright</label>
                    </fieldset>
                    <div className="grid grid-cols-2 gap-2">
                      <div><label className="label" htmlFor="dep">Deposit %</label><input id="dep" className="input" type="number" name="deposit" min={20} max={90} defaultValue={40} /></div>
                      <div><label className="label" htmlFor="mon">Months</label><input id="mon" className="input" type="number" name="months" min={1} max={12} defaultValue={3} /></div>
                    </div>
                    <p className="text-xs text-ink-3">
                      E.g. 40% + 3: {preview.map((s) => <span key={s.no}>{s.no > 1 ? " · " : ""}<Money v={s.amount} /></span>)} (before VAT). The 30-day guided pilot starts now; the first payment is due when it ends.
                    </p>
                    <Submit className="btn-primary w-full">Start the guided pilot</Submit>
                  </ActionForm>
                ) : (
                  <ActionForm action={selectPlan} className="mt-4">
                    <input type="hidden" name="plan" value={p.key} />
                    <Submit className={b.plan === p.key ? "btn-ghost w-full" : "btn-primary w-full"}>{b.plan === p.key ? "Your plan" : `Choose ${p.name}`}</Submit>
                  </ActionForm>
                )}
              </div>
            ))}
          </div>
        </section>
      ) : null}

      <section className="grid gap-4 md:grid-cols-2">
        <div className="card p-5" data-testid="payment-method">
          <h2 className="text-lg font-bold">Payment method</h2>
          {card ? (
            <p className="mt-2 text-sm">Saved card: <strong className="capitalize">{b.cardBrand}</strong> ending <strong>{b.cardLast4}</strong>{b.cardExp ? ` · expires ${b.cardExp}` : ""}</p>
          ) : (
            <p className="mt-2 text-sm text-ink-2">No card saved yet. Your card is saved securely by Paystack the first time you pay by card.</p>
          )}
          <form action={setAutoCharge} className="mt-3 flex items-center gap-3 text-sm">
            <label className="flex items-center gap-2"><input type="checkbox" name="autoCharge" defaultChecked={b.autoCharge} /> Charge my saved card automatically on due dates</label>
            <button className="btn-ghost px-3 py-1 text-xs">Save</button>
          </form>
        </div>
        <div className="card p-5">
          <h2 className="text-lg font-bold">Invoices go to</h2>
          <ActionForm action={setBillingEmail} className="mt-2 flex flex-wrap items-end gap-2">
            <div className="flex-1"><label className="label" htmlFor="bem">Billing email</label><input id="bem" name="email" type="email" className="input" defaultValue={b.billingEmail ?? ""} placeholder={email} /></div>
            <Submit className="btn-ghost">Save</Submit>
          </ActionForm>
        </div>
      </section>

      <section className="card overflow-x-auto p-5" aria-labelledby="inv-h">
        <h2 id="inv-h" className="text-lg font-bold">Invoices and receipts</h2>
        <table className="table mt-3" data-testid="invoice-list">
          <thead><tr><th>Number</th><th>For</th><th>Due</th><th>Status</th><th className="text-right">Total</th></tr></thead>
          <tbody>
            {invoices.map((i) => (
              <tr key={i.id}>
                <td><Link className="font-semibold text-brand" href={`/app/billing/invoices/${i.id}`}>{i.number}</Link></td>
                <td>{i.description}</td>
                <td>{day(i.dueAt)}</td>
                <td><Status s={i.status === "open" && i.dueAt < new Date() ? "overdue" : i.status} /></td>
                <td className="text-right"><Money v={i.total} /></td>
              </tr>
            ))}
            {!invoices.length ? <tr><td colSpan={5} className="text-ink-3">No invoices yet.</td></tr> : null}
          </tbody>
        </table>
      </section>
    </div>
  );
}
