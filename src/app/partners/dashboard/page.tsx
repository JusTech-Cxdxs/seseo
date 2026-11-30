import { desc, eq } from "drizzle-orm";
import Link from "next/link";
import { redirect } from "next/navigation";
import { db, schema } from "@/db";
import { ActionForm, Submit } from "@/components/forms";
import { Logo } from "@/components/Mascot";
import { Money, Stat, Status } from "@/components/ui";
import { removePartnerImage, requestPartnerPayout, savePartnerPage, updateLead, uploadPartnerImage, type PartnerPage } from "@/lib/actions/partners";
import { currentUser } from "@/lib/auth";
import { billingConfig } from "@/lib/billing/config";
import { ASSET_LIMITS, assetVersions, earningsByMonth, partnerBalance } from "@/lib/billing/partners";
import { env } from "@/lib/env";

export const dynamic = "force-dynamic";
export const metadata = { title: "Partner dashboard" };

const monthName = (m: string) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString("en-NG", { month: "long", year: "numeric", timeZone: "UTC" });

export default async function PartnerDashboard() {
  const u = await currentUser();
  if (!u) redirect("/login?next=/partners/dashboard");
  const [p] = await db.select().from(schema.partners).where(eq(schema.partners.userId, u.id));
  if (!p) redirect("/partners");
  const leads = await db.select().from(schema.partnerLeads).where(eq(schema.partnerLeads.partnerId, p.id)).orderBy(desc(schema.partnerLeads.createdAt)).limit(200);
  const signups = await db.select({ id: schema.accounts.id }).from(schema.accounts).where(eq(schema.accounts.partnerId, p.id));
  const page = p.page as PartnerPage;
  const balance = await partnerBalance(p.id);
  const months = await earningsByMonth(p.id);
  const payouts = await db.select().from(schema.partnerPayouts).where(eq(schema.partnerPayouts.partnerId, p.id)).orderBy(desc(schema.partnerPayouts.createdAt)).limit(20);
  const commissions = await db
    .select({ c: schema.partnerCommissions, account: schema.accounts.name, invoice: schema.platformInvoices.description })
    .from(schema.partnerCommissions)
    .innerJoin(schema.accounts, eq(schema.accounts.id, schema.partnerCommissions.accountId))
    .innerJoin(schema.platformInvoices, eq(schema.platformInvoices.id, schema.partnerCommissions.invoiceId))
    .where(eq(schema.partnerCommissions.partnerId, p.id))
    .orderBy(desc(schema.partnerCommissions.createdAt))
    .limit(50);
  const assets = await assetVersions(p.id);
  const saved = p.payout as { bank?: string; accountName?: string; last4?: string };
  const cap = p.commissionCap ?? billingConfig.commissionCap;
  const url = `${env.appUrl}/p/${p.slug}`;
  const t = [0, 1, 2].map((i) => page.testimonials?.[i] ?? { quote: "", name: "", company: "" });
  const pending = payouts.some((x) => x.status === "requested" || x.status === "approved");
  return (
    <main className="mx-auto max-w-6xl px-4 py-8">
      <div className="mb-8 flex items-center justify-between"><Link href="/"><Logo /></Link><Link href="/app" className="btn-ghost">Business dashboard</Link></div>
      <h1 className="text-2xl font-extrabold">Partner dashboard · {page.brand ?? p.name}</h1>
      <p className="mt-1 text-sm text-ink-2">
        Your page: <a className="font-semibold text-brand" href={url}>{url}</a> · sign-up link <code className="text-xs">{env.appUrl}/signup?partner={p.slug}</code>
      </p>
      <p className="mt-1 text-sm text-ink-2">
        You earn <strong>{p.commissionPercent}%</strong> of every payment a business you refer makes (up to <Money v={cap} /> per business), plus your own <strong>{p.markupPercent}%</strong> markup, which is yours in full. {p.status !== "active" ? <Status s={p.status} /> : null}
      </p>

      <div className="mt-6 grid gap-4 sm:grid-cols-4">
        <Stat label="Leads" value={leads.length} hint={`${leads.filter((l) => l.status === "won").length} won`} />
        <Stat label="Sign-ups via your link" value={signups.length} />
        <Stat label="Earned so far" value={<Money v={balance.earned} />} hint={<>paid out <Money v={balance.paid} /></>} tone="brand" />
        <Stat label="Available to withdraw" value={<Money v={balance.available} />} hint={balance.inPayout ? <>in payout <Money v={balance.inPayout} /></> : undefined} tone="ok" />
      </div>

      <div className="mt-8 grid gap-6 lg:grid-cols-2">
        <section className="card p-5" aria-labelledby="earn-h">
          <h2 id="earn-h" className="text-lg font-bold">Earnings by month</h2>
          <table className="table mt-3" data-testid="earnings-by-month">
            <thead><tr><th>Month</th><th className="text-right">Commission</th><th className="text-right">Your markup</th><th className="text-right">Total</th></tr></thead>
            <tbody>
              {months.map((m) => (
                <tr key={m.month}><td>{monthName(m.month)}</td><td className="text-right"><Money v={Number(m.commission)} /></td><td className="text-right"><Money v={Number(m.markup)} /></td><td className="text-right font-semibold"><Money v={Number(m.amount)} /></td></tr>
              ))}
              {!months.length ? <tr><td colSpan={4} className="text-ink-3">Nothing yet: you earn when a business you referred pays Seseo.</td></tr> : null}
            </tbody>
          </table>
          {commissions.length ? (
            <details className="mt-3 text-sm">
              <summary className="cursor-pointer font-semibold">Each payment</summary>
              <ul className="mt-2 space-y-1">
                {commissions.map(({ c, account, invoice }) => (
                  <li key={c.id} className="flex justify-between gap-2"><span>{account} · {invoice}{c.capped ? " (cap reached)" : ""}</span><Money v={c.amount} /></li>
                ))}
              </ul>
            </details>
          ) : null}
        </section>

        <section className="card p-5" aria-labelledby="pay-h">
          <h2 id="pay-h" className="text-lg font-bold">Get paid</h2>
          {pending ? (
            <p className="mt-2 text-sm text-ink-2">Your payout request is being processed.</p>
          ) : (
            <ActionForm action={requestPartnerPayout} className="mt-3 space-y-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <div><label className="label" htmlFor="bk">Bank</label><input className="input" id="bk" name="bank" defaultValue={saved.bank} required /></div>
                <div><label className="label" htmlFor="an">Account number</label><input className="input" id="an" name="accountNumber" inputMode="numeric" pattern="\d{10}" placeholder={saved.last4 ? `••••••${saved.last4}` : "10 digits"} required /></div>
              </div>
              <div><label className="label" htmlFor="am">Account name</label><input className="input" id="am" name="accountName" defaultValue={saved.accountName} required /></div>
              <p className="text-xs text-ink-3">We pay the whole available balance (at least <Money v={billingConfig.minPayout} />). Your account number is stored encrypted.</p>
              <Submit>Request payout of the balance</Submit>
            </ActionForm>
          )}
          <table className="table mt-4">
            <thead><tr><th>Requested</th><th>To</th><th>Status</th><th className="text-right">Amount</th></tr></thead>
            <tbody>
              {payouts.map((x) => (
                <tr key={x.id}><td>{x.createdAt.toLocaleDateString("en-NG")}</td><td className="text-xs">{x.bankLabel}</td><td><Status s={x.status} />{x.paidReference ? <span className="ml-1 text-xs text-ink-3">{x.paidReference}</span> : null}</td><td className="text-right"><Money v={x.amount} /></td></tr>
              ))}
              {!payouts.length ? <tr><td colSpan={4} className="text-ink-3">No payouts yet.</td></tr> : null}
            </tbody>
          </table>
        </section>
      </div>

      <div className="mt-8 grid gap-6 lg:grid-cols-[1fr_1.3fr]">
        <section className="card space-y-5 p-5" aria-labelledby="page-h">
          <h2 id="page-h" className="text-lg font-bold">Your white-label page</h2>
          <div className="grid gap-4 sm:grid-cols-2">
            {(["logo", "hero"] as const).map((kind) => (
              <div key={kind}>
                <p className="label">{kind === "logo" ? "Logo" : "Hero image"}</p>
                {assets[kind] ? (
                  // eslint-disable-next-line @next/next/no-img-element -- the partner's own upload, served by Seseo
                  <img src={`/p/${p.slug}/${kind}?v=${assets[kind]}`} alt="" className={`mb-2 rounded-lg border border-line object-contain ${kind === "logo" ? "h-16 w-16" : "h-20 w-full"}`} data-testid={`asset-${kind}`} />
                ) : null}
                <ActionForm action={uploadPartnerImage} className="space-y-2">
                  <input type="hidden" name="kind" value={kind} />
                  <input className="block w-full text-sm" type="file" name="file" accept="image/png,image/jpeg,image/webp,image/svg+xml" aria-label={`Upload ${kind}`} required />
                  <p className="text-xs text-ink-3">PNG, JPEG, WebP or plain SVG, up to {Math.round(ASSET_LIMITS[kind] / 1024)} KB.</p>
                  <Submit className="btn-ghost px-3 py-1.5 text-sm">Upload</Submit>
                </ActionForm>
                {assets[kind] ? (
                  <form action={removePartnerImage}><input type="hidden" name="kind" value={kind} /><button className="mt-1 text-xs text-bad underline">Remove</button></form>
                ) : null}
              </div>
            ))}
          </div>
          <ActionForm action={savePartnerPage} className="space-y-3">
            <div><label className="label" htmlFor="b">Brand</label><input className="input" id="b" name="brand" defaultValue={page.brand} /></div>
            <div><label className="label" htmlFor="h">Headline</label><input className="input" id="h" name="headline" defaultValue={page.headline} /></div>
            <div><label className="label" htmlFor="a">About you</label><textarea className="input" id="a" name="about" rows={3} defaultValue={page.about} /></div>
            <div className="grid gap-3 sm:grid-cols-4">
              <div><label className="label" htmlFor="c">Colour</label><input className="input h-10" id="c" type="color" name="color" defaultValue={page.color ?? "#1D4ED8"} /></div>
              <div><label className="label" htmlFor="ac">Accent</label><input className="input h-10" id="ac" type="color" name="accent" defaultValue={page.accent ?? "#F59E0B"} /></div>
              <div><label className="label" htmlFor="m">Markup %</label><input className="input" id="m" type="number" min={0} max={200} name="markup" defaultValue={p.markupPercent} /></div>
              <div><label className="label" htmlFor="w">WhatsApp</label><input className="input" id="w" name="whatsapp" defaultValue={page.whatsapp} placeholder="2348030000000" /></div>
            </div>
            <div><label className="label" htmlFor="cta">Button text</label><input className="input" id="cta" name="cta" defaultValue={page.cta} placeholder="Start your free trial" /></div>
            <div><label className="label" htmlFor="l">Logo link (optional, if you don&apos;t upload one)</label><input className="input" id="l" name="logo" defaultValue={page.logo} placeholder="https://" /></div>
            <fieldset className="space-y-3">
              <legend className="label">Testimonials</legend>
              {t.map((x, i) => (
                <div key={i} className="grid gap-2 rounded-xl bg-panel-2 p-3 sm:grid-cols-2">
                  <textarea className="input sm:col-span-2" name={`t${i}_quote`} rows={2} defaultValue={x.quote} placeholder="What a client said" aria-label={`Testimonial ${i + 1} quote`} />
                  <input className="input" name={`t${i}_name`} defaultValue={x.name} placeholder="Name" aria-label={`Testimonial ${i + 1} name`} />
                  <input className="input" name={`t${i}_company`} defaultValue={x.company} placeholder="Business" aria-label={`Testimonial ${i + 1} business`} />
                </div>
              ))}
            </fieldset>
            <Submit>Save page</Submit>
          </ActionForm>
        </section>
        <section className="card overflow-x-auto p-5">
          <h2 className="text-lg font-bold">Leads</h2>
          <table className="table mt-3">
            <thead><tr><th>Who</th><th>Status</th><th>Deal value (your notes)</th></tr></thead>
            <tbody>
              {leads.map((l) => (
                <tr key={l.id}>
                  <td><p className="font-semibold">{l.name}</p><p className="text-xs text-ink-3">{l.company} {l.phone ?? l.email}</p></td>
                  <td><Status s={l.status} /></td>
                  <td>
                    <form action={updateLead} className="flex flex-wrap items-center gap-2">
                      <input type="hidden" name="id" value={l.id} />
                      <select name="status" defaultValue={l.status} className="input w-auto py-1">{["new", "contacted", "demo", "won", "lost"].map((s) => <option key={s}>{s}</option>)}</select>
                      <input name="dealValue" placeholder="₦" defaultValue={l.dealValue ? String(l.dealValue / 100) : ""} className="input w-28 py-1" />
                      <button className="btn-ghost px-2 py-1 text-xs">Save</button>
                    </form>
                  </td>
                </tr>
              ))}
              {!leads.length ? <tr><td colSpan={3} className="text-ink-3">No leads yet. Share your page on WhatsApp status, Instagram and LinkedIn.</td></tr> : null}
            </tbody>
          </table>
        </section>
      </div>
    </main>
  );
}
