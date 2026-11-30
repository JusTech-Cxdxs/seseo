import { and, eq, inArray, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { formatMoney } from "@/lib/money";
import { notifyOwner } from "@/lib/notify";
import { addDays, localDay, zonedToUtc } from "@/lib/time";
import { adsAccount, needAccount } from "./account";
import { graphAll } from "./graph";

/**
 * Results: what Meta spent and delivered (Insights API, per ad per day) next to what Seseo saw happen
 * afterwards (chats and paid orders that came from each ad). ROAS = paid revenue from attributed orders / spend.
 */

export const CONVERSATION_ACTIONS = ["onsite_conversion.messaging_conversation_started_7d"];

type InsightRow = {
  campaign_id?: string;
  ad_id?: string;
  date_start?: string;
  spend?: string;
  impressions?: string;
  reach?: string;
  clicks?: string;
  ctr?: string;
  cpm?: string;
  actions?: Array<{ action_type: string; value: string }>;
};

const minor = (v: string | undefined) => Math.round(Number(v ?? 0) * 100) || 0;
const int = (v: string | undefined) => Math.round(Number(v ?? 0)) || 0;

/** One Meta insights row → our columns (money in minor units, CTR in basis points). */
export function parseInsight(r: InsightRow) {
  return {
    adId: r.ad_id ?? "",
    day: r.date_start ?? "",
    spend: minor(r.spend),
    impressions: int(r.impressions),
    reach: int(r.reach),
    clicks: int(r.clicks),
    ctrBp: Math.round(Number(r.ctr ?? 0) * 100) || 0,
    cpm: minor(r.cpm),
    conversations: (r.actions ?? []).filter((a) => CONVERSATION_ACTIONS.includes(a.action_type)).reduce((s, a) => s + int(a.value), 0),
  };
}

/**
 * Pulls the last days of results for every launched campaign of one business, then refreshes each campaign's
 * totals, ends campaigns past their end date and pauses everything if the monthly cap has been reached.
 */
export async function syncAds(businessId: string, now = new Date()) {
  const [biz] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, businessId));
  if (!biz) return { rows: 0 };
  const camps = (await db.select().from(schema.adCampaigns).where(eq(schema.adCampaigns.businessId, businessId))).filter((c) => (c.externalIds as { campaignId?: string }).campaignId);
  if (!camps.length) return { rows: 0 };
  // Claim first, so a failing sync is retried by the queue rather than re-queued every minute.
  await db.update(schema.adCampaigns).set({ syncedAt: now }).where(inArray(schema.adCampaigns.id, camps.map((c) => c.id)));
  const acct = needAccount(await adsAccount(biz));
  const byMeta = new Map(camps.map((c) => [(c.externalIds as { campaignId: string }).campaignId, c]));
  const today = localDay(now, biz.timezone);
  const firstSync = camps.some((c) => !c.syncedAt);
  const since = addDays(today, firstSync ? -28 : -7); // Meta restates recent days; re-read a week
  let rows = 0;
  const data = await graphAll<InsightRow>(`act_${acct.accountId}/insights`, {
    token: acct.token,
    query: {
      level: "ad",
      fields: "campaign_id,ad_id,date_start,spend,impressions,reach,clicks,ctr,cpm,actions",
      time_increment: 1,
      time_range: JSON.stringify({ since, until: today }),
      filtering: JSON.stringify([{ field: "campaign.id", operator: "IN", value: [...byMeta.keys()] }]),
      limit: 500,
    },
  });
  for (const r of data) {
    const c = byMeta.get(String(r.campaign_id ?? ""));
    if (!c || !r.date_start) continue;
    const v = parseInsight(r);
    await db
      .insert(schema.adInsights)
      .values({ businessId, campaignId: c.id, ...v, currency: biz.currency })
      .onConflictDoUpdate({
        target: [schema.adInsights.campaignId, schema.adInsights.adId, schema.adInsights.day],
        set: { spend: v.spend, impressions: v.impressions, reach: v.reach, clicks: v.clicks, ctrBp: v.ctrBp, cpm: v.cpm, conversations: v.conversations, updatedAt: new Date() },
      });
    rows++;
  }
  await refreshStats(businessId);

  // Past the end date: Meta stops delivery on its own; show it as ended.
  for (const c of camps) {
    const end = (c.config as { endAt?: string }).endAt;
    if (c.status === "active" && end && new Date(end) <= now) await db.update(schema.adCampaigns).set({ status: "ended" }).where(eq(schema.adCampaigns.id, c.id));
  }

  // The monthly cap is a hard stop: pause everything running once the month's spend reaches it.
  if (biz.adSpendCap) {
    const first = `${today.slice(0, 7)}-01`;
    const [m] = await db.select({ v: sql<number>`coalesce(sum(${schema.adInsights.spend}),0)::bigint` }).from(schema.adInsights).where(and(eq(schema.adInsights.businessId, businessId), sql`${schema.adInsights.day} >= ${first}::date`));
    const spent = Number(m?.v ?? 0);
    if (spent >= biz.adSpendCap) {
      const { pauseCampaign } = await import("@/lib/ads");
      const running = camps.filter((c) => c.status === "active");
      for (const c of running) await pauseCampaign(c.id, { reason: `Paused automatically: ${formatMoney(spent, biz.currency)} spent this month reached the ${formatMoney(biz.adSpendCap, biz.currency)} cap.` });
      if (running.length)
        await notifyOwner(businessId, "Ads paused: monthly cap reached", `Your ads have spent ${formatMoney(spent, biz.currency)} this month, which reaches the cap of ${formatMoney(biz.adSpendCap, biz.currency)}. ${running.length} campaign${running.length === 1 ? " was" : "s were"} paused. Raise the cap under Settings to run them again.`).catch((e) => console.error("[ads] cap notice", e));
    }
  }
  return { rows };
}

/**
 * Orders that started from one of this business's ads, matched to the ad (and its campaign) by the
 * referral Meta put on the chat: the ad id first, then the ad's headline. The contact's first-touch source
 * is used when the order's own chat has no referral. Each order counts once.
 */
const attributedCte = (businessId: string) => sql`
  refs as (
    select o.id as order_id, o.created_at,
      coalesce(o.attribution->'referral'->>'adId', nullif(o.attribution->'referral'->>'sourceId', ''), c.source->'referral'->>'adId', nullif(c.source->'referral'->>'sourceId', '')) as ad_ref,
      lower(coalesce(nullif(o.attribution->'referral'->>'headline', ''), c.source->'referral'->>'headline')) as headline
    from orders o join contacts c on c.id = o.contact_id
    where o.business_id = ${businessId} and o.status not in ('cancelled') and (o.attribution ? 'referral' or c.source ? 'referral')
  ),
  matched as (
    select distinct on (r.order_id) r.order_id, v.campaign_id, v.external_ad_id as ad_id
    from refs r join ad_variants v on v.business_id = ${businessId}
      and ((v.external_ad_id is not null and v.external_ad_id = r.ad_ref) or (r.headline is not null and lower(v.headline) = r.headline))
    order by r.order_id, (v.external_ad_id is not distinct from r.ad_ref) desc, v.created_at desc
  )`;

export type SalesRow = { campaignId: string; adId: string; orders: number; revenue: number };

/** Paid orders and paid revenue per campaign and ad, optionally for payments in [from, to). */
export async function attributedSales(businessId: string, range?: { from: Date; to: Date }): Promise<SalesRow[]> {
  const when = range ? sql`and p.paid_at >= ${range.from} and p.paid_at < ${range.to}` : sql``;
  const r = await db.execute<{ campaign_id: string; ad_id: string | null; orders: number; revenue: number }>(sql`
    with ${attributedCte(businessId)}
    select m.campaign_id, m.ad_id, count(distinct m.order_id)::int as orders, coalesce(sum(p.amount),0)::bigint as revenue
    from matched m join payments p on p.order_id = m.order_id and p.status = 'paid' ${when}
    group by 1, 2`);
  return r.rows.map((x) => ({ campaignId: x.campaign_id, adId: x.ad_id ?? "", orders: Number(x.orders), revenue: Number(x.revenue) }));
}

/** Paid revenue from attributed orders per local day, for one campaign's chart. */
export async function attributedRevenueByDay(businessId: string, campaignId: string, tz: string) {
  const r = await db.execute<{ day: string; revenue: number; orders: number }>(sql`
    with ${attributedCte(businessId)}
    select to_char(p.paid_at at time zone ${tz}, 'YYYY-MM-DD') as day, coalesce(sum(p.amount),0)::bigint as revenue, count(distinct m.order_id)::int as orders
    from matched m join payments p on p.order_id = m.order_id and p.status = 'paid'
    where m.campaign_id = ${campaignId}
    group by 1`);
  return new Map(r.rows.map((x) => [x.day, { revenue: Number(x.revenue), orders: Number(x.orders) }]));
}

/** Chats started from ads, as Seseo saw them (conversations whose referral matches one of the ads). */
async function seenChats(businessId: string) {
  const r = await db.execute<{ campaign_id: string; n: number }>(sql`
    select v.campaign_id, count(distinct cv.id)::int as n
    from conversations cv join ad_variants v on v.business_id = ${businessId} and v.external_ad_id is not null
      and v.external_ad_id = coalesce(cv.referral->>'adId', cv.referral->>'sourceId')
    where cv.business_id = ${businessId} and cv.referral is not null
    group by 1`);
  return new Map(r.rows.map((x) => [x.campaign_id, Number(x.n)]));
}

export type Totals = { spend: number; impressions: number; reach: number; clicks: number; conversations: number; orders: number; revenue: number; chatsSeen: number };

export const kpis = (t: Pick<Totals, "spend" | "impressions" | "clicks" | "conversations" | "orders" | "revenue">) => ({
  ctr: t.impressions ? (t.clicks / t.impressions) * 100 : null,
  cpm: t.impressions ? Math.round((t.spend / t.impressions) * 1000) : null,
  costPerChat: t.conversations ? Math.round(t.spend / t.conversations) : null,
  costPerSale: t.orders ? Math.round(t.spend / t.orders) : null,
  roas: t.spend ? t.revenue / t.spend : null,
});

/** Recomputes every campaign's stored totals (used by the list page and the brief). */
export async function refreshStats(businessId: string) {
  const sums = await db
    .select({
      campaignId: schema.adInsights.campaignId,
      spend: sql<number>`coalesce(sum(${schema.adInsights.spend}),0)::bigint`,
      impressions: sql<number>`coalesce(sum(${schema.adInsights.impressions}),0)::bigint`,
      reach: sql<number>`coalesce(sum(${schema.adInsights.reach}),0)::bigint`,
      clicks: sql<number>`coalesce(sum(${schema.adInsights.clicks}),0)::bigint`,
      conversations: sql<number>`coalesce(sum(${schema.adInsights.conversations}),0)::bigint`,
    })
    .from(schema.adInsights)
    .where(eq(schema.adInsights.businessId, businessId))
    .groupBy(schema.adInsights.campaignId);
  const sales = await attributedSales(businessId);
  const chats = await seenChats(businessId);
  const camps = await db.select({ id: schema.adCampaigns.id }).from(schema.adCampaigns).where(eq(schema.adCampaigns.businessId, businessId));
  for (const c of camps) {
    const s = sums.find((x) => x.campaignId === c.id);
    const sold = sales.filter((x) => x.campaignId === c.id);
    const stats: Totals = {
      spend: Number(s?.spend ?? 0),
      impressions: Number(s?.impressions ?? 0),
      reach: Number(s?.reach ?? 0),
      clicks: Number(s?.clicks ?? 0),
      conversations: Number(s?.conversations ?? 0),
      orders: sold.reduce((n, x) => n + x.orders, 0),
      revenue: sold.reduce((n, x) => n + x.revenue, 0),
      chatsSeen: chats.get(c.id) ?? 0,
    };
    await db.update(schema.adCampaigns).set({ stats }).where(eq(schema.adCampaigns.id, c.id));
  }
}

/** Ads yesterday (a local day) for the morning brief: spend and chats from Meta, paid sales Seseo traced to ads. */
export async function adDay(businessId: string, day: string, tz: string) {
  const [s] = await db
    .select({ spend: sql<number>`coalesce(sum(${schema.adInsights.spend}),0)::bigint`, conversations: sql<number>`coalesce(sum(${schema.adInsights.conversations}),0)::bigint` })
    .from(schema.adInsights)
    .where(and(eq(schema.adInsights.businessId, businessId), sql`${schema.adInsights.day} = ${day}::date`));
  const sales = await attributedSales(businessId, { from: zonedToUtc(day, "00:00", tz), to: zonedToUtc(addDays(day, 1), "00:00", tz) });
  return {
    spend: Number(s?.spend ?? 0),
    conversations: Number(s?.conversations ?? 0),
    orders: sales.reduce((n, x) => n + x.orders, 0),
    revenue: sales.reduce((n, x) => n + x.revenue, 0),
  };
}
