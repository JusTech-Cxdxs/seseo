import { desc, eq } from "drizzle-orm";
import { db, schema } from "@/db";
import { Money, Status } from "@/components/ui";
import { decidePartnerPayout } from "@/lib/actions/admin";
import { payoutBank } from "@/lib/billing/partners";

export const dynamic = "force-dynamic";

export default async function AdminPayouts() {
  const rows = await db
    .select({ x: schema.partnerPayouts, partner: schema.partners.name, slug: schema.partners.slug })
    .from(schema.partnerPayouts)
    .innerJoin(schema.partners, eq(schema.partners.id, schema.partnerPayouts.partnerId))
    .orderBy(desc(schema.partnerPayouts.createdAt))
    .limit(300);
  const order = { requested: 0, approved: 1, paid: 2, rejected: 3 } as Record<string, number>;
  rows.sort((a, b) => (order[a.x.status] ?? 9) - (order[b.x.status] ?? 9));
  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-extrabold">Payouts</h1>
      <p className="text-sm text-ink-2">Approve a request, pay it by bank transfer, then mark it paid with the transfer reference. Rejecting puts the money back on the partner&apos;s balance.</p>
      <section className="card overflow-x-auto p-5">
        <table className="table" data-testid="admin-payouts">
          <thead><tr><th>Requested</th><th>Partner</th><th>Pay to</th><th className="text-right">Amount</th><th>Status</th><th /></tr></thead>
          <tbody>
            {rows.map(({ x, partner, slug }) => {
              const bank = x.status === "approved" ? payoutBank(x) : null;
              return (
                <tr key={x.id}>
                  <td>{x.createdAt.toLocaleDateString("en-NG")}</td>
                  <td><p className="font-semibold">{partner}</p><p className="text-xs text-ink-3">/p/{slug}</p></td>
                  <td className="text-sm">{bank ? <>{bank.bank} <strong className="tabular-nums">{bank.accountNumber}</strong> ({bank.accountName})</> : x.bankLabel}</td>
                  <td className="text-right"><Money v={x.amount} /></td>
                  <td><Status s={x.status} />{x.paidReference ? <p className="text-xs text-ink-3">{x.paidReference}</p> : null}</td>
                  <td>
                    {x.status === "requested" || x.status === "approved" ? (
                      <form action={decidePartnerPayout} className="flex flex-wrap items-center gap-1">
                        <input type="hidden" name="payoutId" value={x.id} />
                        {x.status === "requested" ? <button className="btn-primary px-2 py-1 text-xs" name="decision" value="approve">Approve</button> : null}
                        {x.status === "approved" ? (
                          <>
                            <input className="input w-36 py-1" name="reference" placeholder="Transfer reference" aria-label="Transfer reference" />
                            <button className="btn-primary px-2 py-1 text-xs" name="decision" value="paid">Mark paid</button>
                          </>
                        ) : null}
                        <button className="btn-danger px-2 py-1 text-xs" name="decision" value="reject">Reject</button>
                      </form>
                    ) : null}
                  </td>
                </tr>
              );
            })}
            {!rows.length ? <tr><td colSpan={6} className="text-ink-3">No payout requests.</td></tr> : null}
          </tbody>
        </table>
      </section>
    </div>
  );
}
