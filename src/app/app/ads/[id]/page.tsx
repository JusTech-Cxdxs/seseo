import Link from "next/link";
import { notFound } from "next/navigation";
import { and, asc, eq } from "drizzle-orm";
import { db, schema } from "@/db";
import { ActionForm, Submit } from "@/components/forms";
import { Money, PageHeader, Status } from "@/components/ui";
import { approveBudget, approveCampaign, changeBudgetAction, deleteCampaign, pauseCampaignAction, prepareCampaign, stopCampaign, updateVariant } from "@/lib/actions/ads";
import { cfgOf, idsOf, monthSpend, OBJECTIVES, specialCategories, spendEstimate } from "@/lib/ads";
import { requireWorkspace } from "@/lib/auth";
import { CTAS } from "@/lib/meta-ads/creative";
import { attributedRevenueByDay, attributedSales, kpis } from "@/lib/meta-ads/insights";
import { formatMoney } from "@/lib/money";
import { can } from "@/lib/permissions";
import { addDays, formatLocal, localDay } from "@/lib/time";
import { DailyBars } from "../chart";

export const metadata = { title: "Campaign" };
export const dynamic = "force-dynamic";

const AUDIENCE: Record<string, string> = { everyone: "Everyone in Nigeria", segment: "A customer group", buyers: "Past buyers", lookalike: "People like your buyers" };

export default async function CampaignPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ws = await requireWorkspace("ads.edit");
  const biz = ws.business;
  const [c] = await db.select().from(schema.adCampaigns).where(and(eq(schema.adCampaigns.id, id), eq(schema.adCampaigns.businessId, biz.id)));
  if (!c) notFound();
  const cur = c.currency;
  const cfg = cfgOf(c);
  const ids = idsOf(c);
  const [variants, insights, product, segment] = await Promise.all([
    db.select().from(schema.adVariants).where(eq(schema.adVariants.campaignId, c.id)).orderBy(asc(schema.adVariants.label)),
    db.select().from(schema.adInsights).where(eq(schema.adInsights.campaignId, c.id)).orderBy(asc(schema.adInsights.day)),
    c.productId ? db.select().from(schema.products).where(and(eq(schema.products.id, c.productId), eq(schema.products.businessId, biz.id))).then((r) => r[0]) : null,
    cfg.audience.segmentId ? db.select().from(schema.segments).where(and(eq(schema.segments.id, cfg.audience.segmentId), eq(schema.segments.businessId, biz.id))).then((r) => r[0]) : null,
  ]);
  const sales = (await attributedSales(biz.id)).filter((s) => s.campaignId === c.id);
  const revenueByDay = await attributedRevenueByDay(biz.id, c.id, biz.timezone);
  const canApprove = can(ws.role, "ads.approve");
  const special = specialCategories(biz.industry, cfg);
  const est = spendEstimate(c.dailyBudget, cfg, biz.timezone);
  const month = await monthSpend(biz, c.status === "active" ? undefined : { campaignId: c.id, dailyBudget: c.dailyBudget, config: cfg });

  // Totals and per-day series (every day from the first figure to today, gaps as zero).
  const sum = (k: "spend" | "impressions" | "reach" | "clicks" | "conversations", rows = insights) => rows.reduce((n, r) => n + r[k], 0);
  const totals = { spend: sum("spend"), impressions: sum("impressions"), clicks: sum("clicks"), conversations: sum("conversations"), orders: sales.reduce((n, s) => n + s.orders, 0), revenue: sales.reduce((n, s) => n + s.revenue, 0) };
  const k = kpis(totals);
  const today = localDay(new Date(), biz.timezone);
  const first = insights[0]?.day ?? addDays(today, -13);
  const days: string[] = [];
  for (let d = first < addDays(today, -59) ? addDays(today, -59) : first; d <= today; d = addDays(d, 1)) days.push(d);
  const byDay = (k2: "spend" | "conversations") => days.map((d) => insights.filter((r) => r.day === d).reduce((n, r) => n + r[k2], 0));
  const spendSeries = byDay("spend");
  const chatSeries = byDay("conversations");
  const revenueSeries = days.map((d) => revenueByDay.get(d)?.revenue ?? 0);

  const places = [...(cfg.states ?? []), ...(cfg.cities ?? [])];
  const summary = [
    `${OBJECTIVES[c.objective]?.label ?? c.objective} for ${product?.name ?? "the whole business"}.`,
    `Shown to ${cfg.audience.kind === "segment" ? `the group "${segment?.name ?? "?"}" (only people who agreed to marketing)` : cfg.audience.kind === "lookalike" ? `the ${cfg.audience.lookalikePercent ?? 1}% of Nigerians most like your buyers` : cfg.audience.kind === "buyers" ? "past buyers who agreed to marketing" : "people in Nigeria"}${places.length ? ` in ${places.join(", ")}` : ""}, ${special.length ? "aged 18–65" : `aged ${cfg.ageMin ?? 18}–${cfg.ageMax ?? 65}${cfg.gender === "men" ? ", men" : cfg.gender === "women" ? ", women" : ""}`}${cfg.interests?.length ? `, interested in ${cfg.interests.join(", ")}` : ""}${cfg.excludeBuyers && !special.length && (cfg.audience.kind === "everyone" || cfg.audience.kind === "lookalike") ? ", leaving out people who already bought" : ""}.`,
    `A tap opens ${cfg.destination === "website" ? cfg.websiteUrl : `a ${cfg.destination === "whatsapp" ? "WhatsApp" : cfg.destination === "messenger" ? "Messenger" : "Instagram"} chat with your agent`}.`,
    `${variants.length} version${variants.length === 1 ? "" : "s"} of the ad${variants.length > 1 ? " tested against each other" : ""}.`,
    cfg.startAt || cfg.endAt ? `Runs ${cfg.startAt ? `from ${formatLocal(new Date(cfg.startAt), biz.timezone)}` : "from launch"}${cfg.endAt ? ` until ${formatLocal(new Date(cfg.endAt), biz.timezone)}` : " until paused"}.` : "Runs from launch until paused.",
  ];
  const waiting = ["awaiting_approval", "error", "draft"].includes(c.status);

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <PageHeader title={c.name} subtitle={`${OBJECTIVES[c.objective]?.label ?? c.objective} · ${formatMoney(c.dailyBudget, cur)} a day`} actions={<Link href="/app/ads" className="btn-ghost">All campaigns</Link>} />

      <section className="card p-5" aria-labelledby="sum-h">
        <div className="flex flex-wrap items-center gap-2">
          <h2 id="sum-h" className="flex-1 text-lg font-bold">What this campaign does</h2>
          <Status s={c.status} />
        </div>
        <div className="mt-2 space-y-1 text-sm text-ink-2" data-testid="campaign-summary">
          {summary.map((l) => <p key={l}>{l}</p>)}
        </div>
        <p className="mt-3 text-sm" data-testid="campaign-estimate">
          Estimated spend: <strong>{formatMoney(est.daily, cur)} a day</strong> (Meta may spend up to {formatMoney(est.busyDayMax, cur)} on a busy day, never more than {formatMoney(est.weekly, cur)} in a week)
          {est.total ? `, about ${formatMoney(est.total, cur)} in total` : ""}.
          {month.cap ? ` This month: ${formatMoney(month.spent, cur)} spent, about ${formatMoney(month.projected, cur)} with what is running${c.status === "active" ? "" : " and this one"}, cap ${formatMoney(month.cap, cur)}.` : ""}
        </p>
        {special.length ? <p className="mt-2 rounded-xl bg-warn-soft p-2 text-xs text-warn">Meta special ad category: {special.map((s) => (s === "HOUSING" ? "housing" : "financial products").toString()).join(", ")}. Age, gender, interest and lookalike targeting are switched off.</p> : null}
        {c.lastError ? <p role="alert" className="mt-3 rounded-xl bg-bad-soft px-3 py-2 text-sm text-bad" data-testid="campaign-error">{c.lastError}</p> : null}
        <div className="mt-4 flex flex-wrap items-start gap-2">
          {waiting || c.status === "paused" ? (
            canApprove ? (
              <ActionForm action={approveCampaign} className="space-y-2">
                <input type="hidden" name="id" value={c.id} />
                <Submit className="btn-primary" pending="Launching…">{c.status === "paused" ? "Approve & resume" : "Approve & launch"}</Submit>
              </ActionForm>
            ) : (
              <p className="text-xs text-ink-3">Waiting for an owner or admin to approve the spend.</p>
            )
          ) : null}
          {waiting && !ids.adsetId ? (
            <ActionForm action={prepareCampaign} className="space-y-2">
              <input type="hidden" name="id" value={c.id} />
              <Submit className="btn-ghost" pending="Uploading…">Upload to Meta, paused</Submit>
            </ActionForm>
          ) : null}
          {c.status === "active" ? (
            <ActionForm action={pauseCampaignAction} className="space-y-2">
              <input type="hidden" name="id" value={c.id} />
              <Submit className="btn-ghost" pending="Pausing…">Pause</Submit>
            </ActionForm>
          ) : null}
          {c.status !== "ended" && ids.campaignId ? (
            <ActionForm action={stopCampaign} className="space-y-2">
              <input type="hidden" name="id" value={c.id} />
              <Submit className="btn-ghost text-bad" pending="Stopping…">Stop for good</Submit>
            </ActionForm>
          ) : null}
          {!ids.campaignId ? (
            <ActionForm action={deleteCampaign} className="space-y-2">
              <input type="hidden" name="id" value={c.id} />
              <Submit className="btn-ghost" pending="Deleting…">Delete draft</Submit>
            </ActionForm>
          ) : null}
        </div>
      </section>

      <section aria-labelledby="res-h">
        <h2 id="res-h" className="mb-3 text-lg font-bold">Results</h2>
        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-6" data-testid="campaign-kpis">
          {[
            ["Spent", <Money key="s" v={totals.spend} currency={cur} />],
            ["Impressions", totals.impressions.toLocaleString("en-NG")],
            ["Clicks", `${totals.clicks.toLocaleString("en-NG")}${k.ctr !== null ? ` · ${k.ctr.toFixed(2)}%` : ""}`],
            ["Cost per 1,000 views", k.cpm !== null ? <Money key="c" v={k.cpm} currency={cur} /> : "—"],
            ["Chats started", String(totals.conversations)],
            ["Cost per chat", k.costPerChat !== null ? <Money key="cc" v={k.costPerChat} currency={cur} /> : "—"],
            ["Sales", String(totals.orders)],
            ["Cost per sale", k.costPerSale !== null ? <Money key="cs" v={k.costPerSale} currency={cur} /> : "—"],
            ["Paid from these sales", <Money key="r" v={totals.revenue} currency={cur} />],
            ["Return on spend", k.roas !== null ? `${k.roas.toFixed(1)}×` : "—"],
          ].map(([label, value]) => (
            <div key={String(label)} className="card p-3">
              <dt className="text-xs text-ink-3">{label}</dt>
              <dd className="font-display text-lg font-extrabold">{value}</dd>
            </div>
          ))}
        </dl>
        <p className="mt-2 text-xs text-ink-3">
          Spend, views, clicks and chats come from Meta{c.syncedAt ? ` (updated ${formatLocal(c.syncedAt, biz.timezone)})` : ""}. Sales are orders Seseo traced to these ads through the chat they started; return = money paid on those orders ÷ spend.
        </p>
        <div className="card mt-4 grid gap-4 p-4 md:grid-cols-3">
          <DailyBars days={days} values={spendSeries} format={(v) => formatMoney(v, cur)} label="Spend per day" testId="chart-spend" />
          <DailyBars days={days} values={chatSeries} format={(v) => `${v} chat${v === 1 ? "" : "s"}`} label="Chats started per day" color="var(--ai)" testId="chart-chats" />
          <DailyBars days={days} values={revenueSeries} format={(v) => formatMoney(v, cur)} label="Paid from ad sales per day" color="var(--ok)" testId="chart-revenue" />
        </div>
        <details className="mt-2 text-sm">
          <summary className="cursor-pointer text-ink-2">Figures as a table</summary>
          <div className="mt-2 overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead><tr className="text-ink-3"><th className="py-1">Day</th><th>Spend</th><th>Chats</th><th>Paid</th></tr></thead>
              <tbody>
                {days.map((d, i) => (
                  <tr key={d} className="border-t border-line"><td className="py-1">{d}</td><td>{formatMoney(spendSeries[i], cur)}</td><td>{chatSeries[i]}</td><td>{formatMoney(revenueSeries[i], cur)}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      </section>

      <section aria-labelledby="ads-h">
        <h2 id="ads-h" className="mb-3 text-lg font-bold">Each version</h2>
        <ul className="grid gap-3 md:grid-cols-2" data-testid="variant-results">
          {variants.map((v) => {
            const rows = insights.filter((r) => v.externalAdId && r.adId === v.externalAdId);
            const s = sales.find((x) => x.adId && x.adId === v.externalAdId);
            const t = { spend: sum("spend", rows), impressions: sum("impressions", rows), clicks: sum("clicks", rows), conversations: sum("conversations", rows), orders: s?.orders ?? 0, revenue: s?.revenue ?? 0 };
            const vk = kpis(t);
            return (
              <li key={v.id} className="card p-4">
                <div className="flex items-center gap-2">
                  <span className="chip bg-panel-2 text-ink-2">Version {v.label}</span>
                  <Status s={v.status} />
                  <span className="text-xs text-ink-3">{v.language === "pcm" ? "Pidgin" : "English"} · {v.origin === "human" ? "edited by a person" : "written by the agent"}</span>
                </div>
                {v.externalAdId ? (
                  <div className="mt-2 text-sm">
                    <p className="font-semibold">{v.headline}</p>
                    <p className="text-ink-2">{v.primaryText}</p>
                    {v.description ? <p className="text-xs text-ink-3">{v.description}</p> : null}
                  </div>
                ) : (
                  <ActionForm action={updateVariant} className="mt-2 space-y-2">
                    <input type="hidden" name="variantId" value={v.id} />
                    <input aria-label="Headline" name="headline" className="input" defaultValue={v.headline} maxLength={40} />
                    <textarea aria-label="Main text" name="primaryText" className="input" rows={3} defaultValue={v.primaryText} maxLength={500} />
                    <input aria-label="Description" name="description" className="input" defaultValue={v.description} maxLength={30} />
                    <select aria-label="Button" name="cta" className="input" defaultValue={v.cta}>
                      {CTAS[cfg.destination].map((x) => <option key={x.value} value={x.value}>{x.label}</option>)}
                    </select>
                    <input aria-label="Picture or video link" name="mediaUrl" className="input" defaultValue={v.mediaUrl ?? ""} placeholder="https://…" />
                    <Submit className="btn-ghost">Save version {v.label}</Submit>
                  </ActionForm>
                )}
                {v.mediaUrl && v.mediaType === "image" ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={v.mediaUrl} alt="" className="mt-2 max-h-40 rounded-lg object-cover" />
                ) : null}
                <dl className="mt-3 grid grid-cols-3 gap-2 text-sm">
                  <div><dt className="text-xs text-ink-3">Spent</dt><dd className="font-semibold"><Money v={t.spend} currency={cur} compact /></dd></div>
                  <div><dt className="text-xs text-ink-3">Clicks</dt><dd className="font-semibold">{t.clicks}{vk.ctr !== null ? ` · ${vk.ctr.toFixed(1)}%` : ""}</dd></div>
                  <div><dt className="text-xs text-ink-3">Chats</dt><dd className="font-semibold">{t.conversations}</dd></div>
                  <div><dt className="text-xs text-ink-3">Per chat</dt><dd className="font-semibold">{vk.costPerChat !== null ? <Money v={vk.costPerChat} currency={cur} compact /> : "—"}</dd></div>
                  <div><dt className="text-xs text-ink-3">Sales</dt><dd className="font-semibold">{t.orders}</dd></div>
                  <div><dt className="text-xs text-ink-3">Return</dt><dd className="font-semibold">{vk.roas !== null ? `${vk.roas.toFixed(1)}×` : "—"}</dd></div>
                </dl>
              </li>
            );
          })}
        </ul>
      </section>

      <section className="card p-5" aria-labelledby="bud-h">
        <h2 id="bud-h" className="text-lg font-bold">Budget</h2>
        <p className="mt-1 text-sm text-ink-2">
          Now {formatMoney(c.dailyBudget, cur)} a day{c.approvedBudget ? `; approved up to ${formatMoney(c.approvedBudget, cur)}` : ""}. Lowering it applies at once. Raising it above what was approved needs an owner or admin, and is checked against the monthly cap.
        </p>
        {cfg.pendingBudget ? (
          <div className="mt-3 rounded-xl bg-warn-soft p-3 text-sm" data-testid="pending-budget">
            <p>Asked to raise it to <strong>{formatMoney(cfg.pendingBudget, cur)}</strong> a day.</p>
            {canApprove ? (
              <div className="mt-2 flex gap-2">
                <ActionForm action={approveBudget}>
                  <input type="hidden" name="id" value={c.id} />
                  <Submit className="btn-primary" pending="Approving…">Approve increase</Submit>
                </ActionForm>
                <ActionForm action={approveBudget}>
                  <input type="hidden" name="id" value={c.id} />
                  <input type="hidden" name="decision" value="reject" />
                  <Submit className="btn-ghost">Turn down</Submit>
                </ActionForm>
              </div>
            ) : null}
          </div>
        ) : null}
        {c.status !== "ended" ? (
          <ActionForm action={changeBudgetAction} className="mt-3 flex flex-wrap items-end gap-3">
            <input type="hidden" name="id" value={c.id} />
            <div>
              <label className="label" htmlFor="b-new">New daily budget (₦)</label>
              <input id="b-new" name="dailyBudget" inputMode="decimal" className="input" placeholder={String(c.dailyBudget / 100)} />
            </div>
            <Submit className="btn-ghost" pending="Saving…">Change budget</Submit>
          </ActionForm>
        ) : null}
      </section>

      <p className="text-xs text-ink-3">
        Audience: {AUDIENCE[cfg.audience.kind] ?? cfg.audience.kind}
        {ids.campaignId ? ` · Meta campaign ${ids.campaignId}` : " · not on Meta yet"}
        {c.approvedBy ? " · approved by a person" : ""}
      </p>
    </div>
  );
}
