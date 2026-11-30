import { createHash, randomInt } from "node:crypto";
import { and, eq, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import { db, schema } from "@/db";
import { segmentWhere, type SegmentRule } from "@/lib/segments";
import { adsAccount, needAccount, type Business } from "./account";
import { AdsError, graph } from "./graph";

/**
 * Custom audiences built from the business's own customers, following Meta's customer-list rules:
 *   - only people who agreed to marketing (contacts.marketing_consent = true) are ever uploaded;
 *   - every value is normalised and SHA-256 hashed before it leaves Seseo (phone: digits with country code,
 *     no "+" or leading zeros; email: trimmed, lower case; names: lower case, letters only; city: lower case,
 *     no spaces; country: ISO code in lower case);
 *   - uploads go in batches of 10,000 inside one session, so Meta treats a refresh as one replacement.
 */

export const BATCH = 10_000;
export const AUDIENCE_SCHEMA = ["PHONE", "EMAIL", "FN", "LN", "CT", "COUNTRY"] as const;

export const sha256 = (v: string) => createHash("sha256").update(v, "utf8").digest("hex");

/** Digits with the country code: "+234 803 123 4567" and "0803 123 4567" both become "2348031234567". */
export function normPhone(phone: string | null | undefined, country = "NG") {
  let d = (phone ?? "").replace(/\D/g, "");
  if (!d) return "";
  d = d.replace(/^00/, "");
  if (country === "NG" && /^0\d{10}$/.test(d)) d = `234${d.slice(1)}`;
  if (country === "NG" && /^2340\d{10}$/.test(d)) d = `234${d.slice(4)}`;
  return d.replace(/^0+/, "");
}
export const normEmail = (e: string | null | undefined) => (e ?? "").trim().toLowerCase();
const letters = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[^\p{L}]/gu, "");
export function normName(full: string | null | undefined) {
  const parts = (full ?? "").trim().split(/\s+/).filter(Boolean);
  return { fn: parts.length ? letters(parts[0]) : "", ln: parts.length > 1 ? letters(parts[parts.length - 1]) : "" };
}
export const normCity = (c: string | null | undefined) => letters(c ?? "");

const h = (v: string) => (v ? sha256(v) : "");

/** One hashed row in AUDIENCE_SCHEMA order, or null when there is neither a phone nor an email to match on. */
export function audienceRow(c: { phone: string | null; email: string | null; name?: string | null; city?: string | null }, country = "NG") {
  const phone = normPhone(c.phone, country);
  const email = normEmail(c.email);
  if (!phone && !email) return null;
  const { fn, ln } = normName(c.name);
  return [h(phone), h(email), h(fn), h(ln), h(normCity(c.city)), h(country.toLowerCase())];
}

type ContactRow = { phone: string | null; email: string | null; name: string | null; city: string | null };

/** The consent filter every audience goes through, whatever the group's own rule says. */
export function consentedWhere(businessId: string, extra?: SQL) {
  const c = schema.contacts;
  return and(eq(c.businessId, businessId), isNull(c.deletedAt), isNull(c.mergedInto), eq(c.marketingConsent, true), or(isNotNull(c.phone), isNotNull(c.email)), extra);
}

/** People who have paid for something: a paid payment, or lifetime value above zero. */
export const buyersWhere = (businessId: string) =>
  consentedWhere(businessId, sql`(${schema.contacts.lifetimeValue} > 0 or exists (select 1 from payments p where p.contact_id = ${schema.contacts.id} and p.status = 'paid'))`);

async function people(where: SQL | undefined): Promise<ContactRow[]> {
  const c = schema.contacts;
  return db.select({ phone: c.phone, email: c.email, name: c.name, city: c.city }).from(c).where(where).limit(500_000);
}

export async function segmentPeople(businessId: string, segmentId: string) {
  const [s] = await db.select().from(schema.segments).where(and(eq(schema.segments.id, segmentId), eq(schema.segments.businessId, businessId)));
  if (!s) throw new AdsError("That customer group was not found.");
  return { segment: s, rows: await people(and(segmentWhere(businessId, s.rule as SegmentRule), consentedWhere(businessId))) };
}

/**
 * Sends hashed rows to an audience. `replace` uses /usersreplace (a refresh drops people who left the group
 * or withdrew consent); otherwise /users adds. Returns how many rows went.
 */
export async function uploadRows(audienceId: string, token: string, rows: string[][], replace: boolean) {
  const sessionId = randomInt(1, 2 ** 47);
  const batches = Math.max(1, Math.ceil(rows.length / BATCH));
  for (let i = 0; i < batches; i++) {
    const chunk = rows.slice(i * BATCH, (i + 1) * BATCH);
    await graph(`${audienceId}/${replace ? "usersreplace" : "users"}`, {
      token,
      body: {
        session: { session_id: sessionId, batch_seq: i + 1, last_batch_flag: i === batches - 1, estimated_num_total: rows.length },
        payload: { schema: [...AUDIENCE_SCHEMA], data: chunk },
      },
    });
  }
  return rows.length;
}

type Audience = typeof schema.adAudiences.$inferSelect;

async function upsertAudience(businessId: string, sourceKey: string, values: Partial<typeof schema.adAudiences.$inferInsert> & { kind: string; name: string }) {
  const [row] = await db
    .insert(schema.adAudiences)
    .values({ businessId, sourceKey, ...values })
    .onConflictDoUpdate({ target: [schema.adAudiences.businessId, schema.adAudiences.sourceKey], set: { name: values.name } })
    .returning();
  return row;
}

/** Creates the custom audience on Meta when needed and (re)uploads its people. */
async function syncCustomAudience(biz: Business, a: Audience, rows: ContactRow[], description: string) {
  const acct = needAccount(await adsAccount(biz));
  const hashed = rows.map((r) => audienceRow(r, biz.country)).filter((r): r is string[] => !!r);
  await db.update(schema.adAudiences).set({ status: "syncing" }).where(eq(schema.adAudiences.id, a.id));
  try {
    let externalId = a.externalId;
    const fresh = !externalId;
    if (!externalId) {
      if (!hashed.length) throw new AdsError(`Nobody in "${a.name}" has agreed to marketing yet, so there is no one to put in the audience.`);
      const created = await graph<{ id: string }>(`act_${acct.accountId}/customaudiences`, {
        token: acct.token,
        body: { name: `Seseo · ${a.name}`, subtype: "CUSTOM", customer_file_source: "USER_PROVIDED_ONLY", description },
      });
      externalId = created.id;
      await db.update(schema.adAudiences).set({ externalId }).where(eq(schema.adAudiences.id, a.id));
    }
    const uploaded = await uploadRows(externalId!, acct.token, hashed, !fresh);
    const [row] = await db
      .update(schema.adAudiences)
      .set({ externalId, uploaded, status: "ready", lastError: null, syncedAt: new Date() })
      .where(eq(schema.adAudiences.id, a.id))
      .returning();
    return row;
  } catch (e) {
    // syncedAt records the attempt, so the weekly sweep doesn't retry a broken audience every minute.
    await db.update(schema.adAudiences).set({ status: "error", lastError: e instanceof Error ? e.message : String(e), syncedAt: new Date() }).where(eq(schema.adAudiences.id, a.id));
    throw e;
  }
}

const DAY = 86400_000;
const stale = (a: Audience, ms: number) => !a.externalId || a.status !== "ready" || !a.syncedAt || Date.now() - a.syncedAt.getTime() > ms;

/** The audience for a customer group, uploaded (again) when older than a day. */
export async function ensureSegmentAudience(biz: Business, segmentId: string, force = false) {
  const { segment, rows } = await segmentPeople(biz.id, segmentId);
  const a = await upsertAudience(biz.id, `segment:${segmentId}`, { kind: "segment", segmentId, name: segment.name });
  if (!force && !stale(a, DAY)) return a;
  return syncCustomAudience(biz, a, rows, "Customers in a Seseo group who agreed to marketing");
}

/** Everyone who has paid (and agreed to marketing). Refreshed weekly by the sweep. */
export async function ensureBuyersAudience(biz: Business, force = false) {
  const a = await upsertAudience(biz.id, "buyers", { kind: "buyers", name: "Buyers" });
  if (!force && !stale(a, 7 * DAY)) return a;
  return syncCustomAudience(biz, a, await people(buyersWhere(biz.id)), "Paying customers who agreed to marketing, from Seseo");
}

export const MIN_LOOKALIKE_SOURCE = 100;

/** A lookalike of the buyers audience: the `percent`% of Nigeria's Meta users most like them (1–5). */
export async function ensureLookalike(biz: Business, percent: number) {
  if (!Number.isInteger(percent) || percent < 1 || percent > 5) throw new AdsError("Pick a lookalike size from 1% to 5%.");
  const existing = await db.select().from(schema.adAudiences).where(and(eq(schema.adAudiences.businessId, biz.id), eq(schema.adAudiences.sourceKey, `lookalike:${percent}`)));
  if (existing[0]?.externalId) return existing[0];
  const buyers = await ensureBuyersAudience(biz);
  if (buyers.uploaded < MIN_LOOKALIKE_SOURCE)
    throw new AdsError(`A lookalike needs at least ${MIN_LOOKALIKE_SOURCE} buyers who agreed to marketing; you have ${buyers.uploaded}. Use "past buyers" or "everyone" for now.`);
  const acct = needAccount(await adsAccount(biz));
  const a = await upsertAudience(biz.id, `lookalike:${percent}`, { kind: "lookalike", name: `People like your buyers (${percent}%)`, ratio: percent });
  try {
    const created = await graph<{ id: string }>(`act_${acct.accountId}/customaudiences`, {
      token: acct.token,
      body: {
        name: `Seseo · Lookalike ${percent}% of buyers (${biz.country})`,
        subtype: "LOOKALIKE",
        origin_audience_id: buyers.externalId,
        lookalike_spec: { ratio: percent / 100, country: biz.country },
      },
    });
    const [row] = await db.update(schema.adAudiences).set({ externalId: created.id, status: "ready", lastError: null, syncedAt: new Date(), uploaded: buyers.uploaded }).where(eq(schema.adAudiences.id, a.id)).returning();
    return row;
  } catch (e) {
    await db.update(schema.adAudiences).set({ status: "error", lastError: e instanceof Error ? e.message : String(e) }).where(eq(schema.adAudiences.id, a.id));
    throw e;
  }
}

/** Buyers audiences not refreshed for a week (the sweep queues one job each). */
export async function staleBuyerAudiences() {
  return db
    .select({ id: schema.adAudiences.id, businessId: schema.adAudiences.businessId })
    .from(schema.adAudiences)
    .where(and(eq(schema.adAudiences.kind, "buyers"), isNotNull(schema.adAudiences.externalId), sql`coalesce(${schema.adAudiences.syncedAt}, ${schema.adAudiences.createdAt}) < now() - interval '7 days'`))
    .limit(200);
}

export async function refreshAudience(audienceId: string) {
  const [a] = await db.select().from(schema.adAudiences).where(eq(schema.adAudiences.id, audienceId));
  if (!a) return;
  const [biz] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, a.businessId));
  if (a.kind === "buyers") await ensureBuyersAudience(biz, true);
  else if (a.kind === "segment" && a.segmentId) await ensureSegmentAudience(biz, a.segmentId, true);
}
