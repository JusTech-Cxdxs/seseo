import { and, desc, eq, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { chat, llmAvailable, textOf } from "@/lib/ai/llm";
import { formatMoney } from "@/lib/money";

/**
 * Ad copy. The agent drafts three versions (different angles) from the catalogue and from what has been
 * selling; a person picks and edits them. Prices are never invented: any amount in the copy must be a real
 * catalogue price, checked outside the model.
 */

export type Destination = "whatsapp" | "messenger" | "instagram" | "website";
export type AdLanguage = "en" | "pcm";

export type VariantDraft = {
  label: string;
  headline: string;
  primaryText: string;
  description: string;
  cta: string;
  language: AdLanguage;
  mediaUrl: string | null;
  mediaType: "image" | "video";
  origin: "ai" | "human";
};

export const LIMITS = { headline: 40, primaryText: 500, description: 30 } as const;

/** Buttons Meta allows for each place the ad sends people. */
export const CTAS: Record<Destination, Array<{ value: string; label: string }>> = {
  whatsapp: [{ value: "WHATSAPP_MESSAGE", label: "Send WhatsApp message" }],
  messenger: [{ value: "MESSAGE_PAGE", label: "Send message" }],
  instagram: [{ value: "INSTAGRAM_MESSAGE", label: "Send Instagram message" }],
  website: [
    { value: "SHOP_NOW", label: "Shop now" },
    { value: "LEARN_MORE", label: "Learn more" },
    { value: "ORDER_NOW", label: "Order now" },
    { value: "BOOK_TRAVEL", label: "Book now" },
  ],
};

const isVideo = (url: string) => /\.(mp4|mov|m4v|webm)(\?|$)/i.test(url);

/**
 * Money amounts written in the text, in minor units. Counts ₦25,000 / NGN 25000 / 25k naira / N2.5m; a bare
 * "N" needs thousands (N25,000, N25000, N25k) so model names like "N55" are not read as prices.
 */
export function priceMentions(text: string): number[] {
  const out: number[] = [];
  const scale = (n: string, suf?: string) => {
    const v = Number(n.replace(/,/g, ""));
    const m = !suf ? 1 : /^k/i.test(suf) ? 1000 : /^(m|million)/i.test(suf) ? 1_000_000 : /^(b|billion)/i.test(suf) ? 1_000_000_000 : 1;
    return Math.round(v * m * 100);
  };
  const re = /(₦|NGN\s?|\bN(?=\d))\s?(\d[\d,]*(?:\.\d+)?)\s?(k\b|m\b|million\b|b\b|billion\b)?|(\d[\d,]*(?:\.\d+)?)\s?(k|m|million|b|billion)?\s?naira/gi;
  for (const m of text.matchAll(re)) {
    if (m[2] !== undefined) {
      const bareN = /^N$/i.test(m[1].trim());
      if (bareN && !m[3] && !/,/.test(m[2]) && m[2].replace(/\D/g, "").length < 4) continue;
      out.push(scale(m[2], m[3]));
    } else if (m[4] !== undefined) out.push(scale(m[4], m[5]));
  }
  return out;
}

/** Amounts in the text that are not one of the allowed catalogue prices. */
export function inventedPrices(text: string, allowed: number[]) {
  return priceMentions(text).filter((p) => !allowed.some((a) => Math.abs(a - p) <= 100)); // within ₦1 for rounding
}

/** A person's (or the model's) variant, checked. Returns the problem in plain words, or null. */
export function variantProblem(v: Partial<VariantDraft>, destination: Destination, allowedPrices: number[], currency = "NGN") {
  if (!v.headline?.trim()) return "Every version needs a headline.";
  if (v.headline.length > LIMITS.headline) return `Keep the headline to ${LIMITS.headline} characters ("${v.headline.slice(0, 20)}…").`;
  if (!v.primaryText?.trim()) return "Every version needs the main text.";
  if (v.primaryText.length > LIMITS.primaryText) return `Keep the main text to ${LIMITS.primaryText} characters.`;
  if ((v.description ?? "").length > LIMITS.description) return `Keep the description to ${LIMITS.description} characters.`;
  if (!CTAS[destination].some((c) => c.value === v.cta)) return "Pick a button that matches where the ad sends people.";
  if (v.mediaUrl && !/^https:\/\/[^\s]+$/i.test(v.mediaUrl)) return "The picture or video must be a public https:// link.";
  const bad = inventedPrices(`${v.headline} ${v.primaryText} ${v.description ?? ""}`, allowedPrices);
  if (bad.length)
    return `The ad mentions ${formatMoney(bad[0], currency)}, which is not a price in your catalogue${allowedPrices.length ? ` (${allowedPrices.slice(0, 3).map((p) => formatMoney(p, currency)).join(", ")})` : ""}. Change the price in the catalogue first, or remove it from the ad.`;
  return null;
}

const where = (d: Destination, lang: AdLanguage) =>
  ({
    whatsapp: lang === "pcm" ? "for WhatsApp" : "on WhatsApp",
    messenger: lang === "pcm" ? "for Messenger" : "on Messenger",
    instagram: lang === "pcm" ? "for Instagram DM" : "on Instagram",
    website: lang === "pcm" ? "for our website" : "on our website",
  })[d];

const clip = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n - 1).replace(/\s+\S*$/, "")}…`);
const firstSentence = (s: string) => (s.split(/(?<=[.!?])\s/)[0] ?? "").trim().replace(/[.!?]+$/, "");

/** Three plain versions, used without a model key and whenever the model breaks a rule. */
export function fallbackVariants(input: { businessName: string; product: { name: string; description: string; price: number } | null; bestSeller: boolean; currency: string; destination: Destination; language: AdLanguage }): Array<Omit<VariantDraft, "label" | "mediaUrl" | "mediaType" | "cta" | "origin">> {
  const { product: p, language: lang, destination: d } = input;
  const name = p?.name ?? input.businessName;
  const price = p ? formatMoney(p.price, input.currency) : null;
  const desc = p ? firstSentence(p.description) : "";
  if (lang === "pcm") {
    return [
      { headline: clip(name, 40), primaryText: `${desc ? `${desc}. ` : ""}Chat us ${where(d, lang)} make we show you pictures and answer all your questions.`, description: "We dey reply sharp sharp", language: lang },
      { headline: clip(price ? `${name} na ${price}` : `${name}: original, no wahala`, 40), primaryText: `${price ? `${name} dey for ${price}. ` : ""}Chat us ${where(d, lang)}, pay safe, we go deliver.`, description: "Safe payment", language: lang },
      { headline: clip(input.bestSeller ? `Wetin people dey buy pass: ${name}` : `Your own ${name} dey here`, 40), primaryText: `${input.bestSeller ? `Plenty customers don buy ${name} this month.` : `${input.businessName} get ${name} for you.`} Message us make you get your own today.`, description: clip(input.businessName, 30), language: lang },
    ];
  }
  return [
    { headline: clip(name, 40), primaryText: `${desc ? `${desc}. ` : ""}Chat with us ${where(d, lang)} for pictures, answers and delivery.`, description: "Quick replies", language: lang },
    { headline: clip(price ? `${name}: ${price}` : `${name} from ${input.businessName}`, 40), primaryText: `${price ? `Get the ${name} for ${price}. ` : ""}Ask us anything ${where(d, lang)} and pay securely.`, description: "Secure payment", language: lang },
    { headline: clip(input.bestSeller ? `Our best seller: ${name}` : `Get your ${name} today`, 40), primaryText: `${input.bestSeller ? `Customers keep coming back for the ${name}.` : `${input.businessName} has the ${name} ready for you.`} Message us to order yours today.`, description: clip(input.businessName, 30), language: lang },
  ];
}

/** What has been selling in the last 30 days (paid order lines), best first. */
export async function bestSellers(businessId: string) {
  const r = await db.execute<{ product_id: string; name: string; qty: number }>(sql`
    select i->>'productId' as product_id, i->>'name' as name, sum((i->>'qty')::int)::int as qty
    from orders o, jsonb_array_elements(o.items) i
    where o.business_id = ${businessId} and o.status in ('paid','part_paid') and o.updated_at > now() - interval '30 days'
    group by 1, 2 order by qty desc limit 5`);
  const fromOrders = r.rows.map((x) => ({ productId: x.product_id, name: x.name, qty: Number(x.qty) }));
  // The latest morning brief's best sellers, for businesses whose sales are older than 30 days.
  const [brief] = await db.select({ figures: schema.briefs.figures }).from(schema.briefs).where(eq(schema.briefs.businessId, businessId)).orderBy(desc(schema.briefs.day)).limit(1);
  const fromBrief = ((brief?.figures as { topProducts?: Array<{ name: string; qty: number }> })?.topProducts ?? []).map((t) => ({ productId: "", name: t.name, qty: t.qty }));
  return [...fromOrders, ...fromBrief.filter((b) => !fromOrders.some((o) => o.name === b.name))];
}

/** Catalogue prices an ad may quote: the product's, or any active product's for a whole-business ad. */
export async function allowedPrices(businessId: string, productId: string | null) {
  const rows = await db
    .select({ price: schema.products.price })
    .from(schema.products)
    .where(and(eq(schema.products.businessId, businessId), productId ? eq(schema.products.id, productId) : eq(schema.products.active, true)))
    .limit(500);
  return rows.map((r) => r.price);
}

/** Three versions to choose from. */
export async function draftVariants(input: { businessId: string; productId: string | null; objective: string; destination: Destination; language: AdLanguage }): Promise<VariantDraft[]> {
  const [biz] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, input.businessId));
  const [p] = input.productId ? await db.select().from(schema.products).where(and(eq(schema.products.id, input.productId), eq(schema.products.businessId, input.businessId))) : [];
  const sellers = await bestSellers(input.businessId);
  const bestSeller = !!p && sellers.slice(0, 3).some((s) => s.productId === p.id || s.name === p.name);
  const prices = await allowedPrices(input.businessId, p?.id ?? null);
  const cta = CTAS[input.destination][0].value;
  const media = p?.images.find(Boolean) ?? biz.logoUrl ?? null;
  const base = fallbackVariants({ businessName: biz.name, product: p ? { name: p.name, description: p.description, price: p.price } : null, bestSeller, currency: biz.currency, destination: input.destination, language: input.language });
  const finish = (v: Omit<VariantDraft, "label" | "mediaUrl" | "mediaType" | "cta" | "origin">, i: number): VariantDraft => ({
    ...v,
    label: "ABC"[i],
    cta,
    mediaUrl: media,
    mediaType: media && isVideo(media) ? "video" : "image",
    origin: "ai",
  });
  if (!llmAvailable()) return base.map(finish);
  try {
    const facts = {
      business: biz.name,
      industry: biz.industry,
      goal: input.objective,
      sendsPeopleTo: input.destination,
      language: input.language === "pcm" ? "Nigerian Pidgin" : "English (Nigerian audience)",
      product: p ? { name: p.name, category: p.category, price: formatMoney(p.price, biz.currency), inStock: p.stock === null || p.stock > 0, description: p.description.slice(0, 600), attributes: p.attributes } : null,
      sellingBestLately: sellers.slice(0, 3).map((s) => s.name),
    };
    const r = await chat({
      system: [
        "You write Meta (Facebook/Instagram) ad copy for a Nigerian business. Return JSON only:",
        '{"variants":[{"headline":"","primaryText":"","description":""},{...},{...}]} with exactly 3 variants, each a different angle:',
        "1) the main benefit, 2) price/value (only if a price is given), 3) social proof if the product is selling best lately, otherwise convenience of chatting to order.",
        `Limits: headline ${LIMITS.headline} characters, primaryText 125 characters, description ${LIMITS.description} characters.`,
        "Use only the facts given. Never write a price, discount or amount that is not exactly the product price given. No guarantees, no 'best in Nigeria', no claims about the reader's personal traits (Meta policy).",
        "Write in the language requested. Invite the reader to message the business.",
      ].join("\n"),
      messages: [{ role: "user", content: JSON.stringify(facts) }],
      fast: true,
      maxTokens: 600,
    });
    const j = JSON.parse(textOf(r.content).replace(/^```(json)?|```$/g, "").trim()) as { variants?: Array<Record<string, unknown>> };
    return base.map((fb, i) => {
      const m = j.variants?.[i];
      if (!m) return finish(fb, i);
      const v = finish(
        { headline: clip(String(m.headline ?? ""), LIMITS.headline), primaryText: clip(String(m.primaryText ?? ""), 300), description: clip(String(m.description ?? ""), LIMITS.description), language: input.language },
        i,
      );
      // The model broke a rule (invented price, empty field): use the plain version instead.
      return variantProblem(v, input.destination, prices, biz.currency) ? finish(fb, i) : v;
    });
  } catch (e) {
    console.error("[ads] creative draft failed", e instanceof Error ? e.message : e);
    return base.map(finish);
  }
}
