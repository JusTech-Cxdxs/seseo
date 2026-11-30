"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { db, schema } from "@/db";
import { changeBudget, idsOf, launchCampaign, pauseCampaign, prepareOnMeta, resumeCampaign, saveCampaign, cfgOf, type AdConfig, NIGERIAN_STATES } from "@/lib/ads";
import { audit } from "@/lib/audit";
import { authorize } from "@/lib/auth";
import { ensureBuyersAudience, ensureLookalike } from "@/lib/meta-ads/audiences";
import { allowedPrices, CTAS, draftVariants, variantProblem, type AdLanguage, type Destination, type VariantDraft } from "@/lib/meta-ads/creative";
import { syncAds } from "@/lib/meta-ads/insights";
import { formatMoney, parseMoney } from "@/lib/money";
import { can } from "@/lib/permissions";
import { zonedToUtc } from "@/lib/time";
import type { FormState } from "./auth";

/**
 * Server actions for Ads. Every one checks the role and only touches the current business. Spending money
 * (launch, resume, a budget above what was approved) needs ads.approve; drafting and pausing need ads.edit.
 */

const str = (f: FormData, k: string, max = 500) => String(f.get(k) ?? "").trim().slice(0, max);
const list = (s: string, max = 20) => s.split(/[\n,]/).map((x) => x.trim()).filter(Boolean).slice(0, max);
const msg = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong. Please try again.");

async function guard(fn: () => Promise<FormState>): Promise<FormState> {
  try {
    return await fn();
  } catch (e) {
    if (e && typeof e === "object" && "digest" in e && String((e as { digest?: string }).digest).startsWith("NEXT_REDIRECT")) throw e;
    return { error: msg(e) };
  }
}

const OBJ = ["messages", "sales", "traffic"];
const DESTS: Destination[] = ["whatsapp", "messenger", "instagram", "website"];

async function campaignOf(businessId: string, id: string) {
  const [c] = await db.select().from(schema.adCampaigns).where(and(eq(schema.adCampaigns.id, id), eq(schema.adCampaigns.businessId, businessId)));
  if (!c) throw new Error("Campaign not found.");
  return c;
}

const refresh = (id?: string) => {
  revalidatePath("/app/ads");
  if (id) revalidatePath(`/app/ads/${id}`);
};

/** datetime-local ("2026-12-01T09:00") in the business's time zone → ISO, or undefined. */
function localToIso(v: string, tz: string) {
  const m = v.match(/^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}))?$/);
  return m ? zonedToUtc(m[1], m[2] ?? "00:00", tz).toISOString() : undefined;
}

/** Reads the wizard's targeting and schedule fields. Returns an error sentence or the config. */
async function readConfig(form: FormData, ws: Awaited<ReturnType<typeof authorize>>, objective: string): Promise<{ error: string } | { config: AdConfig }> {
  const destination = (DESTS.includes(str(form, "destination") as Destination) ? str(form, "destination") : "whatsapp") as Destination;
  if (objective === "traffic" && destination !== "website") return { error: "Website visits send people to your website. Pick “Your website” as the destination." };
  if (objective !== "traffic" && destination === "website") return { error: "Pick WhatsApp, Messenger or Instagram for a chat campaign, or choose “Website visits”." };
  const websiteUrl = str(form, "websiteUrl", 300);
  if (destination === "website" && !/^https:\/\/[^\s]+\.[^\s]+$/.test(websiteUrl)) return { error: "Type your website address, starting with https://" };
  const kind = str(form, "audience") as AdConfig["audience"]["kind"];
  const audience: AdConfig["audience"] = { kind: ["everyone", "segment", "buyers", "lookalike"].includes(kind) ? kind : "everyone" };
  if (audience.kind === "segment") {
    const segmentId = str(form, "segmentId", 60);
    const [s] = segmentId ? await db.select({ id: schema.segments.id }).from(schema.segments).where(and(eq(schema.segments.id, segmentId), eq(schema.segments.businessId, ws.business.id))) : [];
    if (!s) return { error: "Pick the customer group to show the ad to." };
    audience.segmentId = segmentId;
  }
  if (audience.kind === "lookalike") {
    const pct = Number(str(form, "lookalikePercent", 2) || 1);
    if (!Number.isInteger(pct) || pct < 1 || pct > 5) return { error: "Pick a lookalike size from 1% to 5%." };
    audience.lookalikePercent = pct;
  }
  const states = form.getAll("states").map(String).filter((s) => NIGERIAN_STATES.includes(s));
  const cities = list(str(form, "cities", 400), 10);
  const ageMin = Number(str(form, "ageMin", 3) || 18);
  const ageMax = Number(str(form, "ageMax", 3) || 65);
  if (!Number.isInteger(ageMin) || !Number.isInteger(ageMax) || ageMin < 18 || ageMax > 65 || ageMin > ageMax) return { error: "Ages go from 18 to 65, youngest first." };
  const gender = (["all", "men", "women"].includes(str(form, "gender")) ? str(form, "gender") : "all") as AdConfig["gender"];
  const startAt = localToIso(str(form, "startAt", 20), ws.business.timezone);
  const endAt = localToIso(str(form, "endAt", 20), ws.business.timezone);
  if (endAt && new Date(endAt) <= new Date(startAt ?? Date.now())) return { error: "The end must be after the start." };
  return {
    config: {
      destination,
      ...(destination === "website" ? { websiteUrl } : {}),
      ...(startAt ? { startAt } : {}),
      ...(endAt ? { endAt } : {}),
      states,
      cities,
      ageMin,
      ageMax,
      gender,
      interests: list(str(form, "interests", 300), 10),
      audience,
      excludeBuyers: form.get("excludeBuyers") === "on",
      aboutCredit: form.get("aboutCredit") === "on",
    },
  };
}

/** Step 5 of the wizard: three drafted versions to pick from. */
export async function previewVariants(form: FormData): Promise<{ variants?: VariantDraft[]; error?: string }> {
  try {
    const ws = await authorize("ads.edit");
    const productId = str(form, "productId", 60) || null;
    if (productId) {
      const [p] = await db.select({ id: schema.products.id }).from(schema.products).where(and(eq(schema.products.id, productId), eq(schema.products.businessId, ws.business.id)));
      if (!p) return { error: "That product was not found." };
    }
    const destination = (DESTS.includes(str(form, "destination") as Destination) ? str(form, "destination") : "whatsapp") as Destination;
    const language = (str(form, "language") === "pcm" ? "pcm" : "en") as AdLanguage;
    return { variants: await draftVariants({ businessId: ws.business.id, productId, objective: str(form, "objective") || "messages", destination, language }) };
  } catch (e) {
    return { error: msg(e) };
  }
}

/** The wizard's last step: saves the campaign with the chosen versions, waiting for approval. Spends nothing. */
export async function createCampaign(_: FormState, form: FormData): Promise<FormState> {
  let id = "";
  const r = await guard(async () => {
    const ws = await authorize("ads.edit");
    const name = str(form, "name", 120);
    if (!name) return { error: "Name the campaign." };
    const objective = OBJ.includes(str(form, "objective")) ? str(form, "objective") : "messages";
    const dailyBudget = parseMoney(str(form, "dailyBudget", 40));
    if (!dailyBudget) return { error: "Type a daily budget in naira, like 5000." };
    if (dailyBudget < 100_000) return { error: `Meta needs at least ${formatMoney(100_000, ws.business.currency)} a day.` };
    const productId = str(form, "productId", 60) || null;
    if (productId) {
      const [p] = await db.select({ id: schema.products.id }).from(schema.products).where(and(eq(schema.products.id, productId), eq(schema.products.businessId, ws.business.id)));
      if (!p) return { error: "That product was not found." };
    }
    const read = await readConfig(form, ws, objective);
    if ("error" in read) return read;
    const { config } = read;
    let raw: unknown;
    try {
      raw = JSON.parse(str(form, "variants", 20_000) || "[]");
    } catch {
      return { error: "The ad versions could not be read. Draft them again." };
    }
    const chosen = (Array.isArray(raw) ? raw : []).slice(0, 5) as Array<Partial<VariantDraft>>;
    if (!chosen.length) return { error: "Draft the ad copy and tick at least one version." };
    const prices = await allowedPrices(ws.business.id, productId);
    const variants = [];
    for (const [i, v] of chosen.entries()) {
      const clean = {
        label: "ABCDE"[i],
        headline: String(v.headline ?? "").trim(),
        primaryText: String(v.primaryText ?? "").trim(),
        description: String(v.description ?? "").trim(),
        cta: CTAS[config.destination].some((c) => c.value === v.cta) ? String(v.cta) : CTAS[config.destination][0].value,
        language: v.language === "pcm" ? "pcm" : "en",
        mediaUrl: v.mediaUrl ? String(v.mediaUrl).trim() : null,
        mediaType: v.mediaUrl && /\.(mp4|mov|m4v|webm)(\?|$)/i.test(String(v.mediaUrl)) ? "video" : "image",
        origin: v.origin === "human" ? "human" : "ai",
      };
      const problem = variantProblem(clean as VariantDraft, config.destination, prices, ws.business.currency);
      if (problem) return { error: `Version ${clean.label}: ${problem}` };
      variants.push(clean);
    }
    const c = await saveCampaign({ businessId: ws.business.id, name, objective, productId, dailyBudget, config, variants });
    await audit({ businessId: ws.business.id, actor: ws.user.id, action: "ads.campaign.create", target: c.id, detail: { name, dailyBudget, variants: variants.length } });
    id = c.id;
    refresh();
    return { ok: "Saved. A person with approval rights can now launch it." };
  });
  if (id) redirect(`/app/ads/${id}`);
  return r;
}

/** Approve & launch: the only button that starts spending. */
export async function approveCampaign(_: FormState, form: FormData): Promise<FormState> {
  return guard(async () => {
    const ws = await authorize("ads.approve");
    const c = await campaignOf(ws.business.id, str(form, "id", 60));
    try {
      if (c.status === "paused") await resumeCampaign(c.id, ws.user.id);
      else await launchCampaign(c.id, ws.user.id);
    } catch (e) {
      refresh(c.id);
      return { error: `Not launched: ${msg(e)}` };
    }
    await audit({ accountId: ws.account.id, businessId: ws.business.id, actor: ws.user.id, action: "ads.campaign.approve", target: c.id, detail: { dailyBudget: c.dailyBudget } });
    refresh(c.id);
    return { ok: `Approved and launched at ${formatMoney(c.dailyBudget, c.currency)} a day.` };
  });
}

/** Creates everything on Meta, paused, so Meta can review the ads before anyone approves spending. */
export async function prepareCampaign(_: FormState, form: FormData): Promise<FormState> {
  return guard(async () => {
    const ws = await authorize("ads.edit");
    const c = await campaignOf(ws.business.id, str(form, "id", 60));
    try {
      await prepareOnMeta(c.id);
    } catch (e) {
      refresh(c.id);
      return { error: msg(e) };
    }
    await audit({ businessId: ws.business.id, actor: ws.user.id, action: "ads.campaign.prepare", target: c.id });
    refresh(c.id);
    return { ok: "Uploaded to Meta, paused. Nothing is spent until it is approved." };
  });
}

export async function pauseCampaignAction(_: FormState, form: FormData): Promise<FormState> {
  return guard(async () => {
    const ws = await authorize("ads.edit");
    const c = await campaignOf(ws.business.id, str(form, "id", 60));
    if (c.status !== "active") return { error: "It is not running." };
    await pauseCampaign(c.id);
    await audit({ businessId: ws.business.id, actor: ws.user.id, action: "ads.campaign.pause", target: c.id });
    refresh(c.id);
    return { ok: "Paused. Spending stopped." };
  });
}

export async function stopCampaign(_: FormState, form: FormData): Promise<FormState> {
  return guard(async () => {
    const ws = await authorize("ads.edit");
    const c = await campaignOf(ws.business.id, str(form, "id", 60));
    if (c.status === "ended") return { error: "It has already ended." };
    await pauseCampaign(c.id, { stop: true });
    await audit({ businessId: ws.business.id, actor: ws.user.id, action: "ads.campaign.stop", target: c.id });
    refresh(c.id);
    return { ok: "Stopped for good. Its results stay here." };
  });
}

/** A new daily budget. Above the approved amount it needs ads.approve (or waits for someone who has it). */
export async function changeBudgetAction(_: FormState, form: FormData): Promise<FormState> {
  return guard(async () => {
    const ws = await authorize("ads.edit");
    const c = await campaignOf(ws.business.id, str(form, "id", 60));
    const budget = parseMoney(str(form, "dailyBudget", 40));
    if (!budget) return { error: "Type the new daily budget in naira." };
    const r = await changeBudget(c.id, budget, { userId: ws.user.id, canApprove: can(ws.role, "ads.approve") });
    await audit({ businessId: ws.business.id, actor: ws.user.id, action: r.pending ? "ads.budget.request" : "ads.budget.change", target: c.id, detail: { from: c.dailyBudget, to: budget } });
    refresh(c.id);
    return { ok: r.pending ? `Asked for approval to raise the budget to ${formatMoney(budget, c.currency)} a day.` : `Daily budget is now ${formatMoney(budget, c.currency)}.` };
  });
}

export async function approveBudget(_: FormState, form: FormData): Promise<FormState> {
  return guard(async () => {
    const ws = await authorize("ads.approve");
    const c = await campaignOf(ws.business.id, str(form, "id", 60));
    const pending = cfgOf(c).pendingBudget;
    if (!pending) return { error: "No budget change is waiting." };
    if (form.get("decision") === "reject") {
      const cfg = { ...cfgOf(c) };
      delete cfg.pendingBudget;
      delete cfg.pendingBy;
      await db.update(schema.adCampaigns).set({ config: cfg }).where(eq(schema.adCampaigns.id, c.id));
      refresh(c.id);
      return { ok: "Budget increase turned down." };
    }
    await changeBudget(c.id, pending, { userId: ws.user.id, canApprove: true });
    await audit({ accountId: ws.account.id, businessId: ws.business.id, actor: ws.user.id, action: "ads.budget.approve", target: c.id, detail: { to: pending } });
    refresh(c.id);
    return { ok: `Approved: ${formatMoney(pending, c.currency)} a day.` };
  });
}

/** Edit one version before it goes to Meta. */
export async function updateVariant(_: FormState, form: FormData): Promise<FormState> {
  return guard(async () => {
    const ws = await authorize("ads.edit");
    const [v] = await db.select().from(schema.adVariants).where(and(eq(schema.adVariants.id, str(form, "variantId", 60)), eq(schema.adVariants.businessId, ws.business.id)));
    if (!v) return { error: "That version was not found." };
    if (v.externalAdId) return { error: "This version is already on Meta. Make a new campaign to change the wording." };
    const c = await campaignOf(ws.business.id, v.campaignId);
    const next = {
      ...v,
      headline: str(form, "headline", 200),
      primaryText: str(form, "primaryText", 1000),
      description: str(form, "description", 100),
      cta: str(form, "cta", 40) || v.cta,
      mediaUrl: str(form, "mediaUrl", 1000) || null,
    };
    const problem = variantProblem({ ...next, language: next.language as AdLanguage, mediaType: next.mediaType as "image", origin: "human" }, cfgOf(c).destination, await allowedPrices(ws.business.id, c.productId), ws.business.currency);
    if (problem) return { error: problem };
    await db
      .update(schema.adVariants)
      .set({ headline: next.headline, primaryText: next.primaryText, description: next.description, cta: next.cta, mediaUrl: next.mediaUrl, mediaType: next.mediaUrl && /\.(mp4|mov|m4v|webm)(\?|$)/i.test(next.mediaUrl) ? "video" : "image", origin: "human" })
      .where(eq(schema.adVariants.id, v.id));
    refresh(c.id);
    return { ok: `Version ${v.label} saved.` };
  });
}

export async function deleteCampaign(_: FormState, form: FormData): Promise<FormState> {
  let gone = false;
  const r = await guard(async () => {
    const ws = await authorize("ads.edit");
    const c = await campaignOf(ws.business.id, str(form, "id", 60));
    if (idsOf(c).campaignId) return { error: "It is already on Meta. Stop it instead; its results stay here." };
    await db.delete(schema.adCampaigns).where(eq(schema.adCampaigns.id, c.id));
    await audit({ businessId: ws.business.id, actor: ws.user.id, action: "ads.campaign.delete", target: c.id });
    gone = true;
    refresh();
    return { ok: "Deleted." };
  });
  if (gone) redirect("/app/ads");
  return r;
}

export async function syncNow(): Promise<FormState> {
  return guard(async () => {
    const ws = await authorize("ads.edit");
    const r = await syncAds(ws.business.id);
    refresh();
    return { ok: `Results updated (${r.rows} day${r.rows === 1 ? "" : "s"} of figures from Meta).` };
  });
}

export async function refreshBuyersAudience(): Promise<FormState> {
  return guard(async () => {
    const ws = await authorize("ads.edit");
    const a = await ensureBuyersAudience(ws.business, true);
    await audit({ businessId: ws.business.id, actor: ws.user.id, action: "ads.audience.buyers", detail: { uploaded: a.uploaded } });
    refresh();
    return { ok: `Buyers audience sent to Meta: ${a.uploaded} people who agreed to marketing (hashed).` };
  });
}

export async function createLookalike(_: FormState, form: FormData): Promise<FormState> {
  return guard(async () => {
    const ws = await authorize("ads.edit");
    const a = await ensureLookalike(ws.business, Number(str(form, "percent", 2) || 1));
    refresh();
    return { ok: `${a.name} is ready on Meta.` };
  });
}

/** Monthly ad spend cap in naira (empty = no cap). Owners and admins only. */
export async function saveAdSpendCap(_: FormState, form: FormData): Promise<FormState> {
  return guard(async () => {
    const ws = await authorize("business.manage");
    const raw = str(form, "cap", 40);
    const cap = raw ? parseMoney(raw) : null;
    if (raw && !cap) return { error: "Type the monthly cap in naira, like 300000." };
    await db.update(schema.businesses).set({ adSpendCap: cap }).where(eq(schema.businesses.id, ws.business.id));
    await audit({ accountId: ws.account.id, businessId: ws.business.id, actor: ws.user.id, action: "ads.spend_cap", detail: { cap } });
    revalidatePath("/app/settings");
    refresh();
    return { ok: cap ? `Ads can spend at most ${formatMoney(cap, ws.business.currency)} a month.` : "No monthly cap on ad spend." };
  });
}
