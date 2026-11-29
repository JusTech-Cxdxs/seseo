import { and, asc, desc, eq, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { ActionForm, Submit } from "@/components/forms";
import { Empty, Money, PageHeader, Status } from "@/components/ui";
import { approveCampaign, createCampaign, createSegment, deleteSegment, pauseCampaign } from "@/lib/actions/workspace";
import { requireWorkspace } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { segmentWhere, type SegmentRule } from "@/lib/segments";

export const metadata = { title: "Ads" };
export const dynamic = "force-dynamic";

const OBJECTIVES: Record<string, string> = {
  messages: "Start chats on WhatsApp",
  retarget: "Win back past customers",
  traffic: "Visits to your website",
};

const STAGES = ["lead", "prospect", "customer", "vip", "lost"];

function describeRule(r: SegmentRule, currency: string) {
  const parts: string[] = [];
  if (r.stage?.length) parts.push(r.stage.join(" or "));
  if (r.tags?.length) parts.push(`tagged ${r.tags.join(", ")}`);
  if (r.minValue) parts.push(`spent at least ${new Intl.NumberFormat("en-NG", { style: "currency", currency, maximumFractionDigits: 0 }).format(r.minValue / 100)}`);
  if (r.lastSeenDays) parts.push(`seen in the last ${r.lastSeenDays} days`);
  if (r.consentOnly) parts.push("agreed to marketing");
  return parts.join(" · ") || "everyone";
}

async function count(businessId: string, rule: SegmentRule) {
  const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.contacts).where(segmentWhere(businessId, rule));
  return r?.n ?? 0;
}

export default async function AdsPage() {
  const ws = await requireWorkspace("ads.edit");
  const biz = ws.business;
  const cur = biz.currency;
  const [campaigns, segments, products] = await Promise.all([
    db.select().from(schema.adCampaigns).where(eq(schema.adCampaigns.businessId, biz.id)).orderBy(desc(schema.adCampaigns.createdAt)).limit(100),
    db.select().from(schema.segments).where(eq(schema.segments.businessId, biz.id)).orderBy(asc(schema.segments.name)),
    db.select({ id: schema.products.id, name: schema.products.name }).from(schema.products).where(and(eq(schema.products.businessId, biz.id), eq(schema.products.active, true))).orderBy(asc(schema.products.name)).limit(500),
  ]);
  const counts = await Promise.all(
    segments.map(async (s) => {
      const rule = s.rule as SegmentRule;
      return { all: await count(biz.id, rule), consented: await count(biz.id, { ...rule, consentOnly: true }) };
    }),
  );
  const canApprove = can(ws.role, "ads.approve");
  const segName = new Map(segments.map((s) => [s.id, s.name]));
  const prodName = new Map(products.map((p) => [p.id, p.name]));

  return (
    <div className="mx-auto max-w-6xl">
      <PageHeader title="Ads" subtitle="Ads that start real conversations, and show which ones brought paying customers." />

      <div className="mb-6 rounded-2xl border border-line bg-brand-soft p-4 text-sm text-ink" role="note" data-testid="ads-promise">
        <p className="font-semibold">Two promises</p>
        <ul className="mt-1 list-disc space-y-0.5 pl-5 text-ink-2">
          <li>No money is spent until a person presses <strong>Approve &amp; launch</strong>. The agent only drafts.</li>
          <li>Only customers who agreed to hear about offers are ever used in an audience. Everyone else is left out automatically.</li>
        </ul>
      </div>

      <div className="grid gap-6 lg:grid-cols-[1fr_360px]">
        <section aria-labelledby="camp-h" className="min-w-0">
          <h2 id="camp-h" className="mb-3 text-lg font-bold">Campaigns</h2>
          {campaigns.length ? (
            <ul className="space-y-3" data-testid="campaign-list">
              {campaigns.map((c) => {
                const s = c.stats as { spend?: number; conversations?: number; orders?: number; revenue?: number; impressions?: number; clicks?: number };
                const spend = Number(s.spend ?? 0);
                const revenue = Number(s.revenue ?? 0);
                const roas = spend > 0 ? (revenue / spend).toFixed(1) : null;
                const cr = c.creative as { headline?: string; primaryText?: string; cta?: string; media?: string | null };
                return (
                  <li key={c.id} className="card p-4">
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="min-w-0 flex-1 font-bold">{c.name}</h3>
                      <Status s={c.status} />
                    </div>
                    <p className="mt-0.5 text-xs text-ink-3">
                      {OBJECTIVES[c.objective] ?? c.objective} · <Money v={c.dailyBudget} currency={c.currency} /> a day
                      {c.productId ? ` · ${prodName.get(c.productId) ?? "product"}` : ""}
                      {c.segmentId ? ` · audience: ${segName.get(c.segmentId) ?? "group"}` : ""}
                    </p>
                    {cr.headline || cr.primaryText ? (
                      <div className="mt-3 rounded-xl bg-panel-2 p-3 text-sm">
                        <p className="font-semibold">{cr.headline}</p>
                        <p className="text-ink-2">{cr.primaryText}</p>
                        {cr.cta ? <p className="mt-1 text-xs text-ink-3">Button: {cr.cta.replace(/_/g, " ").toLowerCase()}</p> : null}
                      </div>
                    ) : null}
                    <dl className="mt-3 grid grid-cols-2 gap-2 text-sm sm:grid-cols-5">
                      <div><dt className="text-xs text-ink-3">Spent</dt><dd className="font-semibold"><Money v={spend} currency={c.currency} compact /></dd></div>
                      <div><dt className="text-xs text-ink-3">Chats</dt><dd className="font-semibold">{s.conversations ?? 0}</dd></div>
                      <div><dt className="text-xs text-ink-3">Orders</dt><dd className="font-semibold">{s.orders ?? 0}</dd></div>
                      <div><dt className="text-xs text-ink-3">Sales</dt><dd className="font-semibold"><Money v={revenue} currency={c.currency} compact /></dd></div>
                      <div><dt className="text-xs text-ink-3">Return</dt><dd className="font-semibold">{roas ? `${roas}×` : "—"}</dd></div>
                    </dl>
                    <div className="mt-3 flex flex-wrap items-start gap-2">
                      {c.status !== "active" && c.status !== "ended" ? (
                        canApprove ? (
                          <ActionForm action={approveCampaign} className="space-y-2">
                            <input type="hidden" name="id" value={c.id} />
                            <Submit className="btn-primary" pending="Launching…">Approve &amp; launch</Submit>
                          </ActionForm>
                        ) : (
                          <p className="text-xs text-ink-3">Waiting for an owner, admin or manager with approval rights to launch it.</p>
                        )
                      ) : null}
                      {c.status === "active" ? (
                        <form action={pauseCampaign}>
                          <input type="hidden" name="id" value={c.id} />
                          <button className="btn-ghost">Pause</button>
                        </form>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            <Empty title="No campaigns yet">Pick a product and a budget; the agent drafts the ad and you approve it.</Empty>
          )}
        </section>

        <aside className="space-y-6">
          <section className="card p-5" aria-labelledby="newc-h">
            <h2 id="newc-h" className="text-lg font-bold">New campaign</h2>
            <ActionForm action={createCampaign} className="mt-3 space-y-3" resetOnOk>
              <div data-testid="campaign-form" className="space-y-3">
                <div>
                  <label className="label" htmlFor="c-name">Name</label>
                  <input id="c-name" name="name" className="input" placeholder="December GS3 test drives" />
                </div>
                <div>
                  <label className="label" htmlFor="c-obj">Goal</label>
                  <select id="c-obj" name="objective" className="input" defaultValue="messages">
                    {Object.entries(OBJECTIVES).map(([v, l]) => (
                      <option key={v} value={v}>{l}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="label" htmlFor="c-prod">Product</label>
                  <select id="c-prod" name="productId" className="input" defaultValue="">
                    <option value="">The whole business</option>
                    {products.map((p) => (
                      <option key={p.id} value={p.id}>{p.name}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="label" htmlFor="c-seg">Audience</label>
                  <select id="c-seg" name="segmentId" className="input" defaultValue="">
                    <option value="">Everyone in your country</option>
                    {segments.map((s, i) => (
                      <option key={s.id} value={s.id}>{s.name} ({counts[i].consented} who agreed)</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="label" htmlFor="c-budget">Daily budget (₦)</label>
                  <input id="c-budget" name="dailyBudget" inputMode="decimal" className="input" placeholder="5000" />
                </div>
              </div>
              <Submit pending="Drafting the ad…">Draft the ad</Submit>
            </ActionForm>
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
