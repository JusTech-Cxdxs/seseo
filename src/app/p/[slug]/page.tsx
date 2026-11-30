import { eq } from "drizzle-orm";
import { notFound } from "next/navigation";
import { db, schema } from "@/db";
import { ActionForm, Submit } from "@/components/forms";
import { formatMoney } from "@/lib/money";
import { PLANS } from "@/lib/pricing";
import { partnerLead, type PartnerPage as PageShape } from "@/lib/actions/partners";
import { assetVersions } from "@/lib/billing/partners";

export const dynamic = "force-dynamic";

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }) {
  const [p] = await db.select().from(schema.partners).where(eq(schema.partners.slug, (await params).slug));
  const page = (p?.page ?? {}) as { brand?: string; headline?: string };
  return { title: page.brand ?? "AI sales team", description: page.headline };
}

/** A partner's white-label page: their brand, their price (list + markup), their leads. */
export default async function PartnerPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const [p] = await db.select().from(schema.partners).where(eq(schema.partners.slug, slug));
  if (!p || p.status !== "active") notFound();
  const page = p.page as PageShape;
  const color = page.color ?? "#1D4ED8";
  const accent = page.accent ?? color;
  const assets = await assetVersions(p.id);
  const logo = assets.logo ? `/p/${p.slug}/logo?v=${assets.logo}` : page.logo;
  const price = (v: number) => formatMoney(Math.round(v * (1 + p.markupPercent / 100)));
  const wa = page.whatsapp?.replace(/\D/g, "");
  return (
    <main style={{ ["--brand" as string]: color, ["--brand-2" as string]: color }}>
      <header className="mx-auto flex max-w-5xl items-center justify-between px-4 py-5">
        <span className="flex items-center gap-3 font-display text-xl font-extrabold">
          {logo ? (
            // eslint-disable-next-line @next/next/no-img-element -- the partner's uploaded logo (or their own https link)
            <img src={logo} alt="" className="h-9 w-9 rounded-lg object-contain" data-testid="partner-logo" />
          ) : (
            <span className="grid h-9 w-9 place-items-center rounded-lg text-white" style={{ background: color }}>{(page.brand ?? "S").slice(0, 1)}</span>
          )}
          {page.brand}
        </span>
        {wa ? <a className="btn-primary" href={`https://wa.me/${wa}`}>Chat on WhatsApp</a> : null}
      </header>
      <section className="mx-auto max-w-5xl px-4 py-12">
        <h1 className="max-w-3xl text-4xl font-extrabold sm:text-5xl" data-testid="partner-headline">{page.headline}</h1>
        <p className="mt-4 max-w-2xl text-lg text-ink-2">{page.about || "An AI sales agent that answers every chat on WhatsApp, Instagram, Facebook, TikTok and your website, sells, collects payment, books visits, remembers every customer and sends you a money brief every morning."}</p>
        <div className="mt-6 flex flex-wrap gap-3">
          <a className="btn rounded-xl px-5 py-2.5 font-semibold text-white" style={{ background: accent }} href={`/signup?partner=${encodeURIComponent(p.slug)}`} data-testid="partner-signup">{page.cta || "Start your free 30-day trial"}</a>
          {wa ? <a className="btn-ghost" href={`https://wa.me/${wa}`}>Ask a question on WhatsApp</a> : null}
        </div>
        {assets.hero ? (
          // eslint-disable-next-line @next/next/no-img-element -- the partner's uploaded hero image
          <img src={`/p/${p.slug}/hero?v=${assets.hero}`} alt="" className="mt-10 max-h-96 w-full rounded-2xl object-cover" data-testid="partner-hero" />
        ) : null}
        <div className="mt-10 grid gap-4 md:grid-cols-3">
          {PLANS.map((pl) => (
            <div key={pl.key} className="card p-5">
              <h2 className="font-bold">{pl.name}</h2>
              <p className="mt-2 font-display text-2xl font-extrabold" data-testid={`price-${pl.key}`}>{"monthly" in pl ? `${price(pl.monthly)}/month` : `from ${price(pl.oneOff)}`}</p>
              <ul className="mt-3 space-y-1 text-sm text-ink-2">{pl.features.slice(0, 4).map((f) => <li key={f}>✓ {f}</li>)}</ul>
            </div>
          ))}
        </div>
        {page.testimonials?.length ? (
          <div className="mt-12 grid gap-4 md:grid-cols-3" data-testid="partner-testimonials">
            {page.testimonials.map((t, i) => (
              <figure key={i} className="card p-5" style={{ borderTop: `4px solid ${accent}` }}>
                <blockquote className="text-ink-2">“{t.quote}”</blockquote>
                <figcaption className="mt-3 text-sm font-semibold">{t.name}{t.company ? <span className="font-normal text-ink-3"> · {t.company}</span> : null}</figcaption>
              </figure>
            ))}
          </div>
        ) : null}
      </section>
      <section className="mx-auto max-w-xl px-4 pb-20">
        <div className="card p-6">
          <h2 className="text-xl font-bold">Get a demo</h2>
          <ActionForm action={partnerLead} className="mt-4 space-y-3">
            <input type="hidden" name="slug" value={slug} />
            <input type="text" name="website" tabIndex={-1} autoComplete="off" className="hidden" aria-hidden="true" />
            <div><label className="label" htmlFor="n">Your name</label><input className="input" id="n" name="name" required /></div>
            <div><label className="label" htmlFor="co">Business</label><input className="input" id="co" name="company" /></div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div><label className="label" htmlFor="e">Email</label><input className="input" id="e" type="email" name="email" /></div>
              <div><label className="label" htmlFor="ph">Phone</label><input className="input" id="ph" name="phone" /></div>
            </div>
            <div><label className="label" htmlFor="msg">What do you sell?</label><textarea className="input" id="msg" name="message" rows={3} /></div>
            <Submit className="btn-primary w-full">Request a demo</Submit>
          </ActionForm>
        </div>
        <p className="mt-6 text-center text-xs text-ink-3">Powered by Seseo</p>
      </section>
    </main>
  );
}
