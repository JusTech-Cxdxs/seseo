import "server-only";
import { notFound } from "next/navigation";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { currentUser } from "@/lib/auth";
import { listPrice } from "@/lib/pricing";

/**
 * The platform admin console (/admin): Seseo staff with users.is_platform_admin only. Everyone else,
 * signed in or not, gets a plain 404 so the console's existence isn't advertised. Read-only views plus
 * partner and payout decisions; no impersonation.
 */
export async function requireAdmin() {
  const u = await currentUser();
  if (!u?.isPlatformAdmin) notFound();
  return u;
}

/** For server actions: throws (never redirects) for anyone who is not a platform admin. */
export async function adminActor() {
  const u = await currentUser();
  if (!u?.isPlatformAdmin) throw new Error("Not found");
  return u;
}

export type AdminAccountRow = {
  id: string;
  name: string;
  plan: string;
  status: string;
  trial_ends_at: Date | null;
  current_period_end: Date | null;
  partner: string | null;
  markup_percent: number | null;
  businesses: number;
  last_activity: Date | null;
  created_at: Date;
  owner_email: string | null;
  outstanding: number;
};

export async function adminAccounts(limit = 500) {
  const r = await db.execute<AdminAccountRow>(sql`
    select a.id, a.name, coalesce(b.plan, a.plan) as plan, coalesce(b.status, case when a.plan = 'trial' then 'trialing' else 'comped' end) as status,
      coalesce(b.trial_ends_at, a.trial_ends_at) as trial_ends_at, b.current_period_end, p.name as partner, p.markup_percent, a.created_at,
      (select count(*)::int from businesses z where z.account_id = a.id) as businesses,
      greatest(
        (select max(u.last_login_at) from memberships m join users u on u.id = m.user_id where m.account_id = a.id),
        (select max(c.last_message_at) from conversations c join businesses z on z.id = c.business_id where z.account_id = a.id)
      ) as last_activity,
      (select u.email from memberships m join users u on u.id = m.user_id where m.account_id = a.id and m.role = 'owner' order by m.created_at limit 1) as owner_email,
      (select coalesce(sum(i.total), 0)::bigint from platform_invoices i where i.account_id = a.id and i.status = 'open') as outstanding
    from accounts a
    left join account_billing b on b.account_id = a.id
    left join partners p on p.id = a.partner_id
    order by a.created_at desc
    limit ${limit}`);
  return r.rows.map((x) => ({ ...x, outstanding: Number(x.outstanding), mrr: mrrOf(x) }));
}

/** Monthly recurring revenue of one account, before VAT, including any partner markup. */
export function mrrOf(x: { plan: string; status: string; markup_percent: number | null }) {
  if (!["active", "past_due"].includes(x.status) || !["starter", "growth"].includes(x.plan)) return 0;
  const list = listPrice(x.plan);
  return list + Math.round((list * (x.markup_percent ?? 0)) / 100);
}

export async function revenueSummary() {
  const accounts = await adminAccounts(5000);
  const [inv] = (
    await db.execute<{ licence_paid: string; subs_paid_30d: string; outstanding_instalments: string; overdue: string; vat_collected: string; commission_owed: string }>(sql`
      select
        coalesce(sum(subtotal) filter (where kind = 'licence' and status = 'paid'), 0)::text as licence_paid,
        coalesce(sum(subtotal) filter (where kind = 'subscription' and status = 'paid' and paid_at > now() - interval '30 days'), 0)::text as subs_paid_30d,
        coalesce(sum(total) filter (where kind = 'licence' and status = 'open'), 0)::text as outstanding_instalments,
        coalesce(sum(total) filter (where status = 'open' and due_at < now()), 0)::text as overdue,
        coalesce(sum(vat) filter (where status = 'paid'), 0)::text as vat_collected,
        (select coalesce(sum(amount), 0) from partner_commissions where status = 'earned' and (payout_id is null or payout_id in (select id from partner_payouts where status in ('requested','approved'))))::text as commission_owed
      from platform_invoices`)
  ).rows;
  const by = (s: string) => accounts.filter((a) => a.status === s).length;
  return {
    mrr: accounts.reduce((t, a) => t + a.mrr, 0),
    licencePaid: Number(inv.licence_paid),
    subsPaid30d: Number(inv.subs_paid_30d),
    outstandingInstalments: Number(inv.outstanding_instalments),
    overdue: Number(inv.overdue),
    vatCollected: Number(inv.vat_collected),
    commissionOwed: Number(inv.commission_owed),
    counts: { total: accounts.length, trialing: by("trialing"), pilot: by("pilot"), active: by("active"), pastDue: by("past_due"), readOnly: by("read_only") + by("cancelled"), comped: by("comped") },
    accounts,
  };
}
