import { desc, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { Money, Status } from "@/components/ui";
import { setPartnerStatus, setPartnerTerms } from "@/lib/actions/admin";
import { billingConfig } from "@/lib/billing/config";

export const dynamic = "force-dynamic";

export default async function AdminPartners() {
  const partners = await db
    .select({
      p: schema.partners,
      signups: sql<number>`(select count(*)::int from accounts a where a.partner_id = ${schema.partners.id})`,
      earned: sql<number>`(select coalesce(sum(amount), 0)::bigint from partner_commissions c where c.partner_id = ${schema.partners.id} and c.status = 'earned')`,
      leads: sql<number>`(select count(*)::int from partner_leads l where l.partner_id = ${schema.partners.id})`,
    })
    .from(schema.partners)
    .orderBy(desc(schema.partners.createdAt))
    .limit(500);
  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-extrabold">Partners</h1>
      <p className="text-sm text-ink-2">Default commission cap per referred account: <Money v={billingConfig.commissionCap} /> (PLATFORM_COMMISSION_CAP). Leave a partner&apos;s cap empty to use it.</p>
      <section className="card overflow-x-auto p-5">
        <table className="table" data-testid="admin-partners">
          <thead><tr><th>Partner</th><th>Status</th><th>Leads</th><th>Sign-ups</th><th className="text-right">Earned</th><th>Markup</th><th>Commission terms</th><th /></tr></thead>
          <tbody>
            {partners.map(({ p, signups, earned, leads }) => (
              <tr key={p.id}>
                <td><p className="font-semibold">{p.name}</p><p className="text-xs text-ink-3">/p/{p.slug} · {p.email}</p></td>
                <td><Status s={p.status} /></td>
                <td>{leads}</td>
                <td>{signups}</td>
                <td className="text-right"><Money v={Number(earned)} /></td>
                <td>{p.markupPercent}%</td>
                <td>
                  <form action={setPartnerTerms} className="flex flex-wrap items-center gap-1">
                    <input type="hidden" name="partnerId" value={p.id} />
                    <input className="input w-16 py-1" type="number" min={0} max={50} name="commissionPercent" defaultValue={p.commissionPercent} aria-label="Commission %" />
                    <span className="text-xs">% cap ₦</span>
                    <input className="input w-28 py-1" name="commissionCap" defaultValue={p.commissionCap ? String(p.commissionCap / 100) : ""} placeholder="default" aria-label="Commission cap" />
                    <button className="btn-ghost px-2 py-1 text-xs">Save</button>
                  </form>
                </td>
                <td>
                  <form action={setPartnerStatus} className="flex gap-1">
                    <input type="hidden" name="partnerId" value={p.id} />
                    {p.status !== "active" ? <button className="btn-primary px-2 py-1 text-xs" name="status" value="active">Approve</button> : null}
                    {p.status !== "suspended" ? <button className="btn-danger px-2 py-1 text-xs" name="status" value="suspended">Suspend</button> : null}
                  </form>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}
