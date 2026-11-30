import { and, eq, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { chat, llmAvailable, textOf } from "@/lib/ai/llm";
import { adDay } from "@/lib/meta-ads/insights";
import { formatMoney } from "@/lib/money";
import { toNaira, usd } from "@/lib/whatsapp-costs";
import { addDays, localDay, zonedToUtc } from "@/lib/time";

/**
 * The money brief: what happened in the business yesterday and what needs the owner today, in one
 * message they can read on WhatsApp before getting out of bed.
 */

export type BriefFigures = {
  day: string;
  currency: string;
  collected: number;
  collectedPrev: number;
  ordersPaid: number;
  newOrders: number;
  pipeline: number; // unpaid balances on open orders
  overdueInstalments: { count: number; amount: number };
  pendingTransfers: number;
  conversations: number;
  newCustomers: number;
  aiHandledPercent: number;
  needsHuman: number;
  byChannel: Record<string, number>;
  bookingsToday: number;
  bookingsYesterday: number;
  noShows: number;
  topProducts: Array<{ name: string; qty: number; revenue: number }>;
  topSource: { label: string; revenue: number } | null;
  birthdaysToday: string[];
  followUpsDue: number;
  postsToday: number;
  /** Yesterday's ad spend (Meta insights), chats started by ads, and paid sales Seseo traced to ads. */
  adSpend: number;
  adRevenue: number;
  adConversations?: number;
  adOrders?: number;
  slowestReplyMin: number | null;
  /** WhatsApp charges so far this month, in USD micro-units (lib/whatsapp-costs.ts). */
  whatsappCostMicros: number;
};

export async function briefFigures(businessId: string, now = new Date()): Promise<BriefFigures> {
  const [biz] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, businessId));
  const tz = biz.timezone;
  const today = localDay(now, tz);
  const day = addDays(today, -1);
  const from = zonedToUtc(day, "00:00", tz);
  const to = zonedToUtc(today, "00:00", tz);
  const prevFrom = zonedToUtc(addDays(day, -7), "00:00", tz);
  const prevTo = zonedToUtc(addDays(day, -6), "00:00", tz);
  const tomorrow = zonedToUtc(addDays(today, 1), "00:00", tz);
  const n = (v: unknown) => Number(v ?? 0);

  const q = async <T extends Record<string, unknown>>(query: ReturnType<typeof sql>) => (await db.execute<T>(query)).rows;

  const [paid] = await q<{ total: number; n: number }>(sql`select coalesce(sum(amount),0)::bigint as total, count(distinct order_id)::int as n from payments where business_id = ${businessId} and status = 'paid' and paid_at >= ${from} and paid_at < ${to}`);
  const [paidPrev] = await q<{ total: number }>(sql`select coalesce(sum(amount),0)::bigint as total from payments where business_id = ${businessId} and status = 'paid' and paid_at >= ${prevFrom} and paid_at < ${prevTo}`);
  const [newOrders] = await q<{ n: number }>(sql`select count(*)::int as n from orders where business_id = ${businessId} and created_at >= ${from} and created_at < ${to}`);
  const [pipeline] = await q<{ v: number }>(sql`select coalesce(sum(total - paid),0)::bigint as v from orders where business_id = ${businessId} and status in ('pending','part_paid')`);
  const [overdue] = await q<{ c: number; a: number }>(sql`
    select count(*)::int as c, coalesce(sum((s->>'amount')::bigint),0)::bigint as a
    from orders o, jsonb_array_elements(o.schedule) s
    where o.business_id = ${businessId} and o.status = 'part_paid' and s->>'paidAt' is null and (s->>'due')::date < ${today}::date`);
  const [pendingTransfers] = await q<{ n: number }>(sql`select count(*)::int as n from payments where business_id = ${businessId} and status = 'pending_review'`);
  const convs = await q<{ kind: string; n: number }>(sql`
    select ch.kind, count(distinct m.conversation_id)::int as n from messages m join channels ch on ch.id = m.channel_id
    where m.business_id = ${businessId} and m.direction = 'in' and m.created_at >= ${from} and m.created_at < ${to} group by ch.kind`);
  const [newCustomers] = await q<{ n: number }>(sql`select count(*)::int as n from contacts where business_id = ${businessId} and created_at >= ${from} and created_at < ${to}`);
  const [authors] = await q<{ ai: number; human: number }>(sql`
    select count(*) filter (where author = 'ai')::int as ai, count(*) filter (where author = 'human')::int as human
    from messages where business_id = ${businessId} and direction = 'out' and created_at >= ${from} and created_at < ${to}`);
  const [needsHuman] = await q<{ n: number }>(sql`select count(*)::int as n from conversations where business_id = ${businessId} and status = 'needs_human'`);
  const [bk] = await q<{ today: number; yesterday: number; noshow: number }>(sql`
    select count(*) filter (where starts_at >= ${to} and starts_at < ${tomorrow} and status in ('requested','confirmed'))::int as today,
           count(*) filter (where created_at >= ${from} and created_at < ${to})::int as yesterday,
           count(*) filter (where starts_at >= ${from} and starts_at < ${to} and status = 'no_show')::int as noshow
    from bookings where business_id = ${businessId}`);
  const top = await q<{ name: string; qty: number; revenue: number }>(sql`
    select i->>'name' as name, sum((i->>'qty')::int)::int as qty, sum((i->>'qty')::int * (i->>'unitPrice')::bigint)::bigint as revenue
    from orders o, jsonb_array_elements(o.items) i
    where o.business_id = ${businessId} and o.status in ('paid','part_paid') and o.updated_at >= ${from} and o.updated_at < ${to}
    group by 1 order by revenue desc limit 3`);
  const [source] = await q<{ label: string; revenue: number }>(sql`
    select coalesce(o.attribution->'referral'->>'headline', o.attribution->>'channel', 'direct') as label, sum(p.amount)::bigint as revenue
    from payments p join orders o on o.id = p.order_id
    where p.business_id = ${businessId} and p.status = 'paid' and p.paid_at >= ${from} and p.paid_at < ${to}
    group by 1 order by revenue desc limit 1`);
  const bdays = await db
    .select({ name: schema.contacts.name })
    .from(schema.contacts)
    .where(and(eq(schema.contacts.businessId, businessId), sql`to_char(${schema.contacts.birthday}, 'MM-DD') = ${today.slice(5)}`))
    .limit(20);
  const [fu] = await q<{ n: number }>(sql`select count(*)::int as n from follow_ups where business_id = ${businessId} and status = 'pending' and due_at < ${tomorrow}`);
  const [postsToday] = await q<{ n: number }>(sql`select count(*)::int as n from posts where business_id = ${businessId} and scheduled_at >= ${to} and scheduled_at < ${tomorrow}`);
  const ads = await adDay(businessId, day, tz);
  const [slow] = await q<{ m: number | null }>(sql`
    select max(extract(epoch from (r.created_at - i.created_at)) / 60)::int as m
    from messages i join lateral (select created_at from messages o where o.conversation_id = i.conversation_id and o.direction = 'out' and o.created_at > i.created_at order by created_at limit 1) r on true
    where i.business_id = ${businessId} and i.direction = 'in' and i.created_at >= ${from} and i.created_at < ${to}`);

  const [wa] = await q<{ c: number }>(sql`select coalesce(sum(cost_micros),0)::bigint as c from messaging_costs where business_id = ${businessId} and month = ${day.slice(0, 7)}`);
  const ai = n(authors?.ai);
  const human = n(authors?.human);
  return {
    day,
    currency: biz.currency,
    collected: n(paid?.total),
    collectedPrev: n(paidPrev?.total),
    ordersPaid: n(paid?.n),
    newOrders: n(newOrders?.n),
    pipeline: n(pipeline?.v),
    overdueInstalments: { count: n(overdue?.c), amount: n(overdue?.a) },
    pendingTransfers: n(pendingTransfers?.n),
    conversations: convs.reduce((s, r) => s + n(r.n), 0),
    newCustomers: n(newCustomers?.n),
    aiHandledPercent: ai + human ? Math.round((ai / (ai + human)) * 100) : 0,
    needsHuman: n(needsHuman?.n),
    byChannel: Object.fromEntries(convs.map((r) => [r.kind, n(r.n)])),
    bookingsToday: n(bk?.today),
    bookingsYesterday: n(bk?.yesterday),
    noShows: n(bk?.noshow),
    topProducts: top.map((t) => ({ name: t.name, qty: n(t.qty), revenue: n(t.revenue) })),
    topSource: source ? { label: source.label, revenue: n(source.revenue) } : null,
    birthdaysToday: bdays.map((b) => b.name ?? "A customer"),
    followUpsDue: n(fu?.n),
    postsToday: n(postsToday?.n),
    adSpend: ads.spend,
    adRevenue: ads.revenue,
    adConversations: ads.conversations,
    adOrders: ads.orders,
    slowestReplyMin: slow?.m === null || slow?.m === undefined ? null : n(slow.m),
    whatsappCostMicros: n(wa?.c),
  };
}

/** Plain-words version, always available, and what the model starts from. */
export function briefText(f: BriefFigures, businessName: string) {
  const m = (v: number) => formatMoney(v, f.currency);
  const change = f.collectedPrev ? Math.round(((f.collected - f.collectedPrev) / f.collectedPrev) * 100) : null;
  const lines = [
    `Good morning! Your money brief for ${businessName}, ${f.day}:`,
    `💰 Collected ${m(f.collected)} from ${f.ordersPaid} order${f.ordersPaid === 1 ? "" : "s"}${change !== null ? ` (${change >= 0 ? "+" : ""}${change}% on the same day last week)` : ""}.`,
    `🧾 ${f.newOrders} new order${f.newOrders === 1 ? "" : "s"}; ${m(f.pipeline)} still to collect on open orders.`,
  ];
  if (f.overdueInstalments.count) lines.push(`⏰ ${f.overdueInstalments.count} instalment${f.overdueInstalments.count === 1 ? "" : "s"} overdue (${m(f.overdueInstalments.amount)}). Reminders are going out.`);
  if (f.pendingTransfers) lines.push(`🏦 ${f.pendingTransfers} bank transfer${f.pendingTransfers === 1 ? "" : "s"} waiting for you to confirm against your bank statement.`);
  lines.push(
    `💬 ${f.conversations} customer conversation${f.conversations === 1 ? "" : "s"}${Object.keys(f.byChannel).length ? ` (${Object.entries(f.byChannel).map(([k, v]) => `${k} ${v}`).join(", ")})` : ""}, ${f.newCustomers} new customer${f.newCustomers === 1 ? "" : "s"}. The agent wrote ${f.aiHandledPercent}% of replies.`,
  );
  if (f.needsHuman) lines.push(`🙋 ${f.needsHuman} chat${f.needsHuman === 1 ? "" : "s"} need a person.`);
  if (f.topProducts.length) lines.push(`🏆 Best seller: ${f.topProducts[0].name} (${f.topProducts[0].qty}, ${m(f.topProducts[0].revenue)}).`);
  if (f.topSource && f.topSource.revenue) lines.push(`📣 Most money came from: ${f.topSource.label}.`);
  if (f.bookingsToday) lines.push(`📅 ${f.bookingsToday} booking${f.bookingsToday === 1 ? "" : "s"} today.`);
  if (f.noShows) lines.push(`🚫 ${f.noShows} no-show${f.noShows === 1 ? "" : "s"} yesterday; the agent will offer them a new time.`);
  if (f.birthdaysToday.length) lines.push(`🎂 Birthdays today: ${f.birthdaysToday.slice(0, 5).join(", ")}${f.birthdaysToday.length > 5 ? ` and ${f.birthdaysToday.length - 5} more` : ""}.`);
  if (f.postsToday) lines.push(`📲 ${f.postsToday} post${f.postsToday === 1 ? "" : "s"} scheduled today.`);
  if (f.adSpend || f.adRevenue) {
    const roas = f.adSpend ? ` (return ${(f.adRevenue / f.adSpend).toFixed(1)}× what you spent)` : "";
    const chats = f.adConversations ? `, ${f.adConversations} chat${f.adConversations === 1 ? "" : "s"} started` : "";
    lines.push(`📈 Ads: ${m(f.adSpend)} spent${chats}; ${m(f.adRevenue)} paid from ${f.adOrders ?? 0} sale${f.adOrders === 1 ? "" : "s"} traced to ads${roas}.`);
  }
  if (f.whatsappCostMicros > 0) lines.push(`🧾 WhatsApp charges this month so far: about ${m(toNaira(f.whatsappCostMicros / 1_000_000))} (${usd(f.whatsappCostMicros)}).`);
  if (f.slowestReplyMin !== null && f.slowestReplyMin > 30) lines.push(`🐢 Slowest reply yesterday took ${f.slowestReplyMin} minutes.`);
  return lines.join("\n");
}

export async function buildBrief(businessId: string, now = new Date()) {
  const [biz] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, businessId));
  const figures = await briefFigures(businessId, now);
  let narrative = briefText(figures, biz.name);
  if (llmAvailable()) {
    try {
      const r = await chat({
        system:
          "You write a business owner's morning money brief for WhatsApp. Use only the figures given; never invent numbers. Keep the emoji lines, at most 12 lines, then end with the single most valuable action for today in one sentence starting with 'Today:'.",
        messages: [{ role: "user", content: `${narrative}\n\nFigures: ${JSON.stringify(figures)}` }],
        fast: true,
        maxTokens: 500,
      });
      narrative = textOf(r.content) || narrative;
    } catch (e) {
      console.error("[brief] model failed", e instanceof Error ? e.message : e);
    }
  }
  const [row] = await db
    .insert(schema.briefs)
    .values({ businessId, day: figures.day, figures, narrative })
    .onConflictDoUpdate({ target: [schema.briefs.businessId, schema.briefs.day], set: { figures, narrative, createdAt: new Date() } })
    .returning();
  return row;
}

/** Businesses whose local brief hour is now and that have no brief for yesterday yet. */
export async function businessesDueForBrief(now = new Date()) {
  const all = await db.select({ id: schema.businesses.id, tz: schema.businesses.timezone, hour: schema.businesses.briefHour }).from(schema.businesses);
  const due: string[] = [];
  for (const b of all) {
    const h = Number(new Intl.DateTimeFormat("en-US", { timeZone: b.tz, hour: "numeric", hourCycle: "h23" }).format(now));
    if (h !== b.hour) continue;
    const day = addDays(localDay(now, b.tz), -1);
    const [existing] = await db.select({ id: schema.briefs.id }).from(schema.briefs).where(and(eq(schema.briefs.businessId, b.id), eq(schema.briefs.day, day)));
    if (!existing) due.push(b.id);
  }
  return due;
}


/** Businesses due now, grouped by who receives their brief, so an owner of several gets one message. */
export async function dueBriefGroups(now = new Date()) {
  const ids = await businessesDueForBrief(now);
  if (!ids.length) return [];
  const rows = await db.select({ id: schema.businesses.id, briefTo: schema.businesses.briefTo, accountId: schema.businesses.accountId }).from(schema.businesses);
  const groups = new Map<string, string[]>();
  for (const id of ids) {
    const b = rows.find((r) => r.id === id)!;
    const to = (b.briefTo ?? {}) as { whatsapp?: string; email?: string };
    const key = `${b.accountId}:${to.whatsapp ?? ""}:${(to.email ?? "").toLowerCase()}`;
    groups.set(key, [...(groups.get(key) ?? []), id]);
  }
  return [...groups.values()];
}

/** One message for several businesses: the total first, then each business's own lines. */
export function combinedBrief(parts: Array<{ name: string; figures: BriefFigures; narrative: string }>) {
  if (parts.length === 1) return parts[0].narrative;
  const byCurrency = new Map<string, number>();
  for (const p of parts) byCurrency.set(p.figures.currency, (byCurrency.get(p.figures.currency) ?? 0) + p.figures.collected);
  const total = [...byCurrency.entries()].map(([c, v]) => formatMoney(v, c)).join(" + ");
  const needs = parts.reduce((s, p) => s + p.figures.needsHuman + p.figures.pendingTransfers, 0);
  const head = [`Good morning! Your money brief for ${parts.length} businesses, ${parts[0].figures.day}:`, `💰 Collected ${total} in total.${needs ? ` 🙋 ${needs} thing${needs === 1 ? "" : "s"} need you.` : ""}`];
  const sections = parts.map((p) => `— ${p.name} —\n${p.narrative.split("\n").filter((l) => !/^Good morning/.test(l)).join("\n")}`);
  return [...head, "", ...sections].join("\n");
}
