import { and, eq, sql } from "drizzle-orm";
import { db, schema } from "@/db";

/**
 * WhatsApp per-message pricing. Meta tells us, on each delivered message's status webhook, whether it was
 * billable and its category (marketing, utility, authentication, service). We multiply by the rate for the
 * recipient's country and keep a running total per business per month.
 *
 * Rates are Meta's list prices in USD per delivered message and change every quarter. The defaults below
 * are placeholders to keep the arithmetic working: set the real rate card with WHATSAPP_RATES_JSON (see
 * DECISIONS.md #2), e.g. {"NG":{"marketing":0.0516,"utility":0.0067,"authentication":0.0067,"service":0}}.
 */
export type Rates = Record<string, Record<string, number>>;

export const DEFAULT_RATES: Rates = {
  // Nigeria (country code 234). Unverified placeholders: confirm against Meta's current rate card.
  NG: { marketing: 0.0516, utility: 0.0067, authentication: 0.0067, authentication_international: 0.0067, service: 0, referral_conversion: 0 },
  DEFAULT: { marketing: 0.06, utility: 0.008, authentication: 0.008, authentication_international: 0.008, service: 0, referral_conversion: 0 },
};

export function rates(env: Record<string, string | undefined> = process.env): Rates {
  const raw = env.WHATSAPP_RATES_JSON;
  if (!raw) return DEFAULT_RATES;
  try {
    const parsed = JSON.parse(raw) as Rates;
    return { ...DEFAULT_RATES, ...parsed };
  } catch {
    console.error("[whatsapp-costs] WHATSAPP_RATES_JSON is not valid JSON; using defaults");
    return DEFAULT_RATES;
  }
}

/** Country from an international number. Only the markets we sell in are mapped; others use DEFAULT. */
const PREFIX: Array<[string, string]> = [
  ["234", "NG"], ["233", "GH"], ["254", "KE"], ["27", "ZA"], ["44", "GB"], ["1", "US"],
];
export function countryOf(number: string | undefined | null) {
  const d = (number ?? "").replace(/\D/g, "");
  return PREFIX.find(([p]) => d.startsWith(p))?.[1] ?? "DEFAULT";
}

/** Cost of one message in micro-units (1 USD = 1,000,000). Non-billable messages cost nothing. */
export function costMicros(p: { billable: boolean; category: string }, recipient: string | undefined | null, table: Rates = rates()) {
  if (!p.billable) return 0;
  const country = countryOf(recipient);
  const r = table[country] ?? table.DEFAULT;
  const rate = r[p.category] ?? table.DEFAULT[p.category] ?? 0;
  return Math.round(rate * 1_000_000);
}

/**
 * Records pricing for a message the first time Meta reports it (status webhooks repeat: sent, delivered,
 * read). Returns the cost recorded, or null when it was already recorded or the message isn't ours.
 */
export async function recordPricing(channelId: string, externalId: string, pricing: { billable: boolean; category: string; model?: string }, recipient?: string) {
  const cost = costMicros(pricing, recipient);
  const updated = await db
    .update(schema.messages)
    .set({ pricing: { ...pricing, costMicros: cost, currency: "USD" } })
    .where(and(eq(schema.messages.channelId, channelId), eq(schema.messages.externalId, externalId), sql`${schema.messages.pricing} is null`))
    .returning({ businessId: schema.messages.businessId });
  const row = updated[0];
  if (!row) return null;
  const month = new Date().toISOString().slice(0, 7);
  await db.execute(sql`
    insert into messaging_costs (business_id, month, channel_kind, category, messages, billable, cost_micros, currency)
    values (${row.businessId}, ${month}, 'whatsapp', ${pricing.category}, 1, ${pricing.billable ? 1 : 0}, ${cost}, 'USD')
    on conflict (business_id, month, channel_kind, category) do update set
      messages = messaging_costs.messages + 1,
      billable = messaging_costs.billable + excluded.billable,
      cost_micros = messaging_costs.cost_micros + excluded.cost_micros`);
  await maybeAlertBudget(row.businessId).catch((e) => console.error("[whatsapp-costs] alert", e));
  return cost;
}

/** This month's (or a given month's) WhatsApp spend for a business, by category. */
export async function monthlyCosts(businessId: string, month = new Date().toISOString().slice(0, 7)) {
  const rows = await db.select().from(schema.messagingCosts).where(and(eq(schema.messagingCosts.businessId, businessId), eq(schema.messagingCosts.month, month)));
  const total = rows.reduce((s, r) => s + r.costMicros, 0);
  return { month, rows, totalMicros: total, totalUsd: total / 1_000_000, messages: rows.reduce((s, r) => s + r.messages, 0) };
}

/** USD to naira for display only; set USD_NGN_RATE (DECISIONS.md #3). */
export function toNaira(usd: number, env: Record<string, string | undefined> = process.env) {
  const rate = Number(env.USD_NGN_RATE ?? 1600);
  return Math.round(usd * (Number.isFinite(rate) && rate > 0 ? rate : 1600) * 100); // kobo
}

export const usd = (micros: number) => `US$${(micros / 1_000_000).toFixed(2)}`;

/** Spent so far this month, the budget, and what a paid template would cost (estimated by category). */
export async function budgetState(businessId: string, month = new Date().toISOString().slice(0, 7)) {
  const [b] = await db.select({ budget: schema.businesses.waBudgetMicros, alerted: schema.businesses.waBudgetAlerted }).from(schema.businesses).where(eq(schema.businesses.id, businessId));
  const r = await db.execute<{ c: number }>(sql`select coalesce(sum(cost_micros),0)::bigint as c from messaging_costs where business_id = ${businessId} and month = ${month}`);
  const spent = Number(r.rows[0]?.c ?? 0);
  return { spent, budget: b?.budget ?? null, alerted: b?.alerted ?? null, month };
}

/**
 * May this paid template go out? Templates are estimated at their category's rate (utility unless the
 * channel says otherwise). Free-form replies inside the window are never checked: customer service
 * must not stop because of a budget.
 */
export async function templateAllowed(businessId: string, category: string, recipient: string | null | undefined) {
  const st = await budgetState(businessId);
  if (st.budget === null) return { ok: true as const, ...st };
  const estimate = costMicros({ billable: true, category }, recipient);
  if (st.spent + estimate > st.budget) return { ok: false as const, ...st, estimate };
  return { ok: true as const, ...st, estimate };
}

/** Once a month, tell the owner when 80% of the WhatsApp budget is used. */
export async function maybeAlertBudget(businessId: string) {
  const st = await budgetState(businessId);
  if (st.budget === null || st.budget <= 0 || st.alerted === st.month || st.spent < st.budget * 0.8) return false;
  const claimed = await db
    .update(schema.businesses)
    .set({ waBudgetAlerted: st.month })
    .where(and(eq(schema.businesses.id, businessId), sql`${schema.businesses.waBudgetAlerted} is distinct from ${st.month}`))
    .returning({ id: schema.businesses.id });
  if (!claimed.length) return false;
  const { notifyOwner } = await import("@/lib/notify");
  await notifyOwner(businessId, "WhatsApp budget 80% used", `🧾 WhatsApp charges this month: ${usd(st.spent)} of your ${usd(st.budget)} budget (${Math.round((st.spent / st.budget) * 100)}%). When it is reached, paid templates (follow-ups, reminders outside the 24-hour window) pause; replies to customers carry on. Change the budget in Settings.`);
  return true;
}
