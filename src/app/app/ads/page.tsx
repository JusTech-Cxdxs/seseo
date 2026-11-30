import Link from "next/link";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { ActionForm, Submit } from "@/components/forms";
import { Empty, Money, PageHeader, Status } from "@/components/ui";
import { approveCampaign, createLookalike, pauseCampaignAction, refreshBuyersAudience, syncNow } from "@/lib/actions/ads";
import { createSegment, deleteSegment } from "@/lib/actions/workspace";
import { cfgOf, monthSpend, NIGERIAN_STATES, OBJECTIVES } from "@/lib/ads";
import { requireWorkspace } from "@/lib/auth";
import { buyersWhere, consentedWhere, MIN_LOOKALIKE_SOURCE } from "@/lib/meta-ads/audiences";
import { kpis, type Totals } from "@/lib/meta-ads/insights";
import { formatMoney } from "@/lib/money";
import { can } from "@/lib/permissions";
import { segmentWhere, type SegmentRule } from "@/lib/segments";
import { CampaignWizard } from "./wizard";

export const metadata = { title: "Ads" };
export const dynamic = "force-dynamic";

const STAGES = ["lead", "prospect", "customer", "vip", "lost"];

function describeRule(r: SegmentRule, currency: string) {
  const parts: string[] = [];
  if (r.stage?.length) parts.push(r.stage.join(" or "));
  if (r.tags?.length) parts.push(`tagged ${r.tags.join(", ")}`);
  if (r.minValue) parts.push(`spent at least ${formatMoney(r.minValue, currency)}`);
  if (r.lastSeenDays) parts.push(`seen in the last ${r.lastSeenDays} days`);
  if (r.consentOnly) parts.push("agreed to marketing");
  return parts.join(" · ") || "everyone";
}

async function count(where: ReturnType<typeof segmentWhere>) {
  const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.contacts).where(where);
  return r?.n ?? 0;
}

export default async function AdsPage() {
  const ws = await requireWorkspace("ads.edit");
  const biz = ws.business;
  const cur = biz.currency;
  const [campaigns, segments, products, audiences] = await Promise.all([
    db.select().from(schema.adCampaigns).where(eq(schema.adCampaigns.businessId, biz.id)).orderBy(desc(schema.adCampaigns.createdAt)).limit(100),
    db.select().from(schema.segments).where(eq(schema.segments.businessId, biz.id)).orderBy(asc(schema.segments.name)),
    db.select({ id: schema.products.id, name: schema.products.name, price: schema.products.price, images: schema.products.images }).from(schema.products).where(and(eq(schema.products.businessId, biz.id), eq(schema.products.active, true))).orderBy(asc(schema.products.name)).limit(500),
    db.select().from(schema.adAudiences).where(eq(schema.adAudiences.businessId, biz.id)).orderBy(asc(schema.adAudiences.kind)),
  ]);
  const counts = await Promise.all(segments.map(async (s) => ({ all: await count(segmentWhere(biz.id, s.rule as SegmentRule)), consented: await count(and(segmentWhere(biz.id, s.rule as SegmentRule), consentedWhere(biz.id))) })));
  const buyers = await count(buyersWhere(biz.id));
  const month = await monthSpend(biz);
  const canApprove = can(ws.role, "ads.approve");
  const prodName = new Map(products.map((p) => [p.id, p.name]));
  const totals = campaigns.reduce(
    (t, c) => {
      const s = c.stats as Partial<Totals>;
      return { spend: t.spend + Number(s.spend ?? 0), revenue: t.revenue + Number(s.revenue ?? 0), orders: t.orders + Number(s.orders ?? 0), conversations: t.conversations + Number(s.conversations ?? 0) };
    },
    { spend: 0, revenue: 0, orders: 0, conversations: 0 },
  );
  const all = kpis({ ...totals, impressions: 0, clicks: 0 });
  const buyersAud = audiences.find((a) => a.kind === "buyers");

  return (
    <div className="mx-auto max-w-6xl">
      <PageHeader
        title="Ads"
        subtitle="Meta ads that start real conversations, aimed with what you know about who pays you, and the sales they bring."
        actions={
          <ActionForm action={syncNow} className="flex items-center gap-2">
            <Submit className="btn-ghost" pending="Updating…">Update results</Submit>
          </ActionForm>
        }
      />

      <div className="mb-6 rounded-2xl border border-line bg-brand-soft p-4 text-sm text-ink" role="note" data-testid="ads-promise">
        <p className="font-semibold">Two promises</p>
        <ul className="mt-1 list-disc space-y-0.5 pl-5 text-ink-2">
          <li>No money is spent until a person presses <strong>Approve &amp; launch</strong>. The agent only drafts; everything waits on Meta paused.</li>
          <li>Only customers who agreed to hear about offers are ever used in an audience, and only as scrambled (hashed) phone numbers and emails.</li>
        </ul>
      </div>

      <dl className="mb-6 grid grid-cols-2 gap-3 sm:grid-cols-5" data-testid="ads-totals">
        <div className="card p-3"><dt className="text-xs text-ink-3">Spent this month</dt><dd className="font-display text-xl font-extrabold"><Money v={month.spent} currency={cur} compact /></dd>{month.cap ? <p className="text-xs text-ink-3">cap <Money v={month.cap} currency={cur} compact /></p> : null}</div>
        <div className="card p-3"><dt className="text-xs text-ink-3">Chats from ads</dt><dd className="font-display text-xl font-extrabold">{totals.conversations}</dd>{all.costPerChat ? <p className="text-xs text-ink-3"><Money v={all.costPerChat} currency={cur} /> each</p> : null}</div>
        <div className="card p-3"><dt className="text-xs text-ink-3">Sales from ads</dt><dd className="font-display text-xl font-extrabold">{totals.orders}</dd>{all.costPerSale ? <p className="text-xs text-ink-3"><Money v={all.costPerSale} currency={cur} /> each</p> : null}</div>
        <div className="card p-3"><dt className="text-xs text-ink-3">Paid from ads</dt><dd className="font-display text-xl font-extrabold"><Money v={totals.revenue} currency={cur} compact /></dd></div>
        <div className="card p-3"><dt className="text-xs text-ink-3">Return on spend</dt><dd className="font-display text-xl font-extrabold">{all.roas !== null ? `${all.roas.toFixed(1)}×` : "—"}</dd></div>
      </dl>

      <div className="grid gap-6 lg:grid-cols-[1fr_380px]">
        <section aria-labelledby="camp-h" className="min-w-0">
          <h2 id="camp-h" className="mb-3 text-lg font-bold">Campaigns</h2>
          {campaigns.length ? (
            <ul className="space-y-3" data-testid="campaign-list">
              {campaigns.map((c) => {
                const s = c.stats as Partial<Totals>;
                const k = kpis({ spend: Number(s.spend ?? 0), impressions: Number(s.impressions ?? 0), clicks: Number(s.clicks ?? 0), conversations: Number(s.conversations ?? 0), orders: Number(s.orders ?? 0), revenue: Number(s.revenue ?? 0) });
                const cfg = cfgOf(c);
                return (
                  <li key={c.id} className="card p-4">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="min-w-0 flex-1 font-bold">
                        <Link href={`/app/ads/${c.id}`} className="hover:underline">{c.name}</Link>
                      </h3>
                      <Status s={c.status} />
                      {cfg.pendingBudget ? <span className="chip bg-warn-soft text-warn">budget waiting</span> : null}
                    </div>
                    <p className="mt-0.5 text-xs text-ink-3">
                      {OBJECTIVES[c.objective]?.label ?? c.objective} · {cfg.destination} · <Money v={c.dailyBudget} currency={c.currency} /> a day
                      {c.productId ? ` · ${prodName.get(c.productId) ?? "product"}` : ""}
                    </p>
                    {c.lastError ? <p className="mt-2 rounded-lg bg-bad-soft px-2 py-1 text-xs text-bad">{c.lastError}</p> : null}
                    <dl className="mt-3 grid grid-cols-3 gap-2 text-sm sm:grid-cols-6">
                      <div><dt className="text-xs text-ink-3">Spent</dt><dd className="font-semibold"><Money v={Number(s.spend ?? 0)} currency={c.currency} compact /></dd></div>
                      <div><dt className="text-xs text-ink-3">Chats</dt><dd className="font-semibold">{s.conversations ?? 0}</dd></div>
                      <div><dt className="text-xs text-ink-3">Per chat</dt><dd className="font-semibold">{k.costPerChat !== null ? <Money v={k.costPerChat} currency={c.currency} compact /> : "—"}</dd></div>
                      <div><dt className="text-xs text-ink-3">Sales</dt><dd className="font-semibold">{s.orders ?? 0}</dd></div>
                      <div><dt className="text-xs text-ink-3">Paid</dt><dd className="font-semibold"><Money v={Number(s.revenue ?? 0)} currency={c.currency} compact /></dd></div>
                      <div><dt className="text-xs text-ink-3">Return</dt><dd className="font-semibold">{k.roas !== null ? `${k.roas.toFixed(1)}×` : "—"}</dd></div>
                    </dl>
                    <div className="mt-3 flex flex-wrap items-start gap-2">
                      <Link href={`/app/ads/${c.id}`} className="btn-ghost">Details</Link>
                      {["awaiting_approval", "error", "paused", "draft"].includes(c.status) ? (
                        canApprove ? (
                          <ActionForm action={approveCampaign} className="space-y-2">
                            <input type="hidden" name="id" value={c.id} />
                            <Submit className="btn-primary" pending="Launching…">{c.status === "paused" ? "Approve & resume" : "Approve & launch"}</Submit>
                          </ActionForm>
                        ) : (
                          <p className="text-xs text-ink-3">Waiting for an owner or admin to approve the spend.</p>
                        )
                      ) : null}
                      {c.status === "active" ? (
                        <ActionForm action={pauseCampaignAction} className="space-y-2">
                          <input type="hidden" name="id" value={c.id} />
                          <Submit className="btn-ghost" pending="Pausing…">Pause</Submit>
                        </ActionForm>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            <Empty title="No campaigns yet">Use the steps on the right: pick a goal, a product and who should see it; the agent writes the ad and you approve it.</Empty>
          )}
        </section>

        <aside className="space-y-6">
          <section className="card p-5" aria-labelledby="newc-h">
            <h2 id="newc-h" className="mb-3 text-lg font-bold">New campaign</h2>
            <CampaignWizard
              products={products.map((p) => ({ id: p.id, name: p.name, price: formatMoney(p.price, cur), image: p.images[0] ?? null }))}
              segments={segments.map((s, i) => ({ id: s.id, name: s.name, consented: counts[i].consented }))}
              states={NIGERIAN_STATES}
              buyers={buyers}
              lookalikeMin={MIN_LOOKALIKE_SOURCE}
              housing={biz.industry === "real_estate"}
              cap={month.cap}
              committed={month.projected}
              daysLeft={month.daysLeft}
            />
          </section>

          <section className="card p-5" aria-labelledby="aud-h">
            <h2 id="aud-h" className="text-lg font-bold">Audiences on Meta</h2>
            <p className="mt-1 text-xs text-ink-3">The buyers audience refreshes every week. Only people who agreed to marketing are included.</p>
            <ul className="mt-3 space-y-2 text-sm" data-testid="audience-list">
              {audiences.map((a) => (
                <li key={a.id} className="rounded-xl border border-line p-3">
                  <span className="block font-semibold">{a.name}</span>
                  <span className="block text-xs text-ink-3">
                    {a.kind === "lookalike" ? `from ${a.uploaded} buyer${a.uploaded === 1 ? "" : "s"}` : `${a.uploaded} ${a.uploaded === 1 ? "person" : "people"} sent`} · {a.syncedAt ? `updated ${a.syncedAt.toLocaleDateString("en-NG", { day: "numeric", month: "short" })}` : "not sent yet"} · <Status s={a.status} />
                  </span>
                  {a.lastError ? <span className="mt-1 block text-xs text-bad">{a.lastError}</span> : null}
                </li>
              ))}
            </ul>
            <ActionForm action={refreshBuyersAudience} className="mt-3 space-y-2">
              <Submit className="btn-ghost w-full" pending="Sending…">{buyersAud ? "Refresh buyers audience now" : `Create buyers audience (${buyers} people)`}</Submit>
            </ActionForm>
            <ActionForm action={createLookalike} className="mt-3 flex flex-wrap items-end gap-2">
              <div className="flex-1">
                <label className="label" htmlFor="lal-pct">Lookalike of buyers</label>
                <select id="lal-pct" name="percent" className="input" defaultValue="1">
                  {[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n}% of Nigeria</option>)}
                </select>
              </div>
              <Submit className="btn-ghost" pending="Creating…">Create</Submit>
            </ActionForm>
            {buyers < MIN_LOOKALIKE_SOURCE ? <p className="mt-1 text-xs text-ink-3">Needs at least {MIN_LOOKALIKE_SOURCE} buyers who agreed to marketing (you have {buyers}).</p> : null}
          </section>

          <section className="card p-5" aria-labelledby="seg-h">
            <h2 id="seg-h" className="text-lg font-bold">Customer groups</h2>
            <p className="mt-1 text-xs text-ink-3">Used for audiences and broadcasts. Counts update as customers come and go.</p>
            <ul className="mt-3 space-y-2" data-testid="segment-list">
              {segments.map((s, i) => (
                <li key={s.id} className="flex items-start gap-2 rounded-xl border border-line p-3 text-sm">
                  <span className="min-w-0 flex-1">
                    <span className="block font-semibold">{s.name}</span>
                    <span className="block text-xs text-ink-3">{describeRule(s.rule as SegmentRule, cur)}</span>
                    <span className="block text-xs" data-testid="segment-count">
                      {counts[i].all} match · <strong>{counts[i].consented}</strong> can be used in ads
                    </span>
                  </span>
                  <form action={deleteSegment}>
                    <input type="hidden" name="id" value={s.id} />
                    <button className="btn-ghost px-2 py-1 text-xs" aria-label={`Delete ${s.name}`}>✕</button>
                  </form>
                </li>
              ))}
            </ul>
            <ActionForm action={createSegment} className="mt-4 space-y-3" resetOnOk>
              <div>
                <label className="label" htmlFor="s-name">Name</label>
                <input id="s-name" name="name" className="input" placeholder="Paid customers this year" />
              </div>
              <fieldset>
                <legend className="label">Stage</legend>
                <div className="flex flex-wrap gap-3 text-sm">
                  {STAGES.map((s) => (
                    <label key={s} className="flex items-center gap-1.5">
                      <input type="checkbox" name="stage" value={s} /> {s}
                    </label>
                  ))}
                </div>
              </fieldset>
              <div>
                <label className="label" htmlFor="s-tags">Tags (any of, comma separated)</label>
                <input id="s-tags" name="tags" className="input" placeholder="fleet, lagos" />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="label" htmlFor="s-min">Spent at least (₦)</label>
                  <input id="s-min" name="minValue" inputMode="decimal" className="input" />
                </div>
                <div>
                  <label className="label" htmlFor="s-days">Seen in last (days)</label>
                  <input id="s-days" name="lastSeenDays" type="number" min={0} className="input" />
                </div>
              </div>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" name="consentOnly" defaultChecked /> Only people who agreed to marketing
              </label>
              <Submit className="btn-ghost w-full">Save group</Submit>
            </ActionForm>
          </section>
        </aside>
      </div>
    </div>
  );
}
