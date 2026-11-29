import { createHash } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { chat, llmAvailable, textOf } from "@/lib/ai/llm";
import { platformFetch } from "@/lib/channels/http";
import { env } from "@/lib/env";
import { formatMoney } from "@/lib/money";
import { businessKeys } from "@/lib/sales";
import { segmentContacts } from "@/lib/segments";

/**
 * Ads that close the loop:
 *   1. Audiences from real buyers (hashed phone and email of customers who agreed to marketing).
 *   2. Click-to-WhatsApp / Instagram DM campaigns, drafted by the agent, launched only after a person approves.
 *   3. Every sale that started from an ad is reported back to Meta (Conversions API for business messaging),
 *      so Meta learns who actually pays, not just who clicks.
 */

const graph = (p: string) => `https://graph.facebook.com/${env.graphVersion}/${p}`;
export const sha256 = (v: string) => createHash("sha256").update(v.trim().toLowerCase()).digest("hex");

/** Meta's normalisation: phone as digits with country code, email lower-case trimmed. */
export function hashedIdentifiers(c: { phone: string | null; email: string | null }) {
  return [c.phone ? sha256(c.phone.replace(/\D/g, "")) : "", c.email ? sha256(c.email) : ""];
}

export async function draftCreative(businessId: string, productId: string | null, objective: string) {
  const [biz] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, businessId));
  const [p] = productId ? await db.select().from(schema.products).where(and(eq(schema.products.id, productId), eq(schema.products.businessId, businessId))) : [];
  const fallback = {
    headline: p ? `${p.name} — ${formatMoney(p.price, biz.currency)}` : `Shop ${biz.name}`,
    primaryText: p ? `${p.description.slice(0, 120) || p.name}. Chat with us on WhatsApp to get yours today.` : `Chat with ${biz.name} on WhatsApp. Quick answers, secure payment, fast delivery.`,
    cta: objective === "messages" ? "WHATSAPP_MESSAGE" : "LEARN_MORE",
    media: p?.images[0] ?? null,
  };
  if (!llmAvailable()) return fallback;
  try {
    const r = await chat({
      system: "You write Meta ad copy for Nigerian businesses. Return JSON only: {\"headline\": max 40 chars, \"primaryText\": max 125 chars}. Use only the facts given. No prices unless given.",
      messages: [{ role: "user", content: JSON.stringify({ business: biz.name, industry: biz.industry, product: p ? { name: p.name, price: formatMoney(p.price, biz.currency), description: p.description.slice(0, 400) } : null, objective }) }],
      fast: true,
      maxTokens: 200,
    });
    const j = JSON.parse(textOf(r.content).replace(/^```(json)?|```$/g, ""));
    return { ...fallback, headline: String(j.headline ?? fallback.headline).slice(0, 40), primaryText: String(j.primaryText ?? fallback.primaryText).slice(0, 125) };
  } catch {
    return fallback;
  }
}

/** Approve and launch (or push the audience for) a campaign. Spending never starts without this. */
export async function launchCampaign(campaignId: string, approvedBy: string) {
  const [c] = await db.select().from(schema.adCampaigns).where(eq(schema.adCampaigns.id, campaignId));
  if (!c) throw new Error("Campaign not found");
  const [biz] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, c.businessId));
  const keys = businessKeys(biz);
  const account = keys.metaAdAccountId;
  const token = keys.metaAdsToken;
  if (!account || !token) {
    if (env.deliveryMode !== "dry-run") throw new Error("Connect the Meta ad account under Ads → Settings first.");
  }
  const auth = { authorization: `Bearer ${token ?? ""}` };
  const ids: Record<string, string> = {};
  if (c.segmentId) {
    const people = (await segmentContacts(c.businessId, c.segmentId)).filter((p) => p.marketingConsent === true);
    const aud = await platformFetch<{ id: string }>(graph(`act_${account}/customaudiences`), {
      body: { name: `Seseo · ${c.name}`, subtype: "CUSTOM", customer_file_source: "USER_PROVIDED_ONLY", description: "Customers who agreed to marketing, from Seseo" },
      headers: auth,
    });
    ids.audienceId = aud.id;
    for (let i = 0; i < people.length; i += 5000) {
      await platformFetch(graph(`${aud.id}/users`), {
        body: { payload: { schema: ["PHONE", "EMAIL"], data: people.slice(i, i + 5000).map(hashedIdentifiers) } },
        headers: auth,
      });
    }
  }
  const camp = await platformFetch<{ id: string }>(graph(`act_${account}/campaigns`), {
    body: { name: c.name, objective: c.objective === "traffic" ? "OUTCOME_TRAFFIC" : "OUTCOME_ENGAGEMENT", status: "PAUSED", special_ad_categories: [] },
    headers: auth,
  });
  ids.campaignId = camp.id;
  const adset = await platformFetch<{ id: string }>(graph(`act_${account}/adsets`), {
    body: {
      name: `${c.name} · ad set`,
      campaign_id: camp.id,
      daily_budget: Math.round(c.dailyBudget / 100), // Meta takes the account currency's main unit for NGN
      billing_event: "IMPRESSIONS",
      optimization_goal: c.objective === "messages" ? "CONVERSATIONS" : "LINK_CLICKS",
      destination_type: c.objective === "messages" ? "WHATSAPP" : undefined,
      targeting: ids.audienceId ? { custom_audiences: [{ id: ids.audienceId }], geo_locations: { countries: [biz.country] } } : { geo_locations: { countries: [biz.country] } },
      status: "PAUSED",
    },
    headers: auth,
  });
  ids.adsetId = adset.id;
  await platformFetch(graph(camp.id), { body: { status: "ACTIVE" }, headers: auth });
  await db.update(schema.adCampaigns).set({ status: "active", approvedBy, externalIds: ids }).where(eq(schema.adCampaigns.id, c.id));
  return ids;
}

/** Reports a paid order that started from a Click-to-WhatsApp ad. */
export async function sendConversion(orderId: string) {
  const [o] = await db.select().from(schema.orders).where(eq(schema.orders.id, orderId));
  if (!o) return;
  const [biz] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, o.businessId));
  const keys = businessKeys(biz);
  const clid = (o.attribution as { referral?: { ctwaClid?: string } }).referral?.ctwaClid;
  if (!clid || (!keys.metaDatasetId && env.deliveryMode === "live")) return;
  const [wa] = await db.select().from(schema.channels).where(and(eq(schema.channels.businessId, o.businessId), eq(schema.channels.kind, "whatsapp"))).limit(1);
  await platformFetch(graph(`${keys.metaDatasetId ?? "dataset"}/events`), {
    body: {
      data: [
        {
          event_name: "Purchase",
          event_time: Math.floor(Date.now() / 1000),
          action_source: "business_messaging",
          messaging_channel: "whatsapp",
          event_id: o.reference,
          user_data: { whatsapp_business_account_id: String((wa?.config as { wabaId?: string })?.wabaId ?? ""), ctwa_clid: clid },
          custom_data: { currency: o.currency, value: o.total / 100 },
        },
      ],
    },
    headers: { authorization: `Bearer ${keys.metaAdsToken ?? ""}` },
  });
  // Count the sale against the campaign that brought it, where we can tell.
  await db.execute(sql`
    update ad_campaigns set stats = jsonb_set(jsonb_set(stats, '{orders}', to_jsonb(coalesce((stats->>'orders')::int,0) + 1)), '{revenue}', to_jsonb(coalesce((stats->>'revenue')::bigint,0) + ${o.total}))
    where business_id = ${o.businessId} and status = 'active' and external_ids->>'campaignId' is not null
      and ${(o.attribution as { referral?: { adId?: string } }).referral?.adId ?? ""} <> ''`);
}
