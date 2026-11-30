import { createHash, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { db, pool, schema } from "@/db";
import { changeBudget, launchCampaign, monthSpend, pauseCampaign, prepareOnMeta, saveCampaign, sendConversion, type AdConfig } from "@/lib/ads";
import { briefFigures } from "@/lib/brief";
import { businessesToSync } from "@/lib/ads";
import { ensureLookalike } from "@/lib/meta-ads/audiences";
import { syncAds } from "@/lib/meta-ads/insights";
import { createAccount } from "@/lib/onboarding";
import { markPaid } from "@/lib/sales";
import { seal } from "@/lib/secret-box";
import { addDays, localDay } from "@/lib/time";

const hex = (s: string) => createHash("sha256").update(s).digest("hex");

type Call = { method: string; path: string; query: URLSearchParams; body: Record<string, unknown> };

/** A stand-in for Meta's Marketing API: records every call and answers like Graph v23.0. */
function meta(opts: { fail?: (c: Call) => Response | null; insights?: unknown[] } = {}) {
  const calls: Call[] = [];
  let n = 0;
  vi.stubEnv("SESEO_DELIVERY", "live");
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const u = new URL(url);
    const c: Call = { method: init.method ?? "GET", path: u.pathname.replace(/^\/v23\.0\//, ""), query: u.searchParams, body: init.body ? JSON.parse(String(init.body)) : {} };
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer ADS_TOKEN");
    calls.push(c);
    const failed = opts.fail?.(c);
    if (failed) return failed;
    const p = c.path;
    if (c.method === "GET" && p === "act_111") return Response.json({ id: "act_111", account_status: 1, currency: "NGN" });
    if (p === "search") return Response.json({ data: [{ key: `K-${c.query.get("q")}`, name: c.query.get("q"), country_code: "NG", id: `I-${c.query.get("q")}` }] });
    if (p === "act_111/insights") return Response.json({ data: opts.insights ?? [], paging: {} });
    if (p.endsWith("/users") || p.endsWith("/usersreplace")) return Response.json({ audience_id: p.split("/")[0], num_received: (c.body.payload as { data: unknown[] }).data.length });
    if (p === "act_111/customaudiences") return Response.json({ id: `AUD${++n}` });
    if (p === "act_111/campaigns") return Response.json({ id: `CMP${++n}` });
    if (p === "act_111/adsets") return Response.json({ id: `SET${++n}` });
    if (p === "act_111/adcreatives") return Response.json({ id: `CR${++n}` });
    if (p === "act_111/ads") return Response.json({ id: `AD${++n}` });
    if (p === "act_111/advideos") return Response.json({ id: `VID${++n}` });
    if (p === "999/events") return Response.json({ events_received: 1 });
    if (c.method === "POST") return Response.json({ success: true });
    return new Response("{}", { status: 404 });
  });
  return calls;
}

const KEYS = { metaAdsToken: "ADS_TOKEN", metaAdAccountId: "111", metaDatasetId: "999", metaPageId: "555", whatsappNumber: "+2348000000001" };
let biz: typeof schema.businesses.$inferSelect;
let productId: string;
let segmentId: string;
let wa: typeof schema.channels.$inferSelect;
const CFG: AdConfig = { destination: "whatsapp", audience: { kind: "everyone" }, ageMin: 25, ageMax: 55, states: ["Lagos"], gender: "all" };

async function newBiz(industry: string, keys: Record<string, string> = KEYS) {
  const a = await createAccount({ name: "O", email: `${randomUUID()}@example.com`, passwordHash: "x", businessName: `Ads ${industry}`, industry });
  const [b] = await db.update(schema.businesses).set({ secrets: seal(JSON.stringify(keys)), briefTo: { email: "owner@example.com" } }).where(eq(schema.businesses.id, a.business.id)).returning();
  return b;
}

const variant = (label: string, headline: string) => ({ label, headline, primaryText: "Chat with us on WhatsApp to order.", description: "Quick replies", cta: "WHATSAPP_MESSAGE", language: "en", mediaUrl: "https://cdn.example/gs3.jpg", mediaType: "image", origin: "ai" });

async function campaign(values: { config?: AdConfig; dailyBudget?: number; objective?: string; businessId?: string; variants?: ReturnType<typeof variant>[] } = {}) {
  return saveCampaign({
    businessId: values.businessId ?? biz.id,
    name: `GS3 test drives ${randomUUID().slice(0, 4)}`,
    objective: values.objective ?? "messages",
    productId,
    dailyBudget: values.dailyBudget ?? 500_000, // ₦5,000
    config: values.config ?? CFG,
    variants: values.variants ?? [variant("A", "Test-drive the GS3"), variant("B", "The GS3 is here")],
  });
}
const reread = async (id: string) => (await db.select().from(schema.adCampaigns).where(eq(schema.adCampaigns.id, id)))[0];

beforeAll(async () => {
  biz = await newBiz("automotive");
  [wa] = await db.insert(schema.channels).values({ businessId: biz.id, kind: "whatsapp", name: "WA", externalId: `WA${randomUUID().slice(0, 8)}`, config: { wabaId: "WABA1" } }).returning();
  const [p] = await db.insert(schema.products).values({ businessId: biz.id, name: "GS3 Emzoom", price: 2_500_000_000, images: ["https://cdn.example/gs3.jpg"] }).returning();
  productId = p.id;
  await db.insert(schema.contacts).values([
    { businessId: biz.id, name: "Chidi Okafor", phone: "+2348031110001", email: "chidi@example.com", stage: "customer", lifetimeValue: 1_000_000, marketingConsent: true, city: "Lagos" },
    { businessId: biz.id, name: "Ada Obi", phone: "+2348031110002", stage: "customer", lifetimeValue: 500_000, marketingConsent: true },
    { businessId: biz.id, name: "No Consent", phone: "+2348031110003", stage: "customer", lifetimeValue: 900_000, marketingConsent: false },
    { businessId: biz.id, name: "Never Asked", phone: "+2348031110004", stage: "customer", lifetimeValue: 900_000, marketingConsent: null },
    { businessId: biz.id, name: "Lead Only", phone: "+2348031110005", stage: "lead", marketingConsent: true },
  ]);
  const [s] = await db.insert(schema.segments).values({ businessId: biz.id, name: "Customers", rule: { stage: ["customer"] } }).returning();
  segmentId = s.id;
});
beforeEach(() => vi.unstubAllEnvs());
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
afterAll(() => pool.end());

describe("launching a Click-to-WhatsApp campaign", () => {
  it("saving a draft spends nothing and calls Meta not at all", async () => {
    const calls = meta();
    const c = await campaign();
    expect(c.status).toBe("awaiting_approval");
    expect(calls).toHaveLength(0);
  });

  it("creates everything PAUSED, then activates ads, ad set and campaign last, only on approval", async () => {
    const calls = meta();
    const c = await campaign({ config: { ...CFG, audience: { kind: "segment", segmentId }, interests: ["Cars"] } });
    await launchCampaign(c.id, "user-1");
    const posts = calls.filter((x) => x.method === "POST").map((x) => x.path);
    // Order: audience, campaign, ad set, creative+ad per version, then switch on (ads, ad set, campaign).
    expect(posts.slice(0, 4)).toEqual(["act_111/customaudiences", expect.stringMatching(/^AUD\d+\/users$/), "act_111/campaigns", "act_111/adsets"]);
    expect(posts.slice(4, 8)).toEqual(["act_111/adcreatives", "act_111/ads", "act_111/adcreatives", "act_111/ads"]);
    const activations = calls.filter((x) => x.body.status === "ACTIVE").map((x) => x.path);
    expect(activations).toHaveLength(4);
    expect(activations[2]).toMatch(/^SET/);
    expect(activations[3]).toMatch(/^CMP/); // the campaign goes live last
    expect(calls.findIndex((x) => x.body.status === "ACTIVE")).toBeGreaterThan(calls.map((x) => x.path).lastIndexOf("act_111/ads"));

    const camp = calls.find((x) => x.path === "act_111/campaigns")!.body;
    expect(camp).toMatchObject({ objective: "OUTCOME_ENGAGEMENT", status: "PAUSED", special_ad_categories: [] });
    const set = calls.find((x) => x.path === "act_111/adsets")!.body as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(set).toMatchObject({ status: "PAUSED", daily_budget: 500_000, optimization_goal: "CONVERSATIONS", destination_type: "WHATSAPP", billing_event: "IMPRESSIONS", promoted_object: { page_id: "555", whatsapp_phone_number: "+2348000000001" } });
    expect(set.targeting).toMatchObject({ geo_locations: { regions: [{ key: "K-Lagos" }] }, age_min: 25, age_max: 55, custom_audiences: [{ id: expect.stringMatching(/^AUD/) }], flexible_spec: [{ interests: [{ id: "I-Cars", name: "Cars" }] }] });
    expect(set.targeting.genders).toBeUndefined();
    const cr = calls.find((x) => x.path === "act_111/adcreatives")!.body as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(cr.object_story_spec).toMatchObject({ page_id: "555", link_data: { name: "Test-drive the GS3", picture: "https://cdn.example/gs3.jpg", call_to_action: { type: "WHATSAPP_MESSAGE", value: { app_destination: "WHATSAPP" } } } });
    expect(calls.filter((x) => x.path === "act_111/ads").every((x) => x.body.status === "PAUSED")).toBe(true);

    const after = await reread(c.id);
    expect(after).toMatchObject({ status: "active", approvedBy: "user-1", approvedBudget: 500_000, lastError: null });
    const vs = await db.select().from(schema.adVariants).where(eq(schema.adVariants.campaignId, c.id));
    expect(vs.every((v) => v.externalAdId && v.externalCreativeId && v.status === "active")).toBe(true);
  });

  it("uploads only customers who agreed to marketing, hashed, in one session", async () => {
    const calls = meta();
    const c = await campaign({ config: { ...CFG, audience: { kind: "segment", segmentId } } });
    // A fresh audience row for this test: force a new upload.
    await db.delete(schema.adAudiences).where(eq(schema.adAudiences.businessId, biz.id));
    await prepareOnMeta(c.id);
    const up = calls.find((x) => x.path.endsWith("/users"))!;
    const payload = up.body.payload as { schema: string[]; data: string[][] };
    expect(payload.schema).toEqual(["PHONE", "EMAIL", "FN", "LN", "CT", "COUNTRY"]);
    const phones = payload.data.map((r) => r[0]);
    expect(phones.sort()).toEqual([hex("2348031110001"), hex("2348031110002")].sort());
    expect(phones).not.toContain(hex("2348031110003")); // said no
    expect(phones).not.toContain(hex("2348031110004")); // never asked
    expect(JSON.stringify(up.body)).not.toContain("803111");
    expect(up.body.session).toMatchObject({ batch_seq: 1, last_batch_flag: true, estimated_num_total: 2 });
    const [aud] = await db.select().from(schema.adAudiences).where(and(eq(schema.adAudiences.businessId, biz.id), eq(schema.adAudiences.sourceKey, `segment:${segmentId}`)));
    expect(aud).toMatchObject({ uploaded: 2, status: "ready" });
    expect(calls.some((x) => x.body.status === "ACTIVE")).toBe(false); // preparing never switches anything on
  });

  it("leaves existing buyers out of acquisition campaigns", async () => {
    const calls = meta();
    const c = await campaign({ config: { ...CFG, states: [], excludeBuyers: true } });
    await prepareOnMeta(c.id);
    const t = (calls.find((x) => x.path === "act_111/adsets")!.body as { targeting: Record<string, unknown> }).targeting;
    expect(t.geo_locations).toEqual({ countries: ["NG"] });
    expect(t.excluded_custom_audiences).toEqual([{ id: expect.stringMatching(/^AUD/) }]);
  });

  it("needs 100 consenting buyers for a lookalike", async () => {
    meta();
    await expect(ensureLookalike(biz, 2)).rejects.toThrow(/at least 100 buyers/);
  });

  it("refuses to launch without a Facebook Page or WhatsApp number", async () => {
    const calls = meta();
    const lonely = await newBiz("fashion", { metaAdsToken: "ADS_TOKEN", metaAdAccountId: "111" });
    await db.insert(schema.products).values({ businessId: lonely.id, name: "Adire", price: 2_500_000 });
    const c = await campaign({ businessId: lonely.id });
    await expect(launchCampaign(c.id, "u")).rejects.toThrow(/Connect your Facebook Page/);
    await db.update(schema.businesses).set({ secrets: seal(JSON.stringify({ metaAdsToken: "ADS_TOKEN", metaAdAccountId: "111", metaPageId: "777" })) }).where(eq(schema.businesses.id, lonely.id));
    await expect(launchCampaign(c.id, "u")).rejects.toThrow(/WhatsApp number/);
    expect(calls).toHaveLength(0);
    expect((await reread(c.id)).status).toBe("awaiting_approval");
  });

  it("uses Meta's housing category for real estate and drops the targeting Meta forbids", async () => {
    const calls = meta();
    const homes = await newBiz("real_estate");
    const c = await campaign({ businessId: homes.id, config: { ...CFG, gender: "women", ageMin: 30, interests: ["Real estate"], excludeBuyers: true } });
    await prepareOnMeta(c.id);
    const camp = calls.find((x) => x.path === "act_111/campaigns")!.body;
    expect(camp).toMatchObject({ special_ad_categories: ["HOUSING"], special_ad_category_country: ["NG"] });
    const t = (calls.find((x) => x.path === "act_111/adsets")!.body as { targeting: Record<string, unknown> }).targeting;
    expect(t).toMatchObject({ age_min: 18, age_max: 65 });
    expect(t.genders).toBeUndefined();
    expect(t.flexible_spec).toBeUndefined();
    expect(t.excluded_custom_audiences).toBeUndefined();
    const c2 = await campaign({ businessId: homes.id, config: { ...CFG, audience: { kind: "lookalike", lookalikePercent: 1 } } });
    await expect(prepareOnMeta(c2.id)).rejects.toThrow(/lookalike audiences for housing or credit/);
  });
});

describe("guardrails", () => {
  it("refuses a launch that would go over the monthly spend cap", async () => {
    const capped = await newBiz("automotive");
    await db.insert(schema.channels).values({ businessId: capped.id, kind: "whatsapp", name: "WA", externalId: `WA${randomUUID().slice(0, 8)}`, config: {} });
    await db.update(schema.businesses).set({ adSpendCap: 2_000_000 }).where(eq(schema.businesses.id, capped.id)); // ₦20,000 a month
    const c = await campaign({ businessId: capped.id, dailyBudget: 500_000 });
    // ₦16,000 already spent this month; ₦5,000 a day more goes over ₦20,000 even on the last day.
    await db.insert(schema.adInsights).values({ businessId: capped.id, campaignId: c.id, adId: "x", day: localDay(new Date(), "Africa/Lagos"), spend: 1_600_000 });
    const calls = meta();
    await expect(launchCampaign(c.id, "u")).rejects.toThrow(/above your monthly cap of ₦20,000/);
    expect(calls).toHaveLength(0);
    const [b] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, capped.id));
    const m = await monthSpend(b, { campaignId: c.id, dailyBudget: 500_000 });
    expect(m.spent).toBe(1_600_000);
    expect(m.projected).toBeGreaterThan(2_000_000);
  });

  it("a budget increase above what was approved waits for approval; a decrease applies at once", async () => {
    const calls = meta();
    const c = await campaign();
    await launchCampaign(c.id, "owner");
    const setId = ((await reread(c.id)).externalIds as { adsetId: string }).adsetId;
    calls.length = 0;
    // A manager (no ads.approve) asks for more.
    const r = await changeBudget(c.id, 1_000_000, { userId: "manager", canApprove: false });
    expect(r).toMatchObject({ applied: false, pending: true });
    expect(calls).toHaveLength(0);
    expect(await reread(c.id)).toMatchObject({ dailyBudget: 500_000, config: expect.objectContaining({ pendingBudget: 1_000_000 }) });
    // Lowering needs no approval.
    await changeBudget(c.id, 300_000, { userId: "manager", canApprove: false });
    expect(calls.at(-1)).toMatchObject({ path: setId, body: { daily_budget: 300_000 } });
    // Back up to the approved amount is fine; above it with approval rights goes through.
    await changeBudget(c.id, 500_000, { userId: "manager", canApprove: false });
    expect((await reread(c.id)).dailyBudget).toBe(500_000);
    await changeBudget(c.id, 800_000, { userId: "owner", canApprove: true });
    expect(await reread(c.id)).toMatchObject({ dailyBudget: 800_000, approvedBudget: 800_000 });
    expect(calls.at(-1)).toMatchObject({ path: setId, body: { daily_budget: 800_000 } });
  });

  it("pause and stop switch the campaign off on Meta", async () => {
    const calls = meta();
    const c = await campaign();
    await launchCampaign(c.id, "owner");
    const id = ((await reread(c.id)).externalIds as { campaignId: string }).campaignId;
    await pauseCampaign(c.id);
    expect(calls.at(-1)).toMatchObject({ path: id, body: { status: "PAUSED" } });
    expect((await reread(c.id)).status).toBe("paused");
    await pauseCampaign(c.id, { stop: true });
    expect(calls.at(-1)).toMatchObject({ path: id, body: { status: "ARCHIVED" } });
    expect((await reread(c.id)).status).toBe("ended");
  });

  it("shows Meta's own explanation when it refuses, and a retry carries on where it stopped", async () => {
    let refuse = true;
    const calls = meta({
      fail: (x) =>
        refuse && x.path === "act_111/adsets"
          ? Response.json({ error: { message: "Invalid parameter", type: "OAuthException", code: 100, error_subcode: 1885272, error_user_title: "Budget too low", error_user_msg: "The daily budget must be at least ₦1,000.", fbtrace_id: "abc" } }, { status: 400 })
          : null,
    });
    const c = await campaign();
    await expect(launchCampaign(c.id, "owner")).rejects.toThrow("Meta refused the request. Budget too low: The daily budget must be at least ₦1,000. (Meta error 100/1885272)");
    const failed = await reread(c.id);
    expect(failed.status).toBe("error");
    expect(failed.lastError).toMatch(/Budget too low/);
    expect(calls.some((x) => x.body.status === "ACTIVE")).toBe(false);
    refuse = false;
    await launchCampaign(c.id, "owner");
    expect(calls.filter((x) => x.path === "act_111/campaigns")).toHaveLength(1); // not created twice
    expect((await reread(c.id)).status).toBe("active");
  });

  it("explains an expired token", async () => {
    meta({ fail: (x) => (x.method === "GET" ? Response.json({ error: { message: "Error validating access token: Session has expired", type: "OAuthException", code: 190 } }, { status: 400 }) : null) });
    const c = await campaign();
    await expect(launchCampaign(c.id, "owner")).rejects.toThrow(/no longer accepts the ads access token/);
  });
});

describe("results and attribution", () => {
  it("syncs daily insights, traces paid orders to the ad and computes ROAS", async () => {
    const calls = meta();
    const c = await campaign();
    await launchCampaign(c.id, "owner");
    const [vA, vB] = await db.select().from(schema.adVariants).where(eq(schema.adVariants.campaignId, c.id)).orderBy(schema.adVariants.label);
    const metaCampaign = ((await reread(c.id)).externalIds as { campaignId: string }).campaignId;
    const today = localDay(new Date(), biz.timezone);
    const y = addDays(today, -1);
    const insights = [
      { campaign_id: metaCampaign, ad_id: vA.externalAdId, date_start: y, spend: "3000.00", impressions: "10000", reach: "8000", clicks: "200", ctr: "2", cpm: "300", actions: [{ action_type: "onsite_conversion.messaging_conversation_started_7d", value: "12" }] },
      { campaign_id: metaCampaign, ad_id: vB.externalAdId, date_start: y, spend: "2000.00", impressions: "8000", reach: "7000", clicks: "80", ctr: "1", cpm: "250", actions: [{ action_type: "onsite_conversion.messaging_conversation_started_7d", value: "3" }] },
      { campaign_id: "someone-elses", ad_id: "zzz", date_start: y, spend: "999" },
    ];
    // A customer who came from ad A and paid ₦25,000 (of a ₦30,000 order) yesterday.
    const [contact] = await db.insert(schema.contacts).values({ businessId: biz.id, name: "From Ad", phone: "+2348039990001", source: { referral: { adId: vA.externalAdId, sourceType: "ad" } } }).returning();
    const [conv] = await db.insert(schema.conversations).values({ businessId: biz.id, contactId: contact.id, channelId: wa.id, referral: { adId: vA.externalAdId, sourceType: "ad", ctwaClid: "CLID-1", headline: "Test-drive the GS3" } }).returning();
    const [order] = await db
      .insert(schema.orders)
      .values({ businessId: biz.id, reference: `SO-T-${randomUUID().slice(0, 6)}`, contactId: contact.id, conversationId: conv.id, items: [], subtotal: 3_000_000, total: 3_000_000, paid: 2_500_000, status: "part_paid", attribution: { referral: conv.referral } })
      .returning();
    const paidAt = new Date(Date.now() - 86400_000);
    await db.insert(schema.payments).values({ businessId: biz.id, orderId: order.id, contactId: contact.id, provider: "paystack", reference: `P-${randomUUID()}`, amount: 2_500_000, status: "paid", paidAt });
    // An order from a chat that didn't come from an ad is not counted.
    const [other] = await db.insert(schema.contacts).values({ businessId: biz.id, name: "Walk-in" }).returning();
    const [o2] = await db.insert(schema.orders).values({ businessId: biz.id, reference: `SO-T-${randomUUID().slice(0, 6)}`, contactId: other.id, items: [], subtotal: 9_000_000, total: 9_000_000, paid: 9_000_000, status: "paid" }).returning();
    await db.insert(schema.payments).values({ businessId: biz.id, orderId: o2.id, contactId: other.id, provider: "paystack", reference: `P-${randomUUID()}`, amount: 9_000_000, status: "paid", paidAt });

    expect(await businessesToSync()).toContain(biz.id);
    vi.unstubAllGlobals();
    const calls2 = meta({ insights });
    const r = await syncAds(biz.id);
    expect(r.rows).toBe(2);
    const q = calls2.find((x) => x.path === "act_111/insights")!.query;
    expect(q.get("level")).toBe("ad");
    expect(q.get("time_increment")).toBe("1");
    expect(q.get("fields")).toContain("actions");
    expect(JSON.parse(q.get("filtering")!)[0]).toMatchObject({ field: "campaign.id", operator: "IN" });
    const rows = await db.select().from(schema.adInsights).where(eq(schema.adInsights.campaignId, c.id));
    expect(rows.find((x) => x.adId === vA.externalAdId)).toMatchObject({ spend: 300_000, impressions: 10000, clicks: 200, ctrBp: 200, cpm: 30_000, conversations: 12, day: y });
    const stats = (await reread(c.id)).stats as Record<string, number>;
    expect(stats).toMatchObject({ spend: 500_000, conversations: 15, orders: 1, revenue: 2_500_000, chatsSeen: 1 });
    expect(stats.revenue / stats.spend).toBe(5); // ROAS 5×
    expect(await businessesToSync()).not.toContain(biz.id); // next sync in 3 hours

    // Re-reading a restated day overwrites rather than adds.
    vi.unstubAllGlobals();
    meta({ insights: [{ ...insights[0], spend: "3500.00" }] });
    await syncAds(biz.id);
    const again = await db.select().from(schema.adInsights).where(and(eq(schema.adInsights.campaignId, c.id), eq(schema.adInsights.adId, vA.externalAdId!)));
    expect(again).toHaveLength(1);
    expect(again[0].spend).toBe(350_000);

    // The morning brief uses yesterday's insights and attributed paid sales.
    const f = await briefFigures(biz.id);
    expect(f.day).toBe(y);
    expect(f.adSpend).toBe(550_000);
    expect(f.adConversations).toBe(15);
    expect(f.adRevenue).toBe(2_500_000);
    expect(f.adOrders).toBe(1);
    expect(calls.length).toBeGreaterThan(0);
  });

  it("pauses everything and tells the owner when the month's spend reaches the cap", async () => {
    const capped = await newBiz("automotive");
    await db.insert(schema.channels).values({ businessId: capped.id, kind: "whatsapp", name: "WA", externalId: `WA${randomUUID().slice(0, 8)}`, config: {} });
    await db.insert(schema.products).values({ businessId: capped.id, name: "Car", price: 100_000_000 });
    const calls = meta();
    const c = await campaign({ businessId: capped.id });
    await launchCampaign(c.id, "owner");
    await db.update(schema.businesses).set({ adSpendCap: 1_000_000 }).where(eq(schema.businesses.id, capped.id));
    const metaId = ((await reread(c.id)).externalIds as { campaignId: string }).campaignId;
    const [v] = await db.select().from(schema.adVariants).where(eq(schema.adVariants.campaignId, c.id));
    vi.unstubAllGlobals();
    const calls2 = meta({ insights: [{ campaign_id: metaId, ad_id: v.externalAdId, date_start: localDay(new Date(), "Africa/Lagos"), spend: "10000.00" }] });
    await syncAds(capped.id);
    expect(calls2.some((x) => x.path === metaId && x.body.status === "PAUSED")).toBe(true);
    const after = await reread(c.id);
    expect(after.status).toBe("paused");
    expect(after.lastError).toMatch(/reached the ₦10,000 cap/);
    expect(calls.length).toBeGreaterThan(0);
  });
});

describe("Conversions API", () => {
  async function adOrder(referral: Record<string, unknown>, channelId = wa.id) {
    const [contact] = await db.insert(schema.contacts).values({ businessId: biz.id, name: "Buyer", phone: `+234803${Math.floor(Math.random() * 1e7)}` }).returning();
    await db.insert(schema.contactIdentities).values({ businessId: biz.id, contactId: contact.id, channelKind: channelId === wa.id ? "whatsapp" : "messenger", handle: `PSID${randomUUID().slice(0, 6)}` });
    const [conv] = await db.insert(schema.conversations).values({ businessId: biz.id, contactId: contact.id, channelId, referral }).returning();
    const [order] = await db
      .insert(schema.orders)
      .values({ businessId: biz.id, reference: `SO-C-${randomUUID().slice(0, 6)}`, contactId: contact.id, conversationId: conv.id, items: [], subtotal: 4_500_000, total: 4_500_000, attribution: { referral } })
      .returning();
    const [pay] = await db.insert(schema.payments).values({ businessId: biz.id, orderId: order.id, contactId: contact.id, provider: "paystack", reference: `P-${randomUUID()}`, amount: 4_500_000 }).returning();
    return { order, pay };
  }

  it("queues a Purchase for every paid order from an ad and sends it once, with an event_id", async () => {
    const { order, pay } = await adOrder({ adId: "AD-X", sourceType: "ad", ctwaClid: "CLID-42" });
    await markPaid(pay.reference, { confirmedBy: "paystack" });
    const [job] = await db.select().from(schema.jobs).where(and(eq(schema.jobs.kind, "conversion.send"), eq(schema.jobs.dedupeKey, `capi:${order.id}`)));
    expect(job).toBeTruthy();
    const calls = meta();
    expect(await sendConversion(order.id)).toMatchObject({ sent: true, eventId: `purchase-${order.reference}` });
    const ev = calls.find((x) => x.path === "999/events")!.body as { data: Array<Record<string, any>> }; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(ev.data[0]).toMatchObject({
      event_name: "Purchase",
      event_id: `purchase-${order.reference}`,
      action_source: "business_messaging",
      messaging_channel: "whatsapp",
      user_data: { whatsapp_business_account_id: "WABA1", ctwa_clid: "CLID-42" },
      custom_data: { currency: "NGN", value: 45_000 },
    });
    expect(await sendConversion(order.id)).toMatchObject({ sent: false, why: "already sent" });
    expect(calls.filter((x) => x.path === "999/events")).toHaveLength(1);
  });

  it("reports Messenger ad sales with the page-scoped id, and skips orders not from ads", async () => {
    const [fb] = await db.insert(schema.channels).values({ businessId: biz.id, kind: "messenger", name: "FB", externalId: `PG${randomUUID().slice(0, 6)}` }).returning();
    const { order, pay } = await adOrder({ adId: "AD-FB", sourceType: "ads" }, fb.id);
    await markPaid(pay.reference, { confirmedBy: "paystack" });
    const calls = meta();
    await sendConversion(order.id);
    const ev = calls.find((x) => x.path === "999/events")!.body as { data: Array<Record<string, any>> }; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(ev.data[0]).toMatchObject({ messaging_channel: "messenger", user_data: { page_id: fb.externalId, page_scoped_user_id: expect.stringMatching(/^PSID/) } });

    const plain = await adOrder({});
    await db.update(schema.orders).set({ attribution: {} }).where(eq(schema.orders.id, plain.order.id));
    await markPaid(plain.pay.reference, { confirmedBy: "paystack" });
    expect(await db.select().from(schema.jobs).where(eq(schema.jobs.dedupeKey, `capi:${plain.order.id}`))).toHaveLength(0);
  });
});
