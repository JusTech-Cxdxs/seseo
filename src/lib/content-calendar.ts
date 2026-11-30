import { and, eq, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { chat, llmAvailable, textOf } from "@/lib/ai/llm";
import { ADAPTERS, type ChannelKind } from "@/lib/channels";
import { formatMoney } from "@/lib/money";
import { addDays, isoWeekday, localDay, zonedToUtc } from "@/lib/time";

/**
 * "Plan my week / month": a calendar of draft posts from the catalogue, best sellers and the business's
 * own answers, with a mix of product, education, social-proof and offer posts, posted at the times
 * Nigerian audiences are online, and timed around Nigerian dates (Independence Day, Christmas, Sallah,
 * Easter, Valentine's, Mothering Sunday, Black Friday, month-end "salary week"...).
 *
 * Everything is created as a DRAFT for a person to read, edit and schedule; nothing is published on
 * its own. Without a model key the captions come from templates; with Claude they are rewritten in the
 * business's voice from the same facts (never new prices or offers).
 */

export type PostKind = "product" | "education" | "social_proof" | "offer" | "occasion";
export type SpecialDay = { day: string; key: string; name: string; kind: "holiday" | "shopping" | "salary" };

// ------------------------------------------------------------------ Nigerian dates

/** Gregorian Easter Sunday (Anonymous Gregorian algorithm). */
export function easter(year: number) {
  const a = year % 19, b = Math.floor(year / 100), c = year % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/**
 * Eid al-Fitr and Eid al-Adha ("Sallah") follow the moon and are announced by the Sultan of Sokoto
 * close to the day; these are the expected dates (±1 day). Posts on them stay drafts for a person to move.
 */
const SALLAH: Record<number, { fitr: string; adha: string }> = {
  2025: { fitr: "2025-03-30", adha: "2025-06-06" },
  2026: { fitr: "2026-03-20", adha: "2026-05-27" },
  2027: { fitr: "2027-03-10", adha: "2027-05-16" },
  2028: { fitr: "2028-02-27", adha: "2028-05-05" },
  2029: { fitr: "2029-02-15", adha: "2029-04-24" },
  2030: { fitr: "2030-02-05", adha: "2030-04-13" },
};

const pad = (n: number) => String(n).padStart(2, "0");
const nthWeekday = (year: number, month: number, weekday: number, n: number) => {
  // weekday: ISO 1 (Mon) .. 7 (Sun); month 1..12
  let d = `${year}-${pad(month)}-01`;
  while (isoWeekday(d) !== weekday) d = addDays(d, 1);
  return addDays(d, 7 * (n - 1));
};

export function nigerianDates(year: number): SpecialDay[] {
  const e = easter(year);
  const out: SpecialDay[] = [
    { day: `${year}-01-01`, key: "new_year", name: "New Year's Day", kind: "holiday" },
    { day: `${year}-02-14`, key: "valentine", name: "Valentine's Day", kind: "shopping" },
    { day: addDays(e, -21), key: "mothers_day", name: "Mother's Day (Mothering Sunday)", kind: "shopping" },
    { day: addDays(e, -2), key: "good_friday", name: "Good Friday", kind: "holiday" },
    { day: e, key: "easter", name: "Easter", kind: "holiday" },
    { day: `${year}-05-01`, key: "workers_day", name: "Workers' Day", kind: "holiday" },
    { day: `${year}-05-27`, key: "childrens_day", name: "Children's Day", kind: "holiday" },
    { day: `${year}-06-12`, key: "democracy_day", name: "Democracy Day", kind: "holiday" },
    { day: nthWeekday(year, 6, 7, 3), key: "fathers_day", name: "Father's Day", kind: "shopping" },
    { day: `${year}-10-01`, key: "independence", name: "Independence Day", kind: "holiday" },
    { day: addDays(nthWeekday(year, 11, 4, 4), 1), key: "black_friday", name: "Black Friday", kind: "shopping" },
    { day: `${year}-12-25`, key: "christmas", name: "Christmas", kind: "holiday" },
    { day: `${year}-12-26`, key: "boxing_day", name: "Boxing Day", kind: "holiday" },
    { day: `${year}-12-31`, key: "new_year_eve", name: "New Year's Eve", kind: "shopping" },
  ];
  const s = SALLAH[year];
  if (s) out.push({ day: s.fitr, key: "eid_fitr", name: "Eid al-Fitr (Sallah)", kind: "holiday" }, { day: s.adha, key: "eid_adha", name: "Eid al-Adha (Sallah)", kind: "holiday" });
  // Salaries land in the last week of the month: the 25th opens "salary week".
  for (let m = 1; m <= 12; m++) out.push({ day: `${year}-${pad(m)}-25`, key: "salary_week", name: "Salary week", kind: "salary" });
  return out.sort((a, b) => a.day.localeCompare(b.day));
}

export function specialDaysBetween(start: string, days: number) {
  const end = addDays(start, days - 1);
  const years = new Set([Number(start.slice(0, 4)), Number(end.slice(0, 4))]);
  const all = [...years].flatMap((y) => nigerianDates(y)).filter((d) => d.day >= start && d.day <= end);
  // Christmas beats salary week on the 25th of December.
  const byDay = new Map<string, SpecialDay>();
  for (const d of all) if (!byDay.has(d.day) || byDay.get(d.day)!.kind === "salary") byDay.set(d.day, d);
  return [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
}

// ------------------------------------------------------------------ the plan

/** When Nigerian audiences scroll: lunch break and evening after work on weekdays, late morning on Saturday, afternoon on Sunday. */
export function bestTime(day: string, kind: PostKind) {
  const wd = isoWeekday(day);
  if (kind === "occasion") return "09:00";
  if (wd === 6) return "11:00";
  if (wd === 7) return "16:00";
  return kind === "education" ? "12:30" : "19:00";
}

const DAY_ORDER = [1, 3, 5, 6, 2, 4, 7]; // Mon, Wed, Fri, Sat first
const ROTATION: PostKind[] = ["product", "education", "social_proof", "offer"];

export type PlanProduct = { id: string; name: string; category: string | null; description: string; price: number; images: string[]; instalmentMonths: number | null; stock: number | null };
export type PlanInput = {
  business: { name: string; industry: string; currency: string; city?: string | null };
  start: string;
  days: number;
  postsPerWeek: number;
  products: PlanProduct[];
  bestSellers: string[];
  knowledge: Array<{ title: string; body: string }>;
  orders90: number;
};
export type PlanSlot = { day: string; time: string; kind: PostKind; occasion?: SpecialDay; productId?: string; caption: string; media: Array<{ url: string; type: "image" | "video" }> };

const TIPS: Record<string, string[]> = {
  automotive: ["Check your tyre pressure every two weeks: it saves fuel and keeps you safe on Lagos roads.", "Service your car every 5,000 km, and before a long trip home for the holidays.", "Buying a car? Ask for the service history and book a test drive before you pay."],
  fashion: ["Hand-wash adire and Ankara in cold water, inside out, so the colours stay bright.", "Mix one bold print with plain pieces for an easy office look.", "Get measured once and keep your sizes on your phone: ordering online becomes easy."],
  beauty: ["Drink water and use sunscreen: the Nigerian sun is strong all year.", "Patch-test new products on your arm 24 hours before using them on your face.", "Clean your brushes every week."],
  food: ["Order early for parties: we plan better and you get exactly what you want.", "Keep jollof in an airtight container in the fridge, and reheat it only once.", "Tell us about allergies when you order. We'll take care."],
  default: ["Save our number so you never miss new arrivals and offers.", "Ask us anything on WhatsApp: we answer quickly, even at night.", "Pay safely with the secure payment link we send. Never share your card PIN with anyone."],
};

const httpsImages = (p?: PlanProduct) => (p?.images ?? []).filter((u) => /^https:\/\//.test(u)).slice(0, 3).map((url) => ({ url, type: (/\.(mp4|mov|webm)(\?|$)/i.test(url) ? "video" : "image") as "image" | "video" }));

const OCCASION_LINES: Record<string, string> = {
  new_year: "Happy New Year! 🎉 Thank you for choosing us. Here's to a great year together.",
  valentine: "Happy Valentine's Day! ❤️ Show love with something special.",
  mothers_day: "Happy Mother's Day to every amazing mum! 💐 Treat her to something she'll love.",
  good_friday: "Wishing you a peaceful Good Friday.",
  easter: "Happy Easter! 🐣 May this season bring you joy and new beginnings.",
  workers_day: "Happy Workers' Day! 💪 Here's to everyone working hard to build Nigeria.",
  childrens_day: "Happy Children's Day! 🎈 To the little ones who make life sweet.",
  democracy_day: "Happy Democracy Day, Nigeria! 🇳🇬",
  fathers_day: "Happy Father's Day to the great dads! 👔",
  independence: "Happy Independence Day, Nigeria! 🇳🇬💚 Proudly serving Nigerians.",
  black_friday: "It's Black Friday! 🛍️ Our best picks are ready. Ask us what's available.",
  christmas: "Merry Christmas from all of us! 🎄 Thank you for a wonderful year.",
  boxing_day: "Happy Boxing Day! 🎁 Still shopping for gifts? We're open.",
  new_year_eve: "Last day of the year! ✨ Start the new year in style.",
  eid_fitr: "Barka da Sallah! Eid Mubarak 🌙 Wishing you and your family joy and peace.",
  eid_adha: "Barka da Sallah! Eid Mubarak 🐏 Celebrate with your loved ones.",
  salary_week: "Salary don land? 💸 This is the week to get what you've been eyeing.",
};

function productCaption(p: PlanProduct, cur: string, business: string) {
  return `✨ ${p.name}${p.category ? ` · ${p.category}` : ""}\n\n${p.description.slice(0, 180) || "Now available."}\n\n💰 ${formatMoney(p.price, cur)}${p.instalmentMonths ? ` · pay small small over ${p.instalmentMonths} months` : ""}\n\n📩 Send us a message to order from ${business} today.`;
}

/** Builds the calendar. Pure: same input, same plan (tests rely on it). */
export function buildPlan(input: PlanInput): PlanSlot[] {
  const { business, start, days } = input;
  const cur = business.currency;
  const perWeek = Math.max(1, Math.min(7, Math.floor(input.postsPerWeek)));
  const weekdays = new Set(DAY_ORDER.slice(0, perWeek));
  const specials = new Map(specialDaysBetween(start, days).map((d) => [d.day, d]));
  // Best sellers first, then in-stock products, then the rest.
  const rank = new Map(input.bestSellers.map((id, i) => [id, i]));
  const products = [...input.products].sort((a, b) => (rank.get(a.id) ?? 999) - (rank.get(b.id) ?? 999) || Number(b.stock !== 0) - Number(a.stock !== 0) || a.name.localeCompare(b.name));
  const tips = [...input.knowledge.filter((k) => k.body.length > 20).map((k) => `${k.title}\n\n${k.body.slice(0, 280)}`), ...(TIPS[business.industry] ?? TIPS.default)];
  let pi = 0;
  let ti = 0;
  let ri = 0;
  const nextProduct = () => (products.length ? products[pi++ % products.length] : undefined);
  const slots: PlanSlot[] = [];
  for (let i = 0; i < days; i++) {
    const day = addDays(start, i);
    const special = specials.get(day);
    if (special) {
      const p = special.kind === "holiday" ? products[0] : nextProduct();
      const kind: PostKind = special.kind === "salary" ? "offer" : "occasion";
      const line = OCCASION_LINES[special.key] ?? `Happy ${special.name}!`;
      const pitch = p ? `\n\n${special.kind === "holiday" ? "From" : "Shop"} ${p.name}${special.kind === "holiday" ? "" : ` · ${formatMoney(p.price, cur)}`}${p.instalmentMonths && special.kind !== "holiday" ? ` (or pay small small over ${p.instalmentMonths} months)` : ""}` : "";
      slots.push({ day, time: bestTime(day, kind === "offer" ? "offer" : "occasion"), kind, occasion: special, productId: p?.id, caption: `${line}${special.kind === "holiday" ? ` From all of us at ${business.name}.` : pitch}${special.kind === "holiday" ? "" : `\n\n📩 Send us a message to order. ${business.name}`}`, media: httpsImages(p) });
      continue;
    }
    if (!weekdays.has(isoWeekday(day))) continue;
    const kind = ROTATION[ri++ % ROTATION.length];
    if (kind === "product") {
      const p = nextProduct();
      slots.push(p ? { day, time: bestTime(day, kind), kind, productId: p.id, caption: productCaption(p, cur, business.name), media: httpsImages(p) } : { day, time: bestTime(day, kind), kind, caption: `New arrivals at ${business.name}! 📩 Send us a message to see what's in.`, media: [] });
    } else if (kind === "education") {
      const tip = tips[ti++ % tips.length];
      slots.push({ day, time: bestTime(day, kind), kind, caption: `💡 Tip from ${business.name}\n\n${tip}\n\nQuestions? Send us a message, we're happy to help.`, media: [] });
    } else if (kind === "social_proof") {
      const p = products.find((x) => rank.has(x.id)) ?? products[0];
      const proof = input.orders90 >= 10 ? `${input.orders90} orders in the last three months, thank you! 🙏` : "Thank you to every customer who trusts us! 🙏";
      slots.push({ day, time: bestTime(day, kind), kind, productId: p?.id, caption: `${proof}${p ? `\n\nOur customers keep coming back for the ${p.name}.` : ""}\n\nTag someone who should know about ${business.name} 👇`, media: httpsImages(p) });
    } else {
      // "Offer" without inventing a discount: instalments, availability, or a reason to act this week.
      const p = products.find((x) => x.instalmentMonths) ?? nextProduct();
      const caption = p
        ? p.instalmentMonths
          ? `🔥 Own the ${p.name} and pay small small over ${p.instalmentMonths} months.\n\n💰 ${formatMoney(p.price, cur)}\n\n📩 Send us a message to get started.`
          : `🔥 This week's pick: ${p.name} for ${formatMoney(p.price, cur)}.${p.stock !== null && p.stock > 0 && p.stock <= 5 ? ` Only ${p.stock} left!` : ""}\n\n📩 Send us a message before it's gone.`
        : `🔥 Ask us about this week's picks at ${business.name}. 📩`;
      slots.push({ day, time: bestTime(day, kind), kind, productId: p?.id, caption, media: httpsImages(p) });
    }
  }
  return slots;
}

/** Asks the model to rewrite the captions in the business's voice, keeping the facts. Falls back silently. */
async function polish(input: PlanInput, slots: PlanSlot[]) {
  if (!llmAvailable() || !slots.length) return slots;
  try {
    const r = await chat({
      system:
        "You write social media captions for a Nigerian business. Rewrite each draft caption in a warm, lively voice that fits Nigerian audiences (light Pidgin is fine for fashion, food and beauty). Keep every price, product name, date and fact exactly; never invent discounts, stock or offers. At most 3 emojis each, end with a call to send a message. Answer with a JSON array of strings, one per draft, same order, nothing else.",
      messages: [{ role: "user", content: JSON.stringify({ business: input.business.name, industry: input.business.industry, drafts: slots.map((s) => ({ kind: s.kind, occasion: s.occasion?.name, caption: s.caption })) }) }],
      fast: true,
      maxTokens: 3000,
    });
    const raw = textOf(r.content);
    const arr = JSON.parse(raw.slice(raw.indexOf("["), raw.lastIndexOf("]") + 1)) as unknown[];
    if (!Array.isArray(arr) || arr.length !== slots.length) return slots;
    return slots.map((s, i) => (typeof arr[i] === "string" && (arr[i] as string).trim() ? { ...s, caption: (arr[i] as string).trim().slice(0, 2200) } : s));
  } catch (e) {
    console.error("[content-calendar] model rewrite failed, using templates", e instanceof Error ? e.message : e);
    return slots;
  }
}

/** Gathers the facts and creates the draft posts. Days that already have a planned draft are left alone. */
export async function planCalendar(businessId: string, opts: { start?: string; days?: number; postsPerWeek?: number; now?: Date } = {}) {
  const [biz] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, businessId));
  if (!biz) throw new Error("Business not found");
  const now = opts.now ?? new Date();
  const start = opts.start && /^\d{4}-\d{2}-\d{2}$/.test(opts.start) ? opts.start : localDay(now, biz.timezone);
  const days = Math.max(1, Math.min(62, opts.days ?? 7));
  const [products, knowledge, best, orders90, channels] = await Promise.all([
    db.select().from(schema.products).where(and(eq(schema.products.businessId, businessId), eq(schema.products.active, true))).limit(200),
    db.select({ title: schema.knowledge.title, body: schema.knowledge.body }).from(schema.knowledge).where(and(eq(schema.knowledge.businessId, businessId), eq(schema.knowledge.approved, true))).limit(20),
    db.execute<{ id: string }>(sql`
      select item->>'productId' as id, sum((item->>'qty')::int) as n from orders, jsonb_array_elements(items) item
      where business_id = ${businessId} and status in ('paid','part_paid') and created_at > now() - interval '90 days'
      group by 1 order by 2 desc limit 5`),
    db.execute<{ n: number }>(sql`select count(*)::int as n from orders where business_id = ${businessId} and status in ('paid','part_paid') and created_at > now() - interval '90 days'`),
    db.select().from(schema.channels).where(eq(schema.channels.businessId, businessId)),
  ]);
  const input: PlanInput = {
    business: { name: biz.name, industry: biz.industry, currency: biz.currency },
    start,
    days,
    postsPerWeek: opts.postsPerWeek ?? 4,
    products: products.map((p) => ({ id: p.id, name: p.name, category: p.category, description: p.description, price: p.price, images: p.images, instalmentMonths: p.instalmentMonths, stock: p.stock })),
    bestSellers: best.rows.map((r) => r.id).filter(Boolean),
    knowledge,
    orders90: Number(orders90.rows[0]?.n ?? 0),
  };
  const planned = await db.execute<{ day: string }>(sql`
    select distinct to_char(scheduled_at at time zone ${biz.timezone}, 'YYYY-MM-DD') as day from posts
    where business_id = ${businessId} and created_by = 'ai' and campaign like 'plan:%' and scheduled_at is not null`);
  const taken = new Set(planned.rows.map((r) => r.day));
  const slots = buildPlan(input).filter((s) => !taken.has(s.day) && zonedToUtc(s.day, s.time, biz.timezone).getTime() > now.getTime());
  const final = await polish(input, slots);
  // Where it can go: Instagram needs a picture; TikTok needs a video, so it's left for a person to add.
  const publishable = channels.filter((c) => ADAPTERS[c.kind as ChannelKind]?.capabilities.publish && c.status !== "paused" && c.kind !== "tiktok");
  const campaign = `plan:${start}`;
  const rows = final.map((s) => ({
    businessId,
    caption: s.caption,
    media: s.media,
    productId: s.productId ?? null,
    channelIds: publishable.filter((c) => c.kind !== "instagram" || s.media.length).map((c) => c.id),
    scheduledAt: zonedToUtc(s.day, s.time, biz.timezone),
    status: "draft",
    mode: "auto",
    createdBy: "ai",
    campaign,
  }));
  const created = rows.length ? await db.insert(schema.posts).values(rows).returning() : [];
  return { start, days, slots: final, created };
}

// ------------------------------------------------------------------ repurpose

export type Variants = { instagram: string; tiktok: string; facebook: string; linkedin: string };
export const VARIANT_KIND: Record<keyof Variants, ChannelKind> = { instagram: "instagram", tiktok: "tiktok", facebook: "messenger", linkedin: "linkedin" };

const EMOJI = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{FE0F}\u{200D}]/gu;
const tag = (s: string) => `#${s.normalize("NFKD").replace(/[^\p{L}\p{N}]+/gu, "")}`;

export function hashtags(business: { name: string; industry: string }, product?: { name: string; category: string | null } | null, n = 10) {
  const base = [business.name, product?.name, product?.category, business.industry].filter(Boolean).map((x) => tag(String(x)));
  const local = ["#Lagos", "#Naija", "#Nigeria", "#MadeInNigeria", "#ShopNaija", "#LagosBusiness", "#Abuja", "#SupportLocal"];
  const industry: Record<string, string[]> = {
    fashion: ["#NaijaFashion", "#AnkaraStyles", "#AsoEbi"],
    automotive: ["#CarsInLagos", "#NaijaCars", "#TestDrive"],
    beauty: ["#NaijaBeauty", "#SkincareNigeria"],
    food: ["#NaijaFood", "#LagosFoodie"],
  };
  return [...new Set([...base, ...(industry[business.industry] ?? []), ...local])].filter((t) => t.length > 2).slice(0, n);
}

/** Channel-specific versions of one caption, without a model. */
export function repurposeText(caption: string, business: { name: string; industry: string }, product?: { name: string; category: string | null } | null): Variants {
  const clean = caption.trim();
  const sentences = clean.replace(/\n+/g, " ").split(/(?<=[.!?])\s+/).map((x) => x.trim()).filter(Boolean);
  const plain = clean.replace(EMOJI, "").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  const tags = hashtags(business, product);
  const first = (sentences[0] ?? clean).replace(EMOJI, "").trim();
  const hook = first.length > 90 ? `${first.slice(0, 87).replace(/\s+\S*$/, "")}…` : first;
  return {
    instagram: `${clean}\n\n${tags.join(" ")}`.slice(0, 2200),
    tiktok: `${hook} 👀 ${product ? `${product.name} ` : ""}#fyp #NaijaTikTok ${tags.slice(0, 2).join(" ")}`.replace(/\s+/g, " ").trim().slice(0, 150),
    facebook: `${clean}\n\n💬 Send us a message on Messenger or WhatsApp and we'll reply right away.`.slice(0, 5000),
    linkedin: `At ${business.name}, ${plain.charAt(0).toLowerCase()}${plain.slice(1)}\n\nWe'd be glad to help your team or business. Send us a message to learn more.\n\n${tags.slice(0, 3).join(" ")}`.slice(0, 3000),
  };
}

/**
 * Turns one post into Instagram, TikTok, Facebook and LinkedIn versions, each saved as its own draft
 * aimed at the business's account on that platform (if connected).
 */
export async function repurposePost(businessId: string, postId: string) {
  const [post] = await db.select().from(schema.posts).where(and(eq(schema.posts.id, postId), eq(schema.posts.businessId, businessId)));
  if (!post) throw new Error("Post not found.");
  if (!post.caption.trim()) throw new Error("This post has no caption to repurpose.");
  const [biz] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, businessId));
  const [product] = post.productId ? await db.select().from(schema.products).where(and(eq(schema.products.id, post.productId), eq(schema.products.businessId, businessId))) : [];
  let variants = repurposeText(post.caption, biz, product ?? null);
  if (llmAvailable()) {
    try {
      const r = await chat({
        system:
          "You adapt one social post for different platforms for a Nigerian business. Return JSON with keys instagram (longer caption + 8-12 relevant hashtags incl. Nigerian ones), tiktok (a punchy hook under 150 characters with 2-4 hashtags), facebook (friendly, conversational, invite a Messenger/WhatsApp message), linkedin (professional tone, no slang, at most one emoji, 3 hashtags). Keep every price, product name and fact exactly; never invent offers. JSON only.",
        messages: [{ role: "user", content: JSON.stringify({ business: biz.name, industry: biz.industry, product: product ? { name: product.name, category: product.category } : undefined, caption: post.caption }) }],
        fast: true,
        maxTokens: 1500,
      });
      const raw = textOf(r.content);
      const j = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)) as Partial<Variants>;
      variants = {
        instagram: typeof j.instagram === "string" && j.instagram.trim() ? j.instagram.trim().slice(0, 2200) : variants.instagram,
        tiktok: typeof j.tiktok === "string" && j.tiktok.trim() ? j.tiktok.trim().slice(0, 150) : variants.tiktok,
        facebook: typeof j.facebook === "string" && j.facebook.trim() ? j.facebook.trim().slice(0, 5000) : variants.facebook,
        linkedin: typeof j.linkedin === "string" && j.linkedin.trim() ? j.linkedin.trim().slice(0, 3000) : variants.linkedin,
      };
    } catch (e) {
      console.error("[content-calendar] repurpose with the model failed, using templates", e instanceof Error ? e.message : e);
    }
  }
  const channels = await db.select().from(schema.channels).where(eq(schema.channels.businessId, businessId));
  const rows = (Object.keys(variants) as Array<keyof Variants>).map((k) => ({
    businessId,
    caption: variants[k],
    media: post.media,
    productId: post.productId,
    channelIds: channels.filter((c) => c.kind === VARIANT_KIND[k] && c.status !== "paused").map((c) => c.id),
    scheduledAt: null,
    status: "draft",
    mode: k === "tiktok" ? "remind" : "auto",
    createdBy: "ai",
    campaign: `repurpose:${post.id}:${k}`,
  }));
  const created = await db.insert(schema.posts).values(rows).returning();
  return { variants, created };
}

