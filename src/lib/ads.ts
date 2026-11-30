import { and, eq, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { env } from "@/lib/env";
import { formatMoney } from "@/lib/money";
import { localDay, zonedToUtc } from "@/lib/time";
import { adsAccount, needAccount, type AdsAccount, type Business } from "@/lib/meta-ads/account";
import { ensureBuyersAudience, ensureLookalike, ensureSegmentAudience } from "@/lib/meta-ads/audiences";
import type { Destination } from "@/lib/meta-ads/creative";
import { AdsError, graph } from "@/lib/meta-ads/graph";

export { AdsError } from "@/lib/meta-ads/graph";
export { sha256 } from "@/lib/meta-ads/audiences";

/**
 * Meta ads that close the loop, on the business's own ad account (Marketing API):
 *   1. A campaign, ad set (Click-to-WhatsApp / Messenger / Instagram Direct, or website traffic), one creative
 *      and one ad per chosen copy version (an A/B test inside one ad set). Everything is created PAUSED.
 *   2. Nothing spends until a person with ads.approve presses "Approve & launch": then the ads, the ad set
 *      and finally the campaign are switched to ACTIVE. Raising the budget above what was approved needs
 *      approval again, and every launch or increase is checked against the monthly ad spend cap.
 *   3. Audiences come only from customers who agreed to marketing, hashed (lib/meta-ads/audiences.ts).
 *   4. Results are pulled every 3 hours (lib/meta-ads/insights.ts) and every paid order that started from
 *      an ad is reported to the Conversions API with an event_id, so Meta learns who actually pays.
 */

export type Campaign = typeof schema.adCampaigns.$inferSelect;
export type Variant = typeof schema.adVariants.$inferSelect;

export type AudienceChoice = { kind: "everyone" | "segment" | "buyers" | "lookalike"; segmentId?: string; lookalikePercent?: number };

export type AdConfig = {
  destination: Destination;
  websiteUrl?: string;
  /** ISO timestamps. No end = runs until paused or stopped. */
  startAt?: string;
  endAt?: string;
  /** Nigerian states and cities by name; resolved to Meta location keys at launch. Empty = the whole country. */
  states?: string[];
  cities?: string[];
  ageMin?: number;
  ageMax?: number;
  gender?: "all" | "men" | "women";
  interests?: string[];
  audience: AudienceChoice;
  /** Leave out people who already bought (acquisition campaigns). */
  excludeBuyers?: boolean;
  /** The ad is about loans, credit or financing (Meta's financial products special category). */
  aboutCredit?: boolean;
  /** A budget increase waiting for a person with approval rights. */
  pendingBudget?: number;
  pendingBy?: string;
  /** Meta ids of the audiences used, for the record. */
  audienceIds?: { include: string[]; exclude: string[] };
};

export type ExternalIds = { campaignId?: string; adsetId?: string };

export const OBJECTIVES: Record<string, { label: string; meta: string; help: string }> = {
  messages: { label: "Start chats", meta: "OUTCOME_ENGAGEMENT", help: "People tap the ad and start a chat with your agent." },
  sales: { label: "Get sales", meta: "OUTCOME_SALES", help: "Meta looks for people likely to pay, using the sales Seseo reports back." },
  traffic: { label: "Website visits", meta: "OUTCOME_TRAFFIC", help: "People tap through to your website." },
  retarget: { label: "Win back customers", meta: "OUTCOME_ENGAGEMENT", help: "Chats from a customer group." },
};

export const NIGERIAN_STATES = [
  "Abia", "Adamawa", "Akwa Ibom", "Anambra", "Bauchi", "Bayelsa", "Benue", "Borno", "Cross River", "Delta", "Ebonyi", "Edo", "Ekiti", "Enugu",
  "Federal Capital Territory", "Gombe", "Imo", "Jigawa", "Kaduna", "Kano", "Katsina", "Kebbi", "Kogi", "Kwara", "Lagos", "Nasarawa", "Niger", "Ogun", "Ondo",
  "Osun", "Oyo", "Plateau", "Rivers", "Sokoto", "Taraba", "Yobe", "Zamfara",
];

export const cfgOf = (c: Pick<Campaign, "config">) => ({ audience: { kind: "everyone" }, destination: "whatsapp", ...(c.config as Partial<AdConfig>) }) as AdConfig;
export const idsOf = (c: Pick<Campaign, "externalIds">) => (c.externalIds ?? {}) as ExternalIds;

/** Meta's special ad categories for this business and campaign (housing for real estate; credit when the ad is about financing). */
export function specialCategories(industry: string, cfg: Pick<AdConfig, "aboutCredit">) {
  const out: string[] = [];
  if (industry === "real_estate") out.push("HOUSING");
  if (cfg.aboutCredit || industry === "financing") out.push("FINANCIAL_PRODUCTS_SERVICES");
  return out;
}

// ---------------------------------------------------------------- spend and the monthly cap

/** First day of the month, the month's days left (today included) and today, in the business's time zone. */
function monthWindow(tz: string, now = new Date()) {
  const today = localDay(now, tz);
  const first = `${today.slice(0, 7)}-01`;
  const [y, m] = today.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { today, first, daysLeft: last - Number(today.slice(8)) + 1 };
}

/** Days this campaign would still run this month at its budget. */
function daysToRun(cfg: AdConfig, tz: string, daysLeft: number, now = new Date()) {
  const today = localDay(now, tz);
  let days = daysLeft;
  if (cfg.startAt && new Date(cfg.startAt) > now) days -= Math.max(0, Math.round((zonedToUtc(localDay(new Date(cfg.startAt), tz), "00:00", tz).getTime() - zonedToUtc(today, "00:00", tz).getTime()) / 86400_000));
  if (cfg.endAt) {
    const endDay = localDay(new Date(cfg.endAt), tz);
    const until = Math.round((zonedToUtc(endDay, "00:00", tz).getTime() - zonedToUtc(today, "00:00", tz).getTime()) / 86400_000) + 1;
    days = Math.min(days, until);
  }
  return Math.max(0, days);
}

/** Spent so far this month (from Meta's insights) plus what running campaigns would still spend. */
export async function monthSpend(biz: Business, change?: { campaignId: string; dailyBudget: number; config?: AdConfig }, now = new Date()) {
  const w = monthWindow(biz.timezone, now);
  const [spent] = await db
    .select({ v: sql<number>`coalesce(sum(${schema.adInsights.spend}),0)::bigint` })
    .from(schema.adInsights)
    .where(and(eq(schema.adInsights.businessId, biz.id), sql`${schema.adInsights.day} >= ${w.first}::date`));
  const live = await db.select().from(schema.adCampaigns).where(and(eq(schema.adCampaigns.businessId, biz.id), eq(schema.adCampaigns.status, "active")));
  let future = 0;
  const counted = new Set<string>();
  for (const c of live) {
    const budget = change?.campaignId === c.id ? change.dailyBudget : c.dailyBudget;
    future += budget * daysToRun(change?.campaignId === c.id && change.config ? change.config : cfgOf(c), biz.timezone, w.daysLeft, now);
    counted.add(c.id);
  }
  if (change && !counted.has(change.campaignId)) {
    const [c] = await db.select().from(schema.adCampaigns).where(eq(schema.adCampaigns.id, change.campaignId));
    future += change.dailyBudget * daysToRun(change.config ?? (c ? cfgOf(c) : { destination: "whatsapp", audience: { kind: "everyone" } }), biz.timezone, w.daysLeft, now);
  }
  const s = Number(spent?.v ?? 0);
  return { spent: s, projected: s + future, cap: biz.adSpendCap ?? null, daysLeft: w.daysLeft };
}

/** Refuses a launch or budget increase that would take this month's spend over the business's cap. */
export async function checkSpendCap(biz: Business, change: { campaignId: string; dailyBudget: number; config?: AdConfig }, now = new Date()) {
  if (!biz.adSpendCap) return;
  const m = await monthSpend(biz, change, now);
  if (m.projected > biz.adSpendCap) {
    throw new AdsError(
      `This would take ad spend to about ${formatMoney(m.projected, biz.currency)} this month (${formatMoney(m.spent, biz.currency)} spent so far), above your monthly cap of ${formatMoney(biz.adSpendCap, biz.currency)}. Lower the daily budget, set an end date, pause another campaign, or raise the cap under Settings.`,
    );
  }
}

/** Plain-language estimate shown before approval. Meta may spend up to 75% more on a busy day, but not more than 7× the daily budget in a week. */
export function spendEstimate(dailyBudget: number, cfg: AdConfig, tz: string, now = new Date()) {
  const days = cfg.endAt ? Math.max(1, Math.round((new Date(cfg.endAt).getTime() - Math.max(now.getTime(), cfg.startAt ? new Date(cfg.startAt).getTime() : now.getTime())) / 86400_000)) : null;
  return { daily: dailyBudget, busyDayMax: Math.round(dailyBudget * 1.75), weekly: dailyBudget * 7, days, total: days ? dailyBudget * days : null, tz };
}

// ---------------------------------------------------------------- building the Meta objects

type Ctx = { biz: Business; acct: AdsAccount; c: Campaign; cfg: AdConfig; special: string[] };

async function resolvePlaces(ctx: Ctx, names: string[], type: "region" | "city") {
  const out: Array<{ key: string; name: string }> = [];
  for (const q of names) {
    const r = await graph<{ data?: Array<{ key: string; name: string; country_code?: string; type?: string }> }>("search", {
      token: ctx.acct.token,
      query: { type: "adgeolocation", location_types: JSON.stringify([type]), q, country_code: ctx.biz.country, limit: 5 },
    });
    if (!Array.isArray(r.data)) {
      out.push({ key: `dry:${q}`, name: q }); // dry-run
      continue;
    }
    const hit = r.data.find((d) => (d.country_code ?? ctx.biz.country) === ctx.biz.country);
    if (!hit) throw new AdsError(`Meta doesn't know the place "${q}". Check the spelling, or pick a state instead.`);
    out.push({ key: String(hit.key), name: hit.name });
  }
  return out;
}

async function resolveInterests(ctx: Ctx, names: string[]) {
  const out: Array<{ id: string; name: string }> = [];
  for (const q of names) {
    const r = await graph<{ data?: Array<{ id: string; name: string }> }>("search", { token: ctx.acct.token, query: { type: "adinterest", q, limit: 3 } });
    if (!Array.isArray(r.data)) out.push({ id: `dry:${q}`, name: q });
    else if (r.data[0]) out.push({ id: String(r.data[0].id), name: r.data[0].name });
  }
  return out;
}

async function audienceIds(ctx: Ctx) {
  const { biz, cfg } = ctx;
  const include: string[] = [];
  const exclude: string[] = [];
  const a = cfg.audience;
  if (a.kind === "segment") {
    if (!a.segmentId) throw new AdsError("Pick the customer group for this campaign.");
    include.push((await ensureSegmentAudience(biz, a.segmentId)).externalId!);
  } else if (a.kind === "buyers") {
    const b = await ensureBuyersAudience(biz);
    if (!b.externalId || !b.uploaded) throw new AdsError("None of your buyers has agreed to marketing yet, so there is no buyers audience to show the ad to.");
    include.push(b.externalId);
  } else if (a.kind === "lookalike") {
    if (ctx.special.length) throw new AdsError("Meta does not allow lookalike audiences for housing or credit ads. Pick everyone in Nigeria or a customer group instead.");
    include.push((await ensureLookalike(biz, a.lookalikePercent ?? 1)).externalId!);
  }
  // Acquisition: don't pay to reach people who already bought. (Meta doesn't allow exclusions for special categories.)
  if (cfg.excludeBuyers && (a.kind === "everyone" || a.kind === "lookalike") && !ctx.special.length) {
    const b = await ensureBuyersAudience(biz).catch(() => null);
    if (b?.externalId && b.uploaded > 0) exclude.push(b.externalId);
  }
  return { include, exclude };
}

export async function buildTargeting(ctx: Ctx, aud: { include: string[]; exclude: string[] }) {
  const { cfg, special } = ctx;
  const regions = cfg.states?.length ? await resolvePlaces(ctx, cfg.states, "region") : [];
  const cities = cfg.cities?.length ? await resolvePlaces(ctx, cfg.cities, "city") : [];
  const geo: Record<string, unknown> = regions.length || cities.length ? {} : { countries: [ctx.biz.country] };
  if (regions.length) geo.regions = regions.map((r) => ({ key: r.key }));
  // Meta's minimum radius for special categories is 15 miles (about 25 km).
  if (cities.length) geo.cities = cities.map((c) => ({ key: c.key, radius: 25, distance_unit: "kilometer" }));
  const t: Record<string, unknown> = { geo_locations: geo, targeting_automation: { advantage_audience: 0 } };
  if (special.length) {
    // Special categories: no age, gender or interest targeting.
    t.age_min = 18;
    t.age_max = 65;
  } else {
    t.age_min = Math.max(18, Math.min(65, cfg.ageMin ?? 18));
    t.age_max = Math.max(Number(t.age_min), Math.min(65, cfg.ageMax ?? 65));
    if (cfg.gender === "men") t.genders = [1];
    if (cfg.gender === "women") t.genders = [2];
    const interests = cfg.interests?.length ? await resolveInterests(ctx, cfg.interests) : [];
    if (interests.length) t.flexible_spec = [{ interests }];
  }
  if (aud.include.length) t.custom_audiences = aud.include.map((id) => ({ id }));
  if (aud.exclude.length) t.excluded_custom_audiences = aud.exclude.map((id) => ({ id }));
  return t;
}

const DEST = { whatsapp: "WHATSAPP", messenger: "MESSENGER", instagram: "INSTAGRAM_DIRECT", website: "WEBSITE" } as const;

function adSetBody(ctx: Ctx, campaignId: string, targeting: Record<string, unknown>) {
  const { c, cfg, acct } = ctx;
  const chat = cfg.destination !== "website";
  const promoted: Record<string, unknown> = { page_id: acct.pageId };
  if (cfg.destination === "whatsapp") promoted.whatsapp_phone_number = acct.whatsappNumber;
  let optimization = chat ? "CONVERSATIONS" : "LINK_CLICKS";
  if (c.objective === "sales" && chat && acct.datasetId) {
    // Purchases reported through the Conversions API for business messaging.
    optimization = "OFFSITE_CONVERSIONS";
    promoted.pixel_id = acct.datasetId;
    promoted.custom_event_type = "PURCHASE";
  }
  const start = cfg.startAt && new Date(cfg.startAt) > new Date() ? new Date(cfg.startAt) : null;
  return {
    name: `${c.name} · ad set`,
    campaign_id: campaignId,
    // Meta takes budgets in the account currency's minor unit (kobo for NGN, offset 100), like Seseo.
    daily_budget: c.dailyBudget,
    billing_event: "IMPRESSIONS",
    optimization_goal: optimization,
    bid_strategy: "LOWEST_COST_WITHOUT_CAP",
    destination_type: DEST[cfg.destination],
    promoted_object: promoted,
    targeting,
    ...(start ? { start_time: start.toISOString() } : {}),
    ...(cfg.endAt ? { end_time: new Date(cfg.endAt).toISOString() } : {}),
    status: "PAUSED",
  };
}

const CHAT_LINK = { whatsapp: "https://api.whatsapp.com/send", messenger: "https://www.messenger.com/", instagram: "https://www.instagram.com/" } as const;

function storySpec(ctx: Ctx, v: Variant, videoId: string | null) {
  const { cfg, acct } = ctx;
  const chat = cfg.destination !== "website";
  const link = chat ? CHAT_LINK[cfg.destination as keyof typeof CHAT_LINK] : cfg.websiteUrl!;
  const cta = chat
    ? { type: v.cta, value: { app_destination: DEST[cfg.destination], ...(cfg.destination === "whatsapp" ? { link } : {}) } }
    : { type: v.cta, value: { link } };
  const spec: Record<string, unknown> = { page_id: acct.pageId };
  if (cfg.destination === "instagram" && acct.instagramId) spec.instagram_user_id = acct.instagramId;
  if (videoId) spec.video_data = { video_id: videoId, image_url: (ctx.c.creative as { thumbnail?: string }).thumbnail ?? undefined, message: v.primaryText, title: v.headline, link_description: v.description || undefined, call_to_action: cta };
  else spec.link_data = { link, message: v.primaryText, name: v.headline, description: v.description || undefined, picture: v.mediaUrl, call_to_action: cta };
  return spec;
}

async function loadCtx(campaignId: string): Promise<Ctx> {
  const [c] = await db.select().from(schema.adCampaigns).where(eq(schema.adCampaigns.id, campaignId));
  if (!c) throw new AdsError("Campaign not found.");
  const [biz] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, c.businessId));
  const cfg = cfgOf(c);
  return { biz, acct: await adsAccount(biz), c, cfg, special: specialCategories(biz.industry, cfg) };
}

/** Everything that must be true before any money can be committed. Throws a plain-language AdsError. */
export async function preflight(ctx: Ctx, variants: Variant[]) {
  const { cfg, acct } = ctx;
  if (ctx.c.status === "ended") throw new AdsError("This campaign was stopped. Copy it into a new campaign instead.");
  if (!acct.pageId) throw new AdsError("Connect your Facebook Page first (Channels → Continue with Facebook, or the Page ID under Settings → Payment and ads keys). Meta runs every ad from a Page.");
  if (cfg.destination === "whatsapp" && !acct.whatsappNumber) throw new AdsError("Add the WhatsApp number the ads should open (Settings → Payment and ads keys, or connect WhatsApp under Channels). It must be linked to your Facebook Page.");
  if (cfg.destination === "instagram" && !acct.instagramId) throw new AdsError("Connect your Instagram account (Channels → Continue with Facebook) before running Instagram message ads.");
  if (cfg.destination === "website" && !/^https:\/\//.test(cfg.websiteUrl ?? "")) throw new AdsError("Add your website address (https://…) for a website-visits campaign.");
  if (ctx.c.dailyBudget < 100_000) throw new AdsError(`Set a daily budget of at least ${formatMoney(100_000, ctx.biz.currency)}.`);
  if (cfg.endAt && new Date(cfg.endAt) <= new Date()) throw new AdsError("The end date has passed. Pick a later end date.");
  if (!variants.length) throw new AdsError("Choose at least one version of the ad.");
  const noMedia = variants.find((v) => !v.mediaUrl);
  if (noMedia) throw new AdsError(`Version ${noMedia.label} has no picture or video. Add a public link to one.`);
  return needAccount(acct);
}

/** Checks the ad account itself: open, and billing in the business's currency. Skipped in dry-run. */
async function checkAdAccount(ctx: Ctx) {
  const a = await graph<{ account_status?: number; currency?: string; disable_reason?: number }>(`act_${ctx.acct.accountId}`, { token: ctx.acct.token, query: { fields: "account_status,currency,disable_reason" } });
  if (a.account_status === undefined) return;
  const states: Record<number, string> = { 2: "disabled by Meta", 3: "unpaid (settle the balance in Ads Manager → Billing)", 7: "under Meta's risk review", 8: "waiting for a payment to settle", 9: "in a grace period for an unpaid balance", 101: "closed" };
  if (a.account_status !== 1) throw new AdsError(`The Meta ad account is ${states[a.account_status] ?? `not active (status ${a.account_status})`}. Fix it in Meta Ads Manager, then try again.`);
  if (a.currency && a.currency !== ctx.biz.currency) throw new AdsError(`The ad account bills in ${a.currency} but this business uses ${ctx.biz.currency}. Use an ad account in ${ctx.biz.currency} so budgets mean the same thing.`);
}

async function chosenVariants(campaignId: string) {
  return db.select().from(schema.adVariants).where(eq(schema.adVariants.campaignId, campaignId)).orderBy(schema.adVariants.label);
}

const saveIds = async (c: Campaign, ids: ExternalIds) => {
  await db.update(schema.adCampaigns).set({ externalIds: ids }).where(eq(schema.adCampaigns.id, c.id));
};

/**
 * Creates the campaign, ad set, creatives and ads on Meta, all PAUSED. Safe to repeat: ids are saved after
 * each step, so a retry after a failure carries on where it stopped. Spends nothing.
 */
export async function prepareOnMeta(campaignId: string) {
  const ctx = await loadCtx(campaignId);
  const variants = await chosenVariants(campaignId);
  ctx.acct = await preflight(ctx, variants);
  const { c, cfg, acct, special } = ctx;
  const ids = { ...idsOf(c) };
  try {
    await checkAdAccount(ctx);
    const aud = await audienceIds(ctx);
    cfg.audienceIds = aud;
    if (!ids.campaignId) {
      const camp = await graph<{ id: string }>(`act_${acct.accountId}/campaigns`, {
        token: acct.token,
        body: {
          name: c.name,
          objective: OBJECTIVES[c.objective]?.meta ?? "OUTCOME_ENGAGEMENT",
          status: "PAUSED",
          buying_type: "AUCTION",
          special_ad_categories: special,
          ...(special.length ? { special_ad_category_country: [ctx.biz.country] } : {}),
          is_adset_budget_sharing_enabled: false,
        },
      });
      ids.campaignId = camp.id;
      await saveIds(c, ids);
    }
    if (!ids.adsetId) {
      const targeting = await buildTargeting(ctx, aud);
      const set = await graph<{ id: string }>(`act_${acct.accountId}/adsets`, { token: acct.token, body: adSetBody(ctx, ids.campaignId, targeting) });
      ids.adsetId = set.id;
      await saveIds(c, ids);
    }
    for (const v of variants) {
      let creativeId = v.externalCreativeId;
      if (!creativeId) {
        let videoId: string | null = null;
        if (v.mediaType === "video" && v.mediaUrl) videoId = (await graph<{ id: string }>(`act_${acct.accountId}/advideos`, { token: acct.token, body: { file_url: v.mediaUrl, name: `${c.name} · ${v.label}` } })).id;
        creativeId = (await graph<{ id: string }>(`act_${acct.accountId}/adcreatives`, { token: acct.token, body: { name: `${c.name} · version ${v.label}`, object_story_spec: storySpec(ctx, v, videoId) } })).id;
        await db.update(schema.adVariants).set({ externalCreativeId: creativeId }).where(eq(schema.adVariants.id, v.id));
      }
      if (!v.externalAdId) {
        const ad = await graph<{ id: string }>(`act_${acct.accountId}/ads`, { token: acct.token, body: { name: `${c.name} · version ${v.label}`, adset_id: ids.adsetId, creative: { creative_id: creativeId }, status: "PAUSED" } });
        await db.update(schema.adVariants).set({ externalAdId: ad.id, status: "paused" }).where(eq(schema.adVariants.id, v.id));
      }
    }
    await db
      .update(schema.adCampaigns)
      .set({ config: cfg, lastError: null, status: c.status === "active" ? "active" : c.status === "paused" ? "paused" : "awaiting_approval" })
      .where(eq(schema.adCampaigns.id, c.id));
    return ids;
  } catch (e) {
    await db.update(schema.adCampaigns).set({ lastError: e instanceof Error ? e.message : String(e), status: c.status === "active" ? "active" : "error" }).where(eq(schema.adCampaigns.id, c.id));
    throw e;
  }
}

async function setStatus(token: string, ids: string[], status: "ACTIVE" | "PAUSED" | "ARCHIVED") {
  for (const id of ids) await graph(id, { token, body: { status } });
}

/**
 * Approve & launch: the only way spending starts. Prepares anything missing (paused), checks the spend cap,
 * then activates the ads, the ad set and, last, the campaign.
 */
export async function launchCampaign(campaignId: string, approvedBy: string) {
  const before = await loadCtx(campaignId);
  if (before.c.status === "active") throw new AdsError("It is already running.");
  await checkSpendCap(before.biz, { campaignId, dailyBudget: before.c.dailyBudget, config: before.cfg });
  const ids = await prepareOnMeta(campaignId);
  const ctx = await loadCtx(campaignId);
  const variants = await chosenVariants(campaignId);
  try {
    await setStatus(ctx.acct.token, [...variants.map((v) => v.externalAdId!).filter(Boolean), ids.adsetId!, ids.campaignId!], "ACTIVE");
  } catch (e) {
    await db.update(schema.adCampaigns).set({ lastError: e instanceof Error ? e.message : String(e), status: "error" }).where(eq(schema.adCampaigns.id, campaignId));
    throw e;
  }
  const cfg = { ...ctx.cfg };
  delete cfg.pendingBudget;
  delete cfg.pendingBy;
  await db.update(schema.adVariants).set({ status: "active" }).where(eq(schema.adVariants.campaignId, campaignId));
  await db
    .update(schema.adCampaigns)
    .set({ status: "active", approvedBy, approvedBudget: ctx.c.dailyBudget, lastError: null, config: cfg })
    .where(eq(schema.adCampaigns.id, campaignId));
  return ids;
}

/** Pause (stops spending at once; can resume) or stop (archived on Meta; can't resume). */
export async function pauseCampaign(campaignId: string, opts: { stop?: boolean; reason?: string } = {}) {
  const ctx = await loadCtx(campaignId);
  const ids = idsOf(ctx.c);
  if (ids.campaignId) {
    try {
      await setStatus(needAccount(ctx.acct).token, [ids.campaignId], opts.stop ? "ARCHIVED" : "PAUSED");
    } catch (e) {
      await db.update(schema.adCampaigns).set({ lastError: e instanceof Error ? e.message : String(e) }).where(eq(schema.adCampaigns.id, campaignId));
      throw e;
    }
  }
  await db.update(schema.adVariants).set({ status: opts.stop ? "ended" : "paused" }).where(and(eq(schema.adVariants.campaignId, campaignId), sql`${schema.adVariants.status} <> 'draft'`));
  await db
    .update(schema.adCampaigns)
    .set({ status: opts.stop ? "ended" : "paused", lastError: opts.reason ?? null })
    .where(eq(schema.adCampaigns.id, campaignId));
}

/** Resume a paused campaign: spending again, so it needs approval rights and passes the cap check. */
export async function resumeCampaign(campaignId: string, approvedBy: string) {
  const ctx = await loadCtx(campaignId);
  if (ctx.c.status !== "paused") throw new AdsError("Only a paused campaign can be resumed.");
  if (!idsOf(ctx.c).campaignId) return launchCampaign(campaignId, approvedBy);
  if (ctx.cfg.endAt && new Date(ctx.cfg.endAt) <= new Date()) throw new AdsError("The end date has passed. Set a later end date first.");
  await checkSpendCap(ctx.biz, { campaignId, dailyBudget: ctx.c.dailyBudget });
  await db.update(schema.adCampaigns).set({ status: "awaiting_approval" }).where(eq(schema.adCampaigns.id, campaignId));
  return launchCampaign(campaignId, approvedBy);
}

/**
 * A new daily budget. Lower (or not above what a person approved): applied straight away. Higher: needs
 * ads.approve, and is checked against the monthly cap; without approval rights it waits as a request.
 */
export async function changeBudget(campaignId: string, dailyBudget: number, by: { userId: string; canApprove: boolean }) {
  const ctx = await loadCtx(campaignId);
  const { c, biz } = ctx;
  if (!Number.isInteger(dailyBudget) || dailyBudget < 100_000) throw new AdsError(`Set a daily budget of at least ${formatMoney(100_000, biz.currency)}.`);
  if (c.status === "ended") throw new AdsError("This campaign was stopped.");
  const launched = !!idsOf(c).adsetId && c.approvedBudget !== null;
  const ceiling = c.approvedBudget ?? 0;
  const increase = launched && dailyBudget > ceiling;
  if (increase && !by.canApprove) {
    await db.update(schema.adCampaigns).set({ config: { ...ctx.cfg, pendingBudget: dailyBudget, pendingBy: by.userId } }).where(eq(schema.adCampaigns.id, c.id));
    return { applied: false as const, pending: true as const };
  }
  if (c.status === "active") await checkSpendCap(biz, { campaignId, dailyBudget });
  const adsetId = idsOf(c).adsetId;
  if (adsetId) {
    try {
      await graph(adsetId, { token: needAccount(ctx.acct).token, body: { daily_budget: dailyBudget } });
    } catch (e) {
      await db.update(schema.adCampaigns).set({ lastError: e instanceof Error ? e.message : String(e) }).where(eq(schema.adCampaigns.id, c.id));
      throw e;
    }
  }
  const cfg = { ...ctx.cfg };
  delete cfg.pendingBudget;
  delete cfg.pendingBy;
  await db
    .update(schema.adCampaigns)
    .set({ dailyBudget, config: cfg, lastError: null, ...(increase ? { approvedBudget: dailyBudget, approvedBy: by.userId } : {}) })
    .where(eq(schema.adCampaigns.id, c.id));
  return { applied: true as const, pending: false as const };
}

// ---------------------------------------------------------------- Conversions API

type Ref = { adId?: string; ctwaClid?: string; sourceType?: string; sourceId?: string; headline?: string };

/** True when an order's attribution says it started from an ad. */
export function fromAd(attribution: unknown) {
  const r = (attribution as { referral?: Ref } | null)?.referral;
  return !!r && (!!r.ctwaClid || !!r.adId || r.sourceType === "ad");
}

/**
 * Reports a paid order that started from an ad to Meta's Conversions API for business messaging, once.
 * event_id is stable per order, so Meta drops duplicates; Seseo also records that it was sent.
 * Sent when the order is fully paid, or at the first payment of an instalment plan.
 */
export async function sendConversion(orderId: string) {
  const [o] = await db.select().from(schema.orders).where(eq(schema.orders.id, orderId));
  if (!o) return { sent: false, why: "no order" };
  const attr = (o.attribution ?? {}) as { referral?: Ref; capiSentAt?: string };
  if (attr.capiSentAt) return { sent: false, why: "already sent" };
  if (!fromAd(attr)) return { sent: false, why: "not from an ad" };
  if (!(o.status === "paid" || (o.schedule.length > 0 && o.paid > 0))) return { sent: false, why: "not paid yet" };
  const [biz] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, o.businessId));
  const acct = await adsAccount(biz);
  if (!acct.datasetId && env.deliveryMode === "live") return { sent: false, why: "no dataset" };
  const ref = attr.referral!;
  const [conv] = o.conversationId ? await db.select().from(schema.conversations).where(eq(schema.conversations.id, o.conversationId)) : [];
  const [ch] = conv ? await db.select().from(schema.channels).where(eq(schema.channels.id, conv.channelId)) : [];
  const [ident] = conv && ch ? await db.select().from(schema.contactIdentities).where(and(eq(schema.contactIdentities.contactId, o.contactId), eq(schema.contactIdentities.channelKind, ch.kind))).limit(1) : [];
  let channel: string;
  let userData: Record<string, string>;
  if (ref.ctwaClid) {
    channel = "whatsapp";
    userData = { whatsapp_business_account_id: String((ch?.config as { wabaId?: string })?.wabaId ?? acct.wabaId), ctwa_clid: ref.ctwaClid };
  } else if (ch?.kind === "messenger" && ident) {
    channel = "messenger";
    userData = { page_id: ch.externalId, page_scoped_user_id: ident.handle };
  } else if (ch?.kind === "instagram" && ident) {
    channel = "instagram";
    userData = { ig_account_id: ch.externalId, ig_sid: ident.handle };
  } else return { sent: false, why: "no click id" };
  const eventId = `purchase-${o.reference}`;
  await graph(`${acct.datasetId || "dataset"}/events`, {
    token: acct.token,
    body: {
      data: [
        {
          event_name: "Purchase",
          event_time: Math.floor(Date.now() / 1000),
          event_id: eventId,
          action_source: "business_messaging",
          messaging_channel: channel,
          user_data: userData,
          custom_data: { currency: o.currency, value: o.total / 100, order_id: o.reference },
        },
      ],
    },
  });
  await db.execute(sql`update orders set attribution = attribution || ${JSON.stringify({ capiSentAt: new Date().toISOString(), capiEventId: eventId })}::jsonb where id = ${o.id}`);
  return { sent: true, eventId };
}

// ---------------------------------------------------------------- saving a new campaign

export async function saveCampaign(input: {
  businessId: string;
  name: string;
  objective: string;
  productId: string | null;
  dailyBudget: number;
  config: AdConfig;
  variants: Array<{ label: string; headline: string; primaryText: string; description: string; cta: string; language: string; mediaUrl: string | null; mediaType: string; origin: string }>;
}) {
  return db.transaction(async (tx) => {
    const segmentId = input.config.audience.kind === "segment" ? (input.config.audience.segmentId ?? null) : null;
    const [c] = await tx
      .insert(schema.adCampaigns)
      .values({
        businessId: input.businessId,
        name: input.name,
        objective: input.objective,
        productId: input.productId,
        segmentId,
        dailyBudget: input.dailyBudget,
        config: input.config,
        creative: { headline: input.variants[0]?.headline, primaryText: input.variants[0]?.primaryText, cta: input.variants[0]?.cta, media: input.variants[0]?.mediaUrl },
        status: "awaiting_approval",
      })
      .returning();
    if (input.variants.length) await tx.insert(schema.adVariants).values(input.variants.map((v) => ({ ...v, businessId: input.businessId, campaignId: c.id })));
    return c;
  });
}

/** Campaigns that need their results pulled (the sweep queues one ads.sync per business every 3 hours). */
export async function businessesToSync() {
  const r = await db.execute<{ business_id: string }>(sql`
    select distinct business_id from ad_campaigns
    where external_ids->>'campaignId' is not null
      and (status in ('active','paused') or (status = 'ended' and coalesce(synced_at, created_at) > now() - interval '8 days'))
      and (synced_at is null or synced_at < now() - interval '3 hours')
    limit 500`);
  return r.rows.map((x) => x.business_id);
}
