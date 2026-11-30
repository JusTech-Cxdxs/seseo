import { Money, Stat, Status } from "@/components/ui";
import { revenueSummary } from "@/lib/billing/admin";
import { planInfo } from "@/lib/pricing";

export const dynamic = "force-dynamic";

const day = (d: Date | string | null) => (d ? new Date(d).toLocaleDateString("en-NG", { day: "numeric", month: "short", year: "numeric" }) : "—");

export default async function AdminHome() {
  const r = await revenueSummary();
  return (
    <div className="space-y-6">
      <h1 className="text-2xl font-extrabold">Accounts & revenue</h1>
      <section className="grid gap-4 sm:grid-cols-3 lg:grid-cols-6" data-testid="admin-revenue">
        <Stat label="MRR" value={<Money v={r.mrr} />} hint="active Starter/Growth, before VAT" tone="brand" />
        <Stat label="Licence revenue" value={<Money v={r.licencePaid} />} hint="paid, before VAT" tone="ok" />
        <Stat label="Outstanding instalments" value={<Money v={r.outstandingInstalments} />} hint="licence invoices not yet paid" />
        <Stat label="Overdue" value={<Money v={r.overdue} />} tone={r.overdue ? "bad" : "default"} />
        <Stat label="Subscriptions, 30 days" value={<Money v={r.subsPaid30d} />} />
        <Stat label="Partner commission owed" value={<Money v={r.commissionOwed} />} />
      </section>
      <p className="text-sm text-ink-2">
        {r.counts.total} accounts · {r.counts.trialing} on trial · {r.counts.pilot} in pilot · {r.counts.active} paying · {r.counts.pastDue} overdue · {r.counts.readOnly} read-only · {r.counts.comped} comped · VAT collected <Money v={r.vatCollected} />
      </p>
      <section className="card overflow-x-auto p-5">
        <table className="table" data-testid="admin-accounts">
          <thead><tr><th>Account</th><th>Plan</th><th>Status</th><th className="text-right">MRR</th><th>Trial ends</th><th>Paid until</th><th>Businesses</th><th>Partner</th><th className="text-right">Unpaid</th><th>Last activity</th></tr></thead>
          <tbody>
            {r.accounts.map((a) => (
              <tr key={a.id}>
                <td><p className="font-semibold">{a.name}</p><p className="text-xs text-ink-3">{a.owner_email}</p></td>
                <td>{planInfo(a.plan)?.name ?? "Trial"}</td>
                <td><Status s={a.status} /></td>
                <td className="text-right"><Money v={a.mrr} /></td>
                <td>{a.status === "trialing" ? day(a.trial_ends_at) : "—"}</td>
                <td>{day(a.current_period_end)}</td>
                <td>{a.businesses}</td>
                <td>{a.partner ?? "—"}</td>
                <td className="text-right">{a.outstanding ? <Money v={a.outstanding} /> : "—"}</td>
                <td>{day(a.last_activity)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}
