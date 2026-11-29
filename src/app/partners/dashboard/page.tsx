import { desc, eq } from "drizzle-orm";
import Link from "next/link";
import { redirect } from "next/navigation";
import { db, schema } from "@/db";
import { ActionForm, Submit } from "@/components/forms";
import { Logo } from "@/components/Mascot";
import { Money, Stat, Status } from "@/components/ui";
import { savePartnerPage, updateLead } from "@/lib/actions/partners";
import { currentUser } from "@/lib/auth";
import { env } from "@/lib/env";

export const dynamic = "force-dynamic";
export const metadata = { title: "Partner dashboard" };

export default async function PartnerDashboard() {
  const u = await currentUser();
  if (!u) redirect("/login?next=/partners/dashboard");
  const [p] = await db.select().from(schema.partners).where(eq(schema.partners.userId, u.id));
  if (!p) redirect("/partners");
  const leads = await db.select().from(schema.partnerLeads).where(eq(schema.partnerLeads.partnerId, p.id)).orderBy(desc(schema.partnerLeads.createdAt)).limit(200);
  const signups = await db.select({ id: schema.accounts.id }).from(schema.accounts).where(eq(schema.accounts.partnerId, p.id));
  const page = p.page as { brand?: string; headline?: string; about?: string; color?: string; logo?: string; whatsapp?: string };
  const earned = leads.reduce((s, l) => s + (l.commission ?? 0), 0);
  const paid = leads.reduce((s, l) => s + (l.commissionPaidAt ? (l.commission ?? 0) : 0), 0);
  const url = `${env.appUrl}/p/${p.slug}`;
  return (
    <main className="mx-auto max-w-6xl px-4 py-8">
      <div className="mb-8 flex items-center justify-between"><Link href="/"><Logo /></Link><Link href="/app" className="btn-ghost">Business dashboard</Link></div>
      <h1 className="text-2xl font-extrabold">Partner dashboard · {page.brand ?? p.name}</h1>
      <p className="mt-1 text-sm text-ink-2">Your page: <a className="font-semibold text-brand" href={url}>{url}</a> · commission {p.commissionPercent}% · your markup {p.markupPercent}%</p>
      <div className="mt-6 grid gap-4 sm:grid-cols-4">
        <Stat label="Leads" value={leads.length} />
        <Stat label="Won" value={leads.filter((l) => l.status === "won").length} tone="ok" />
        <Stat label="Sign-ups via your link" value={signups.length} />
        <Stat label="Commission earned" value={<Money v={earned} />} hint={<>paid <Money v={paid} /></>} tone="brand" />
      </div>
      <div className="mt-8 grid gap-6 lg:grid-cols-[1fr_1.3fr]">
        <section className="card p-5">
          <h2 className="text-lg font-bold">Your white-label page</h2>
          <ActionForm action={savePartnerPage} className="mt-4 space-y-3">
            <div><label className="label" htmlFor="b">Brand</label><input className="input" id="b" name="brand" defaultValue={page.brand} /></div>
            <div><label className="label" htmlFor="h">Headline</label><input className="input" id="h" name="headline" defaultValue={page.headline} /></div>
            <div><label className="label" htmlFor="a">About you</label><textarea className="input" id="a" name="about" rows={3} defaultValue={page.about} /></div>
            <div className="grid gap-3 sm:grid-cols-3">
              <div><label className="label" htmlFor="c">Colour</label><input className="input h-10" id="c" type="color" name="color" defaultValue={page.color ?? "#1D4ED8"} /></div>
              <div><label className="label" htmlFor="m">Markup %</label><input className="input" id="m" type="number" min={0} max={200} name="markup" defaultValue={p.markupPercent} /></div>
              <div><label className="label" htmlFor="w">WhatsApp</label><input className="input" id="w" name="whatsapp" defaultValue={page.whatsapp} /></div>
            </div>
            <div><label className="label" htmlFor="l">Logo (https link)</label><input className="input" id="l" name="logo" defaultValue={page.logo} /></div>
            <Submit>Save page</Submit>
          </ActionForm>
        </section>
        <section className="card overflow-x-auto p-5">
          <h2 className="text-lg font-bold">Leads</h2>
          <table className="table mt-3">
            <thead><tr><th>Who</th><th>Status</th><th>Deal value</th><th>Commission</th><th /></tr></thead>
            <tbody>
              {leads.map((l) => (
                <tr key={l.id}>
                  <td><p className="font-semibold">{l.name}</p><p className="text-xs text-ink-3">{l.company} {l.phone ?? l.email}</p></td>
                  <td><Status s={l.status} /></td>
                  <td colSpan={3}>
                    <form action={updateLead} className="flex flex-wrap items-center gap-2">
                      <input type="hidden" name="id" value={l.id} />
                      <select name="status" defaultValue={l.status} className="input w-auto py-1">{["new", "contacted", "demo", "won", "lost"].map((s) => <option key={s}>{s}</option>)}</select>
                      <input name="dealValue" placeholder="₦" defaultValue={l.dealValue ? String(l.dealValue / 100) : ""} className="input w-28 py-1" />
                      <span className="text-sm">{l.commission ? <Money v={l.commission} /> : "—"}</span>
                      <button className="btn-ghost px-2 py-1 text-xs">Save</button>
                    </form>
                  </td>
                </tr>
              ))}
              {!leads.length ? <tr><td colSpan={5} className="text-ink-3">No leads yet. Share your page on WhatsApp status, Instagram and LinkedIn.</td></tr> : null}
            </tbody>
          </table>
        </section>
      </div>
    </main>
  );
}
