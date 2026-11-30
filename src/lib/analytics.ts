import { sql, type SQL } from "drizzle-orm";
import { db } from "@/db";
import { formatMoney } from "@/lib/money";
import { can } from "@/lib/permissions";
import { addDays, localDay } from "@/lib/time";
import { toNaira } from "@/lib/whatsapp-costs";

/**
 * The Performance dashboard's figures: money, the sales funnel, the agent, customers, channels, products,
 * bookings, content and ads, for one business or all of an owner's businesses.
 *
 * Every query is plain parameterised SQL scoped to an explicit list of business ids (`Scope`), and every
 * "day" is a local day in each business's own timezone: a payment at 23:30 UTC on 1 March counts on
 * 2 March in Lagos. Periods are inclusive local dates ("2026-11-01".."2026-11-30"); the SQL turns them
 * into instants per business with `(day::timestamp at time zone business.timezone)`.
 *
 * Money is minor units (kobo). Each section returns its headline figures, the tables behind its charts
 * (the same tables the CSV export writes) and one plain-language insight per figure, computed by rules.
 */

// ---------------------------------------------------------------- scope and period

export type Scope = { businessIds: string[]; names: Record<string, string>; currency: string; now: Date };
export type Window = { from: string; to: string };
export type Period = Window & { days: number; preset: string; prev: Window; label: string };

export const PRESETS = ["7", "30", "90"] as const;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DAYS = 366;

/** Turns ?period=7|30|90|custom&from&to into inclusive local days, plus the same-length period before it. */
export function resolvePeriod(params: { period?: string; from?: string; to?: string }, tz: string, now = new Date()): Period {
  const today = localDay(now, tz);
  let from: string;
  let to: string;
  let preset = params.period ?? "30";
  if (preset === "custom" && params.from && params.to && DAY_RE.test(params.from) && DAY_RE.test(params.to)) {
    [from, to] = params.from <= params.to ? [params.from, params.to] : [params.to, params.from];
    if (to > today) to = today;
    if (from > to) from = to;
    if (daysBetween(from, to) > MAX_DAYS) from = addDays(to, -(MAX_DAYS - 1));
  } else {
    if (!(PRESETS as readonly string[]).includes(preset)) preset = "30";
    to = today;
    from = addDays(today, -(Number(preset) - 1));
  }
  const days = daysBetween(from, to);
  const prev = { from: addDays(from, -days), to: addDays(from, -1) };
  const label = preset === "custom" ? `${from} to ${to}` : `Last ${preset} days`;
  return { from, to, days, preset, prev, label };
}

/** Inclusive number of days from one local date to another. */
export function daysBetween(from: string, to: string) {
  return Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86400_000) + 1;
}

export function dayList(w: Window) {
  const out: string[] = [];
  for (let d = w.from; d <= w.to; d = addDays(d, 1)) out.push(d);
  return out;
}

/**
 * The businesses this person may see figures for: every business in accounts where their role has
 * brief.read, limited to the businesses their membership names (empty = all). Oldest first.
 */
export async function performanceBusinesses(userId: string) {
  const r = await db.execute<{ id: string; name: string; currency: string; timezone: string; role: string; business_ids: string[] }>(sql`
    select b.id, b.name, b.currency, b.timezone, m.role, m.business_ids
    from memberships m join businesses b on b.account_id = m.account_id
    where m.user_id = ${userId}
    order by b.created_at, b.name`);
  return r.rows
    .filter((b) => can(b.role, "brief.read") && (!b.business_ids?.length || b.business_ids.includes(b.id)))
    .map(({ id, name, currency, timezone }) => ({ id, name, currency, timezone }));
}

// ---------------------------------------------------------------- tables (page + CSV)

export type ColumnKind = "text" | "int" | "money" | "pct" | "hours" | "minutes" | "usd";
export type Column = { key: string; label: string; kind: ColumnKind };
export type Table = { key: string; title: string; columns: Column[]; rows: Array<Record<string, string | number | null>> };

const col = (key: string, label: string, kind: ColumnKind = "text"): Column => ({ key, label, kind });

/** Spreadsheet cells starting with = + - @ run as formulas in Excel; prefix them so they stay text. */
export function csvCell(v: unknown) {
  let s = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function tablesToCsv(tables: Table[], currency: string) {
  const out: string[] = [];
  for (const t of tables) {
    if (tables.length > 1) out.push(csvCell(t.title));
    out.push(t.columns.map((c) => csvCell(c.kind === "money" ? `${c.label} (${currency})` : c.kind === "usd" ? `${c.label} (USD)` : c.label)).join(","));
    for (const r of t.rows) {
      out.push(
        t.columns
          .map((c) => {
            const v = r[c.key];
            if (v === null || v === undefined) return "";
            if (c.kind === "money") return csvCell((Number(v) / 100).toFixed(2));
            if (c.kind === "usd") return csvCell((Number(v) / 1_000_000).toFixed(4));
            if (c.kind === "pct") return csvCell(Number(v).toFixed(1));
            if (c.kind === "hours" || c.kind === "minutes") return csvCell(Number(v).toFixed(1));
            return csvCell(v);
          })
          .join(","),
      );
    }
    if (tables.length > 1) out.push("");
  }
  return "﻿" + out.join("\r\n") + "\r\n";
}

// ---------------------------------------------------------------- SQL helpers

const n = (v: unknown) => (v === null || v === undefined ? 0 : Number(v));
const nn = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const pct = (part: number, whole: number) => (whole > 0 ? (part / whole) * 100 : 0);
const round1 = (v: number) => Math.round(v * 10) / 10;

async function rows<T extends Record<string, unknown>>(q: SQL) {
  return (await db.execute<T>(q)).rows;
}

/** `with biz(id, tz), w(d0, d1)`: the businesses in scope with their timezones, and the window's local days. */
function withScope(s: Scope, w: Window, more?: SQL) {
  const ids = sql.join(s.businessIds.map((i) => sql`${i}`), sql`, `);
  return sql`with biz as (select id, timezone as tz, name from businesses where id in (${ids})),
    w as (select ${w.from}::date as d0, ${w.to}::date as d1)${more ? sql`, ${more}` : sql``}`;
}

/** The instant column falls inside the window's local days, in that row's business's timezone. */
const inW = (c: SQL) => sql`${c} >= (w.d0::timestamp at time zone biz.tz) and ${c} < ((w.d1 + 1)::timestamp at time zone biz.tz)`;
/** Local day of an instant in that row's business's timezone. */
const dayOf = (c: SQL) => sql`to_char((${c} at time zone biz.tz)::date, 'YYYY-MM-DD')`;

const REPLY = sql`m.direction = 'out' and m.author in ('ai','human') and m.status not in ('draft','discarded','failed')`;

/** Channel kind of a paid order: its conversation's channel, else what the order was attributed to. */
const ORDER_CHANNEL = sql`coalesce(ch.kind, o.attribution->>'channel', 'other')`;

// ---------------------------------------------------------------- labels

export const CHANNEL_LABEL: Record<string, string> = {
  whatsapp: "WhatsApp", instagram: "Instagram", messenger: "Facebook", tiktok: "TikTok", linkedin: "LinkedIn",
  email: "Email", webchat: "Website", telegram: "Telegram", sms: "SMS", other: "Other",
};
export const channelLabel = (k: string) => CHANNEL_LABEL[k] ?? k;
export const PROVIDER_LABEL: Record<string, string> = { paystack: "Paystack", flutterwave: "Flutterwave", transfer: "Bank transfer", cash: "Cash", pos: "POS" };
export const LANGUAGE_LABEL: Record<string, string> = { en: "English", pcm: "Pidgin", yo: "Yoruba", ha: "Hausa", ig: "Igbo", fr: "French" };

const plural = (v: number, one: string, many = `${one}s`) => `${v.toLocaleString("en-NG")} ${v === 1 ? one : many}`;
const pctText = (v: number) => (v > 0 && v < 1 ? `${round1(v)}%` : `${Math.round(v)}%`);
/** "29 Nov" for a local date. */
export const dayText = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

/** "+12%" / "-5%" / null when there is nothing to compare with. */
export function change(cur: number, prev: number) {
  if (!prev) return null;
  return Math.round(((cur - prev) / Math.abs(prev)) * 100);
}
const changeWords = (cur: number, prev: number, what = "the previous period") => {
  const c = change(cur, prev);
  if (c === null) return cur ? `nothing to compare with in ${what}` : "";
  if (c === 0) return `the same as ${what}`;
  return `${c > 0 ? "up" : "down"} ${Math.abs(c)}% on ${what}`;
};

// ---------------------------------------------------------------- 1. money

export type MoneySection = Awaited<ReturnType<typeof moneySection>>;

export async function moneySection(s: Scope, p: Period, compare = true) {
  const money = (v: number) => formatMoney(v, s.currency, { compact: true });
  const totals = async (w: Window) => {
    const [r] = await rows<{ collected: number; payments: number; created: number; created_value: number; created_paid: number; refunds: number; refund_n: number }>(sql`
      ${withScope(s, w)}
      select
        (select coalesce(sum(x.amount),0)::bigint from payments x join biz on biz.id = x.business_id cross join w where x.status = 'paid' and ${inW(sql`x.paid_at`)}) as collected,
        (select count(*)::int from payments x join biz on biz.id = x.business_id cross join w where x.status = 'paid' and ${inW(sql`x.paid_at`)}) as payments,
        (select count(*)::int from orders o join biz on biz.id = o.business_id cross join w where o.status <> 'cancelled' and ${inW(sql`o.created_at`)}) as created,
        (select coalesce(sum(o.total),0)::bigint from orders o join biz on biz.id = o.business_id cross join w where o.status <> 'cancelled' and ${inW(sql`o.created_at`)}) as created_value,
        (select coalesce(sum(least(o.paid, o.total)),0)::bigint from orders o join biz on biz.id = o.business_id cross join w where o.status <> 'cancelled' and ${inW(sql`o.created_at`)}) as created_paid,
        (select coalesce(sum(x.amount),0)::bigint from payments x join biz on biz.id = x.business_id cross join w where x.status = 'refunded' and ${inW(sql`coalesce(x.paid_at, x.created_at)`)}) as refunds,
        (select count(*)::int from payments x join biz on biz.id = x.business_id cross join w where x.status = 'refunded' and ${inW(sql`coalesce(x.paid_at, x.created_at)`)}) as refund_n`);
    const [op] = await rows<{ n: number; value: number }>(sql`
      ${withScope(s, w, sql`op as (select o.id, o.business_id, o.total, max(x.paid_at) as paid_at from orders o join payments x on x.order_id = o.id and x.status = 'paid'
        where o.business_id in (select id from biz) and o.status = 'paid' group by o.id)`)}
      select count(*)::int as n, coalesce(sum(op.total),0)::bigint as value from op join biz on biz.id = op.business_id cross join w where ${inW(sql`op.paid_at`)}`);
    return {
      collected: n(r.collected),
      payments: n(r.payments),
      ordersCreated: n(r.created),
      createdValue: n(r.created_value),
      ordersPaid: n(op.n),
      paidValue: n(op.value),
      aov: n(op.n) ? Math.round(n(op.value) / n(op.n)) : 0,
      collectionRate: round1(pct(n(r.created_paid), n(r.created_value))),
      refunds: n(r.refunds),
      refundCount: n(r.refund_n),
    };
  };
  const cur = await totals(p);
  const prev = compare ? await totals(p.prev) : null;

  const daily = async (w: Window) => {
    const pay = await rows<{ day: string; v: number }>(sql`
      ${withScope(s, w)} select ${dayOf(sql`x.paid_at`)} as day, sum(x.amount)::bigint as v
      from payments x join biz on biz.id = x.business_id cross join w where x.status = 'paid' and ${inW(sql`x.paid_at`)} group by 1`);
    const created = await rows<{ day: string; v: number }>(sql`
      ${withScope(s, w)} select ${dayOf(sql`o.created_at`)} as day, count(*)::int as v
      from orders o join biz on biz.id = o.business_id cross join w where o.status <> 'cancelled' and ${inW(sql`o.created_at`)} group by 1`);
    const paid = await rows<{ day: string; v: number }>(sql`
      ${withScope(s, w, sql`op as (select o.id, o.business_id, max(x.paid_at) as paid_at from orders o join payments x on x.order_id = o.id and x.status = 'paid'
        where o.business_id in (select id from biz) and o.status = 'paid' group by o.id)`)}
      select ${dayOf(sql`op.paid_at`)} as day, count(*)::int as v from op join biz on biz.id = op.business_id cross join w where ${inW(sql`op.paid_at`)} group by 1`);
    const map = (r: Array<{ day: string; v: number }>) => new Map(r.map((x) => [x.day, n(x.v)]));
    const [mp, mc, mo] = [map(pay), map(created), map(paid)];
    return dayList(w).map((day) => ({ day, collected: mp.get(day) ?? 0, ordersCreated: mc.get(day) ?? 0, ordersPaid: mo.get(day) ?? 0 }));
  };
  const days = await daily(p);
  const prevDays = compare ? await daily(p.prev) : null;

  const [owed] = await rows<{ open: number; balance: number; overdue_n: number; overdue_v: number }>(sql`
    ${withScope(s, p)}
    select
      (select count(*)::int from orders o where o.business_id in (select id from biz) and o.status in ('pending','part_paid')) as open,
      (select coalesce(sum(o.total - o.paid),0)::bigint from orders o where o.business_id in (select id from biz) and o.status in ('pending','part_paid')) as balance,
      (select count(*)::int from orders o join biz on biz.id = o.business_id, jsonb_array_elements(o.schedule) si
        where o.status = 'part_paid' and si->>'paidAt' is null and (si->>'due')::date < (${s.now}::timestamptz at time zone biz.tz)::date) as overdue_n,
      (select coalesce(sum((si->>'amount')::bigint),0)::bigint from orders o join biz on biz.id = o.business_id, jsonb_array_elements(o.schedule) si
        where o.status = 'part_paid' and si->>'paidAt' is null and (si->>'due')::date < (${s.now}::timestamptz at time zone biz.tz)::date) as overdue_v`);

  const methods = await rows<{ provider: string; v: number; c: number }>(sql`
    ${withScope(s, p)} select x.provider, sum(x.amount)::bigint as v, count(*)::int as c
    from payments x join biz on biz.id = x.business_id cross join w where x.status = 'paid' and ${inW(sql`x.paid_at`)} group by 1 order by 2 desc`);
  const methodRows = methods.map((m) => ({ method: PROVIDER_LABEL[m.provider] ?? m.provider, key: m.provider, payments: n(m.c), amount: n(m.v), share: round1(pct(n(m.v), cur.collected)) }));

  const overdueList = await rows<{ business: string; reference: string; customer: string | null; due: string; amount: number }>(sql`
    ${withScope(s, p)}
    select biz.name as business, o.reference, ct.name as customer, si->>'due' as due, (si->>'amount')::bigint as amount
    from orders o join biz on biz.id = o.business_id join contacts ct on ct.id = o.contact_id, jsonb_array_elements(o.schedule) si
    where o.status = 'part_paid' and si->>'paidAt' is null and (si->>'due')::date < (${s.now}::timestamptz at time zone biz.tz)::date
    order by si->>'due' limit 50`);

  const insights: Record<string, string> = {};
  insights.collected = cur.collected
    ? `You collected ${money(cur.collected)} from ${plural(cur.payments, "payment")}${prev ? `, ${changeWords(cur.collected, prev.collected)}` : ""}.`
    : "No money came in during this period.";
  const best = [...days].sort((a, b) => b.collected - a.collected)[0];
  if (best?.collected) insights.daily = `Your best day was ${dayText(best.day)} with ${money(best.collected)}.`;
  insights.orders = cur.ordersCreated
    ? `${plural(cur.ordersCreated, "order")} created and ${cur.ordersPaid} fully paid${prev ? `; orders created are ${changeWords(cur.ordersCreated, prev.ordersCreated)}` : ""}.`
    : "No new orders in this period.";
  insights.aov = cur.ordersPaid ? `A paid order is worth ${money(cur.aov)} on average${prev?.aov ? `, ${changeWords(cur.aov, prev.aov)}` : ""}.` : "No order was fully paid yet in this period.";
  insights.owed = n(owed.balance)
    ? `${money(n(owed.balance))} is still owed on ${plural(n(owed.open), "open order")}${n(owed.overdue_n) ? `; ${plural(n(owed.overdue_n), "instalment")} (${money(n(owed.overdue_v))}) are overdue` : ""}.`
    : "Nothing is owed on open orders.";
  insights.collectionRate = cur.createdValue
    ? `${pctText(cur.collectionRate)} of the value of orders created in this period has been paid so far.`
    : "No orders were created, so there is nothing to collect yet.";
  if (methodRows[0]) insights.methods = `${methodRows[0].method} carried ${pctText(methodRows[0].share)} of the money collected.`;
  insights.refunds = cur.refundCount ? `${plural(cur.refundCount, "refund")} worth ${money(cur.refunds)} (${pctText(pct(cur.refunds, cur.collected + cur.refunds))} of money taken).` : "No refunds in this period.";

  const tables: Table[] = [
    {
      key: "money-daily",
      title: "Money per day",
      columns: [col("day", "Day"), col("collected", "Collected", "money"), col("ordersCreated", "Orders created", "int"), col("ordersPaid", "Orders paid", "int"), ...(prevDays ? [col("prevDay", "Previous period day"), col("prevCollected", "Previous collected", "money")] : [])],
      rows: days.map((d, i) => ({ ...d, ...(prevDays ? { prevDay: prevDays[i]?.day ?? null, prevCollected: prevDays[i]?.collected ?? null } : {}) })),
    },
    { key: "money-methods", title: "Payment methods", columns: [col("method", "Method"), col("payments", "Payments", "int"), col("amount", "Amount", "money"), col("share", "Share %", "pct")], rows: methodRows },
    { key: "money-overdue", title: "Overdue instalments", columns: [...(s.businessIds.length > 1 ? [col("business", "Business")] : []), col("reference", "Order"), col("customer", "Customer"), col("due", "Due"), col("amount", "Amount", "money")], rows: overdueList.map((r) => ({ ...r, amount: n(r.amount) })) },
  ];
  return {
    cur,
    prev,
    days,
    prevDays,
    owed: { openOrders: n(owed.open), balance: n(owed.balance), overdueCount: n(owed.overdue_n), overdueAmount: n(owed.overdue_v) },
    methods: methodRows,
    insights,
    tables,
  };
}

// ---------------------------------------------------------------- 2. funnel

export async function funnelSection(s: Scope, p: Period, compare = true) {
  const byChannel = async (w: Window) =>
    rows<{ kind: string; started: number; engaged: number; ordered: number; paid: number; ttp_median: number | null }>(sql`
      ${withScope(s, w, sql`cv as (
        select c.id, ch.kind, c.created_at,
          (select count(*) from messages m where m.conversation_id = c.id and m.direction = 'in') as inbound,
          exists (select 1 from orders o where o.conversation_id = c.id and o.business_id = c.business_id) as ordered,
          (select min(x.paid_at) from payments x join orders o on o.id = x.order_id where o.conversation_id = c.id and o.business_id = c.business_id and x.status = 'paid') as first_paid
        from conversations c join biz on biz.id = c.business_id join channels ch on ch.id = c.channel_id cross join w
        where c.kind = 'dm' and ${inW(sql`c.created_at`)})`)}
      select kind, count(*)::int as started,
        count(*) filter (where inbound >= 2)::int as engaged,
        count(*) filter (where ordered)::int as ordered,
        count(*) filter (where first_paid is not null)::int as paid,
        percentile_cont(0.5) within group (order by extract(epoch from first_paid - created_at) / 3600) filter (where first_paid is not null) as ttp_median
      from cv group by kind order by started desc`);
  const list = await byChannel(p);
  const [all] = await rows<{ ttp_median: number | null; ttp_p90: number | null }>(sql`
    ${withScope(s, p, sql`cv as (
      select c.created_at, (select min(x.paid_at) from payments x join orders o on o.id = x.order_id where o.conversation_id = c.id and o.business_id = c.business_id and x.status = 'paid') as first_paid
      from conversations c join biz on biz.id = c.business_id cross join w where c.kind = 'dm' and ${inW(sql`c.created_at`)})`)}
    select percentile_cont(0.5) within group (order by extract(epoch from first_paid - created_at) / 3600) filter (where first_paid is not null) as ttp_median,
           percentile_cont(0.9) within group (order by extract(epoch from first_paid - created_at) / 3600) filter (where first_paid is not null) as ttp_p90
    from cv`);
  const channels = list.map((r) => ({
    key: r.kind,
    channel: channelLabel(r.kind),
    started: n(r.started),
    engaged: n(r.engaged),
    ordered: n(r.ordered),
    paid: n(r.paid),
    conversion: round1(pct(n(r.paid), n(r.started))),
    hoursToPay: nn(r.ttp_median) === null ? null : round1(n(r.ttp_median)),
  }));
  const sum = (k: "started" | "engaged" | "ordered" | "paid") => channels.reduce((t, c) => t + c[k], 0);
  const total = { started: sum("started"), engaged: sum("engaged"), ordered: sum("ordered"), paid: sum("paid") };
  const prevList = compare ? await byChannel(p.prev) : null;
  const prevTotal = prevList ? { started: prevList.reduce((t, r) => t + n(r.started), 0), paid: prevList.reduce((t, r) => t + n(r.paid), 0) } : null;
  const conversion = round1(pct(total.paid, total.started));
  const hoursToPay = { median: nn(all?.ttp_median) === null ? null : round1(n(all.ttp_median)), p90: nn(all?.ttp_p90) === null ? null : round1(n(all.ttp_p90)) };

  const insights: Record<string, string> = {};
  if (total.started) {
    const steps: Array<[string, number, number]> = [
      ["chats that never got going", total.started, total.engaged],
      ["engaged chats without an order", total.engaged, total.ordered],
      ["orders that were never paid", total.ordered, total.paid],
    ];
    const worst = steps.filter(([, a]) => a > 0).sort((a, b) => b[1] - b[2] - (a[1] - a[2]))[0];
    insights.funnel = `${pctText(conversion)} of new chats ended in a payment${prevTotal ? ` (${pctText(pct(prevTotal.paid, prevTotal.started))} in the previous period)` : ""}. The biggest leak: ${worst ? `${worst[1] - worst[2]} ${worst[0]}` : "none"}.`;
  } else insights.funnel = "No new chats started in this period.";
  const ranked = channels.filter((c) => c.started >= 3).sort((a, b) => b.conversion - a.conversion);
  if (ranked.length >= 2) insights.channels = `${ranked[0].channel} turns ${pctText(ranked[0].conversion)} of chats into paid orders; ${ranked.at(-1)!.channel} only ${pctText(ranked.at(-1)!.conversion)}.`;
  else if (ranked.length === 1) insights.channels = `${ranked[0].channel} turns ${pctText(ranked[0].conversion)} of chats into paid orders.`;
  insights.timeToPay = hoursToPay.median !== null ? `Customers who paid took a median of ${hoursText(hoursToPay.median)} from first message to first payment (9 in 10 within ${hoursText(hoursToPay.p90 ?? 0)}).` : "No new chat has led to a payment yet.";

  const tables: Table[] = [
    {
      key: "funnel",
      title: "Sales funnel by channel",
      columns: [col("channel", "Channel"), col("started", "Chats started", "int"), col("engaged", "Engaged (2+ messages)", "int"), col("ordered", "Order created", "int"), col("paid", "Paid", "int"), col("conversion", "Conversion %", "pct"), col("hoursToPay", "Median hours to first payment", "hours")],
      rows: channels,
    },
  ];
  return { total, prevTotal, conversion, channels, hoursToPay, insights, tables };
}

export function hoursText(h: number) {
  if (h < 1) return `${Math.max(1, Math.round(h * 60))} min`;
  if (h < 48) return `${round1(h)} h`.replace(".0 h", " h");
  return `${Math.round(h / 24)} days`;
}
export function minutesText(m: number) {
  if (m < 1) return `${Math.max(1, Math.round(m * 60))} s`;
  if (m < 90) return `${Math.round(m)} min`;
  return hoursText(m / 60);
}

// ---------------------------------------------------------------- 3. agent

export async function agentSection(s: Scope, p: Period, compare = true) {
  const replies = async (w: Window) => {
    const [r] = await rows<{ ai: number; human: number }>(sql`
      ${withScope(s, w)} select count(*) filter (where m.author = 'ai')::int as ai, count(*) filter (where m.author = 'human')::int as human
      from messages m join biz on biz.id = m.business_id cross join w where ${REPLY} and ${inW(sql`m.created_at`)}`);
    return { ai: n(r.ai), human: n(r.human) };
  };
  const cur = await replies(p);
  const prev = compare ? await replies(p.prev) : null;

  // First response to each customer "turn": an inbound message whose previous message in the chat was not
  // inbound (or the chat's first), answered by the next reply from the agent or a person.
  const rt = await rows<{ author: string; turns: number; median: number | null; p90: number | null }>(sql`
    ${withScope(s, p, sql`seq as (
      select m.id, m.conversation_id, m.created_at, m.direction,
        lag(m.direction) over (partition by m.conversation_id order by m.created_at, m.id) as prev_dir
      from messages m where m.business_id in (select id from biz) and not (m.direction = 'out' and (m.author not in ('ai','human') or m.status in ('draft','discarded','failed')))),
    turns as (
      select t.id, t.created_at, r.author, extract(epoch from r.created_at - t.created_at) / 60 as mins
      from seq t join conversations c on c.id = t.conversation_id join biz on biz.id = c.business_id cross join w
      join lateral (select m.author, m.created_at from messages m where m.conversation_id = t.conversation_id and ${REPLY} and m.created_at >= t.created_at order by m.created_at limit 1) r on true
      where t.direction = 'in' and (t.prev_dir is null or t.prev_dir <> 'in') and ${inW(sql`t.created_at`)})`)}
    select author, count(*)::int as turns,
      percentile_cont(0.5) within group (order by mins) as median, percentile_cont(0.9) within group (order by mins) as p90
    from turns group by author`);
  const response = Object.fromEntries(rt.map((r) => [r.author, { turns: n(r.turns), median: nn(r.median) === null ? null : round1(n(r.median)), p90: nn(r.p90) === null ? null : round1(n(r.p90)) }])) as Record<string, { turns: number; median: number | null; p90: number | null }>;

  const [counts] = await rows<{ active: number; handed: number; scope: number; held: number; secrets: number; approved: number; edited: number; discarded: number; pending: number }>(sql`
    ${withScope(s, p)}
    select
      (select count(distinct m.conversation_id)::int from messages m join biz on biz.id = m.business_id cross join w where m.direction = 'in' and ${inW(sql`m.created_at`)}) as active,
      (select count(*)::int from conversations c join biz on biz.id = c.business_id cross join w where c.handoff_at is not null and ${inW(sql`c.handoff_at`)}) as handed,
      (select count(*)::int from messages m join biz on biz.id = m.business_id cross join w where m.author = 'ai' and m.meta->>'guard' = 'out_of_scope' and ${inW(sql`m.created_at`)}) as scope,
      (select count(*)::int from messages m join biz on biz.id = m.business_id cross join w where m.author = 'ai' and m.meta ? 'heldBack' and ${inW(sql`m.created_at`)}) as held,
      (select count(*)::int from messages m join biz on biz.id = m.business_id cross join w where m.author = 'ai' and m.meta->>'guard' = 'secrets' and ${inW(sql`m.created_at`)}) as secrets,
      (select count(*)::int from messages m join biz on biz.id = m.business_id cross join w where m.author = 'ai' and m.meta ? 'approvedBy' and not m.meta ? 'editedBy' and ${inW(sql`m.created_at`)}) as approved,
      (select count(*)::int from messages m join biz on biz.id = m.business_id cross join w where m.author = 'ai' and m.meta ? 'editedBy' and ${inW(sql`m.created_at`)}) as edited,
      (select count(*)::int from messages m join biz on biz.id = m.business_id cross join w where m.author = 'ai' and m.status = 'discarded' and ${inW(sql`m.created_at`)}) as discarded,
      (select count(*)::int from messages m join biz on biz.id = m.business_id cross join w where m.author = 'ai' and m.status = 'draft' and ${inW(sql`m.created_at`)}) as pending`);
  const reasons = await rows<{ reason: string; c: number }>(sql`
    ${withScope(s, p)} select coalesce(nullif(c.handoff_reason, ''), 'No reason given') as reason, count(*)::int as c
    from conversations c join biz on biz.id = c.business_id cross join w where c.handoff_at is not null and ${inW(sql`c.handoff_at`)}
    group by 1 order by 2 desc, 1 limit 5`);
  const [sent] = await rows<{ measured: number; avg: number | null; positive: number; negative: number }>(sql`
    ${withScope(s, p)} select count(*)::int as measured, avg(c.sentiment) as avg,
      count(*) filter (where c.sentiment >= 20)::int as positive, count(*) filter (where c.sentiment <= -20)::int as negative
    from conversations c join biz on biz.id = c.business_id cross join w where c.sentiment is not null and ${inW(sql`c.last_message_at`)}`);
  const langs = await rows<{ lang: string; c: number }>(sql`
    ${withScope(s, p)} select coalesce(ct.language, 'en') as lang, count(distinct ct.id)::int as c
    from messages m join biz on biz.id = m.business_id cross join w join conversations c on c.id = m.conversation_id join contacts ct on ct.id = c.contact_id
    where m.direction = 'in' and ${inW(sql`m.created_at`)} group by 1 order by 2 desc, 1`);

  const total = cur.ai + cur.human;
  const aiShare = round1(pct(cur.ai, total));
  const active = n(counts.active);
  const handed = n(counts.handed);
  const approval = { approved: n(counts.approved), edited: n(counts.edited), discarded: n(counts.discarded), pending: n(counts.pending) };
  const decided = approval.approved + approval.edited + approval.discarded;
  const languageRows = langs.map((l) => ({ key: l.lang, language: LANGUAGE_LABEL[l.lang] ?? l.lang, customers: n(l.c) }));
  const langTotal = languageRows.reduce((t, l) => t + l.customers, 0);

  const insights: Record<string, string> = {};
  insights.share = total ? `The agent wrote ${pctText(aiShare)} of ${plural(total, "reply", "replies")}${prev ? `${prev.ai + prev.human ? ` (${pctText(pct(prev.ai, prev.ai + prev.human))} before)` : ""}` : ""}.` : "No replies were sent in this period.";
  const ai = response.ai;
  const hu = response.human;
  if (ai?.median !== undefined && ai.median !== null && hu?.median !== undefined && hu.median !== null) {
    insights.response = `The agent answers in a median of ${minutesText(ai.median)}; people take ${minutesText(hu.median)}${hu.median > ai.median && ai.median > 0 ? ` (${Math.round(hu.median / ai.median)}× longer)` : ""}.`;
  } else if (ai?.median !== undefined && ai.median !== null) insights.response = `The agent answers in a median of ${minutesText(ai.median)}; 9 in 10 answers within ${minutesText(ai.p90 ?? 0)}.`;
  else if (hu?.median !== undefined && hu.median !== null) insights.response = `People answer in a median of ${minutesText(hu.median)}.`;
  else insights.response = "No customer messages were answered in this period.";
  insights.handover = active ? `${pctText(round1(pct(handed, active)))} of active chats were handed to a person${reasons[0] ? `; the top reason: “${reasons[0].reason}”` : ""}.` : "No active chats in this period.";
  insights.approval = decided + approval.pending
    ? `People approved ${approval.approved} drafts as written, edited ${approval.edited} and discarded ${approval.discarded}${approval.pending ? `; ${approval.pending} still wait` : ""}.`
    : "No drafts needed approval in this period.";
  insights.guards = `The agent politely declined ${plural(n(counts.scope), "off-topic request")} and held back ${plural(n(counts.held), "reply", "replies")} that failed its checks${n(counts.secrets) ? `; it warned ${plural(n(counts.secrets), "customer")} who pasted card details` : ""}.`;
  insights.sentiment = n(sent.measured)
    ? `${pctText(pct(n(sent.positive), n(sent.measured)))} of measured chats read positive and ${pctText(pct(n(sent.negative), n(sent.measured)))} negative.`
    : "Customer mood is not measured yet for these chats.";
  if (languageRows.length) insights.languages = languageRows.length > 1 ? `${pctText(pct(languageRows.filter((l) => l.key !== "en").reduce((t, l) => t + l.customers, 0), langTotal))} of customers wrote in a language other than English (most: ${languageRows.find((l) => l.key !== "en")?.language}).` : `Every customer wrote in ${languageRows[0].language}.`;

  const respRows = (["ai", "human"] as const).map((a) => ({ who: a === "ai" ? "Agent" : "People", turns: response[a]?.turns ?? 0, median: response[a]?.median ?? null, p90: response[a]?.p90 ?? null }));
  const tables: Table[] = [
    { key: "agent-replies", title: "Replies by author", columns: [col("who", "Who"), col("replies", "Replies", "int"), col("share", "Share %", "pct")], rows: [{ who: "Agent", replies: cur.ai, share: aiShare }, { who: "People", replies: cur.human, share: total ? round1(100 - aiShare) : 0 }] },
    { key: "agent-response", title: "First-response time", columns: [col("who", "Who"), col("turns", "Customer turns answered", "int"), col("median", "Median minutes", "minutes"), col("p90", "90th percentile minutes", "minutes")], rows: respRows },
    { key: "agent-handover", title: "Hand-over reasons", columns: [col("reason", "Reason"), col("chats", "Chats", "int")], rows: reasons.map((r) => ({ reason: r.reason, chats: n(r.c) })) },
    {
      key: "agent-approval",
      title: "Approval mode and guardrails",
      columns: [col("what", "What"), col("count", "Count", "int")],
      rows: [
        { what: "Drafts approved as written", count: approval.approved },
        { what: "Drafts edited, then sent", count: approval.edited },
        { what: "Drafts discarded", count: approval.discarded },
        { what: "Drafts still waiting", count: approval.pending },
        { what: "Off-topic requests declined", count: n(counts.scope) },
        { what: "Replies held back by guardrails", count: n(counts.held) },
        { what: "Card-details warnings", count: n(counts.secrets) },
      ],
    },
    { key: "agent-languages", title: "Languages customers used", columns: [col("language", "Language"), col("customers", "Customers", "int")], rows: languageRows },
  ];
  return {
    replies: cur,
    prevReplies: prev,
    aiShare,
    response,
    active,
    handed,
    handoverRate: round1(pct(handed, active)),
    reasons: reasons.map((r) => ({ reason: r.reason, chats: n(r.c) })),
    approval,
    scopeRefusals: n(counts.scope),
    guardrailHolds: n(counts.held),
    secretsWarnings: n(counts.secrets),
    sentiment: { measured: n(sent.measured), average: nn(sent.avg) === null ? null : Math.round(n(sent.avg)), positive: n(sent.positive), negative: n(sent.negative) },
    languages: languageRows,
    insights,
    tables,
  };
}

// ---------------------------------------------------------------- 4. customers

export async function customersSection(s: Scope, p: Period, compare = true) {
  const live = sql`ct.merged_into is null and ct.deleted_at is null`;
  const counts = async (w: Window) => {
    const [r] = await rows<{ fresh: number; returning: number }>(sql`
      ${withScope(s, w)} select
        (select count(*)::int from contacts ct join biz on biz.id = ct.business_id cross join w where ${live} and ${inW(sql`ct.created_at`)}) as fresh,
        (select count(distinct ct.id)::int from messages m join biz on biz.id = m.business_id cross join w join conversations c on c.id = m.conversation_id join contacts ct on ct.id = c.contact_id
          where ${live} and m.direction = 'in' and ${inW(sql`m.created_at`)} and ct.created_at < (w.d0::timestamp at time zone biz.tz)) as returning`);
    return { new: n(r.fresh), returning: n(r.returning) };
  };
  const cur = await counts(p);
  const prev = compare ? await counts(p.prev) : null;
  const top = await rows<{ business: string; name: string | null; stage: string; paid: number; payments: number; lifetime: number }>(sql`
    ${withScope(s, p)} select biz.name as business, ct.name, ct.stage, sum(x.amount)::bigint as paid, count(*)::int as payments, ct.lifetime_value as lifetime
    from payments x join biz on biz.id = x.business_id cross join w join contacts ct on ct.id = x.contact_id
    where x.status = 'paid' and ${inW(sql`x.paid_at`)} group by biz.name, ct.id order by paid desc, ct.name limit 10`);
  const stages = await rows<{ stage: string; c: number }>(sql`
    ${withScope(s, p)} select ct.stage, count(*)::int as c from contacts ct join biz on biz.id = ct.business_id where ${live} group by 1`);
  const bdays = await rows<{ business: string; name: string | null; day: string; consent: boolean | null }>(sql`
    ${withScope(s, p)} select biz.name as business, ct.name, to_char(ct.birthday, 'DD Mon') as day, ct.marketing_consent as consent
    from contacts ct join biz on biz.id = ct.business_id
    where ${live} and ct.birthday is not null and extract(month from ct.birthday) = extract(month from (${s.now}::timestamptz at time zone biz.tz))
    order by extract(day from ct.birthday), ct.name limit 100`);
  const waiting = await rows<{ product: string; c: number }>(sql`
    ${withScope(s, p)} select f.value as product, count(distinct f.contact_id)::int as c
    from contact_facts f join biz on biz.id = f.business_id join contacts ct on ct.id = f.contact_id
    where ${live} and f.label = 'Waiting for stock' group by 1 order by 2 desc, 1`);
  const [consent] = await rows<{ yes: number; no: number; unknown: number }>(sql`
    ${withScope(s, p)} select count(*) filter (where ct.marketing_consent)::int as yes, count(*) filter (where ct.marketing_consent = false)::int as no,
      count(*) filter (where ct.marketing_consent is null)::int as unknown
    from contacts ct join biz on biz.id = ct.business_id where ${live}`);

  const ORDER = ["lead", "prospect", "customer", "vip", "lost"];
  const stageRows = ORDER.map((st) => ({ key: st, stage: st === "vip" ? "VIP" : st[0].toUpperCase() + st.slice(1), customers: n(stages.find((x) => x.stage === st)?.c) }));
  const people = stageRows.reduce((t, r) => t + r.customers, 0);
  const consentRow = { yes: n(consent.yes), no: n(consent.no), unknown: n(consent.unknown) };
  const asked = consentRow.yes + consentRow.no;
  const waitingTotal = waiting.reduce((t, w) => t + n(w.c), 0);
  const topRows = top.map((t) => ({ business: t.business, name: t.name ?? "Unnamed customer", stage: t.stage, payments: n(t.payments), paid: n(t.paid), lifetime: n(t.lifetime) }));
  const topPaid = topRows.reduce((t, r) => t + r.paid, 0);

  const insights: Record<string, string> = {};
  const seen = cur.new + cur.returning;
  insights.newReturning = seen ? `${plural(cur.new, "new customer")} and ${cur.returning} returning${prev ? `; new customers are ${changeWords(cur.new, prev.new)}` : ""}.` : "No customers wrote in this period.";
  if (topRows.length) {
    const top3 = topRows.slice(0, 3).reduce((t, r) => t + r.paid, 0);
    insights.top = `${topRows[0].name} paid the most (${formatMoney(topRows[0].paid, s.currency, { compact: true })})${topRows.length > 3 ? `; your top 3 customers brought ${pctText(pct(top3, topPaid))} of what the top 10 paid` : ""}.`;
  } else insights.top = "No customer paid in this period.";
  insights.stages = people ? `${pctText(pct(stageRows.filter((r) => r.key === "customer" || r.key === "vip").reduce((t, r) => t + r.customers, 0), people))} of your ${plural(people, "contact")} have bought; ${stageRows[0].customers} are still leads.` : "No customers yet.";
  insights.birthdays = bdays.length ? `${plural(bdays.length, "customer")} ${bdays.length === 1 ? "has a birthday" : "have birthdays"} this month; ${bdays.filter((b) => b.consent).length} agreed to hear from you.` : "No birthdays this month.";
  insights.waiting = waitingTotal ? `${plural(waitingTotal, "customer")} ${waitingTotal === 1 ? "is" : "are"} waiting for stock, most for ${waiting[0].product}.` : "Nobody is waiting for stock.";
  insights.consent = people ? `${pctText(round1(pct(consentRow.yes, people)))} of customers agreed to marketing messages${asked < people ? `; ${consentRow.unknown} were never asked` : ""}.` : "No customers yet.";

  const multi = s.businessIds.length > 1;
  const tables: Table[] = [
    { key: "customers-top", title: "Top customers by money paid", columns: [...(multi ? [col("business", "Business")] : []), col("name", "Customer"), col("stage", "Stage"), col("payments", "Payments", "int"), col("paid", "Paid in period", "money"), col("lifetime", "Lifetime value", "money")], rows: topRows },
    { key: "customers-stages", title: "Customers by stage", columns: [col("stage", "Stage"), col("customers", "Customers", "int")], rows: stageRows },
    { key: "customers-birthdays", title: "Birthdays this month", columns: [...(multi ? [col("business", "Business")] : []), col("name", "Customer"), col("day", "Birthday"), col("consent", "Agreed to marketing")], rows: bdays.map((b) => ({ business: b.business, name: b.name ?? "Unnamed customer", day: b.day, consent: b.consent === null ? "not asked" : b.consent ? "yes" : "no" })) },
    { key: "customers-waiting", title: "Customers waiting for stock", columns: [col("product", "Product"), col("customers", "Customers", "int")], rows: waiting.map((w) => ({ product: w.product, customers: n(w.c) })) },
    { key: "customers-consent", title: "Marketing consent", columns: [col("answer", "Answer"), col("customers", "Customers", "int")], rows: [{ answer: "Yes", customers: consentRow.yes }, { answer: "No", customers: consentRow.no }, { answer: "Not asked", customers: consentRow.unknown }] },
  ];
  return { cur, prev, top: topRows, stages: stageRows, birthdays: bdays.length, waiting: waitingTotal, consent: consentRow, consentRate: round1(pct(consentRow.yes, people)), people, insights, tables };
}

// ---------------------------------------------------------------- 5. channels

export async function channelsSection(s: Scope, p: Period) {
  const chats = await rows<{ kind: string; c: number }>(sql`
    ${withScope(s, p)} select ch.kind, count(distinct m.conversation_id)::int as c
    from messages m join biz on biz.id = m.business_id cross join w join channels ch on ch.id = m.channel_id
    where m.direction = 'in' and ${inW(sql`m.created_at`)} group by 1`);
  const revenue = await rows<{ kind: string; v: number; orders: number }>(sql`
    ${withScope(s, p)} select ${ORDER_CHANNEL} as kind, sum(x.amount)::bigint as v, count(distinct x.order_id)::int as orders
    from payments x join biz on biz.id = x.business_id cross join w
    left join orders o on o.id = x.order_id left join conversations cv on cv.id = o.conversation_id left join channels ch on ch.id = cv.channel_id
    where x.status = 'paid' and ${inW(sql`x.paid_at`)} group by 1`);
  const [wa] = await rows<{ micros: number | null }>(sql`
    ${withScope(s, p, sql`mc as (select mc.*, to_date(mc.month || '-01', 'YYYY-MM-DD') as m0, (to_date(mc.month || '-01', 'YYYY-MM-DD') + interval '1 month' - interval '1 day')::date as m1
      from messaging_costs mc where mc.business_id in (select id from biz) and mc.channel_kind = 'whatsapp')`)}
    select sum(mc.cost_micros * greatest(0, least(w.d1, mc.m1, t.today) - greatest(w.d0, mc.m0) + 1)::numeric / greatest(1, least(mc.m1, t.today) - mc.m0 + 1)) as micros
    from mc join biz on biz.id = mc.business_id cross join w
    cross join lateral (select (${s.now}::timestamptz at time zone biz.tz)::date as today) t
    where mc.m0 <= w.d1 and mc.m1 >= w.d0`);
  const months = await rows<{ month: string; category: string; messages: number; billable: number; micros: number }>(sql`
    ${withScope(s, p)} select mc.month, mc.category, sum(mc.messages)::int as messages, sum(mc.billable)::int as billable, sum(mc.cost_micros)::bigint as micros
    from messaging_costs mc cross join w where mc.business_id in (select id from biz) and mc.channel_kind = 'whatsapp'
      and mc.month >= to_char(w.d0, 'YYYY-MM') and mc.month <= to_char(w.d1, 'YYYY-MM')
    group by 1, 2 order by 1, 2`);

  const kinds = [...new Set([...chats.map((c) => c.kind), ...revenue.map((r) => r.kind)])];
  const chatTotal = chats.reduce((t, c) => t + n(c.c), 0);
  const revTotal = revenue.reduce((t, r) => t + n(r.v), 0);
  const list = kinds
    .map((k) => {
      const c = n(chats.find((x) => x.kind === k)?.c);
      const r = revenue.find((x) => x.kind === k);
      return { key: k, channel: channelLabel(k), chats: c, chatShare: round1(pct(c, chatTotal)), orders: n(r?.orders), revenue: n(r?.v), revenueShare: round1(pct(n(r?.v), revTotal)) };
    })
    .sort((a, b) => b.revenue - a.revenue || b.chats - a.chats);
  const waCost = Math.round(n(wa?.micros));
  const waRow = list.find((l) => l.key === "whatsapp");
  const waSales = waRow?.orders ?? 0;
  const whatsapp = {
    costMicros: waCost,
    costMinor: toNaira(waCost / 1_000_000),
    revenue: waRow?.revenue ?? 0,
    sales: waSales,
    costPerSaleMicros: waSales ? Math.round(waCost / waSales) : null,
    costPerSaleMinor: waSales ? Math.round(toNaira(waCost / 1_000_000) / waSales) : null,
  };

  const insights: Record<string, string> = {};
  if (list.length && (chatTotal || revTotal)) {
    const gap = [...list].filter((l) => l.revenue > 0).sort((a, b) => b.revenueShare - b.chatShare - (a.revenueShare - a.chatShare))[0];
    insights.mix = gap && gap.revenueShare - gap.chatShare >= 5
      ? `${gap.channel} brought ${pctText(gap.revenueShare)} of sales but only ${pctText(gap.chatShare)} of chats.`
      : `${list[0].channel} leads with ${pctText(list[0].revenueShare)} of sales and ${pctText(list[0].chatShare)} of chats.`;
  } else insights.mix = "No chats or sales in this period.";
  insights.whatsapp = waCost
    ? whatsapp.sales
      ? `WhatsApp charges came to about ${formatMoney(whatsapp.costMinor, s.currency)} — ${formatMoney(whatsapp.costPerSaleMinor!, s.currency)} per WhatsApp sale, against ${formatMoney(whatsapp.revenue, s.currency, { compact: true })} collected.`
      : `WhatsApp charges came to about ${formatMoney(whatsapp.costMinor, s.currency)} with no WhatsApp sale yet.`
    : "No WhatsApp charges in this period (replies inside 24 hours are free).";

  const tables: Table[] = [
    { key: "channels", title: "Chats and money by channel", columns: [col("channel", "Channel"), col("chats", "Chats", "int"), col("chatShare", "Share of chats %", "pct"), col("orders", "Orders paid", "int"), col("revenue", "Collected", "money"), col("revenueShare", "Share of money %", "pct")], rows: list },
    { key: "channels-whatsapp-costs", title: "WhatsApp charges by month (Meta pricing)", columns: [col("month", "Month"), col("category", "Category"), col("messages", "Messages", "int"), col("billable", "Billable", "int"), col("micros", "Cost", "usd")], rows: months.map((m) => ({ month: m.month, category: m.category, messages: n(m.messages), billable: n(m.billable), micros: n(m.micros) })) },
  ];
  return { list, chatTotal, revTotal, whatsapp, insights, tables };
}

// ---------------------------------------------------------------- 6. products

export async function productsSection(s: Scope, p: Period) {
  const sellers = await rows<{ name: string; units: number; revenue: number }>(sql`
    ${withScope(s, p, sql`op as (select o.id, o.business_id, o.items, max(x.paid_at) as paid_at from orders o join payments x on x.order_id = o.id and x.status = 'paid'
      where o.business_id in (select id from biz) and o.status = 'paid' group by o.id)`)}
    select i->>'name' as name, sum((i->>'qty')::int)::int as units, sum((i->>'qty')::int * (i->>'unitPrice')::bigint)::bigint as revenue
    from op join biz on biz.id = op.business_id cross join w, jsonb_array_elements(op.items) i
    where ${inW(sql`op.paid_at`)} group by 1 order by revenue desc, units desc, 1 limit 10`);
  const asked = await rows<{ name: string; c: number; stock: number | null }>(sql`
    ${withScope(s, p)} select pr.name, count(distinct f.contact_id)::int as c, pr.stock
    from contact_facts f join biz on biz.id = f.business_id cross join w join products pr on pr.id = f.value and pr.business_id = f.business_id
    where f.label = 'Interested in' and ${inW(sql`f.created_at`)} group by pr.id order by 2 desc, 1 limit 10`);
  const oos = await rows<{ name: string; waiting: number; asked: number }>(sql`
    ${withScope(s, p)} select pr.name,
      (select count(distinct f.contact_id) from contact_facts f where f.business_id = pr.business_id and f.label = 'Waiting for stock' and f.value = pr.name)::int as waiting,
      (select count(distinct f.contact_id) from contact_facts f where f.business_id = pr.business_id and f.label = 'Interested in' and f.value = pr.id and ${inW(sql`f.created_at`)})::int as asked
    from products pr join biz on biz.id = pr.business_id cross join w where pr.active and pr.stock = 0 order by 2 desc, 3 desc, 1`);

  const sellerRows = sellers.map((r) => ({ name: r.name, units: n(r.units), revenue: n(r.revenue) }));
  const askedRows = asked.map((r) => ({ name: r.name, customers: n(r.c), stock: r.stock === null ? "not tracked" : n(r.stock) === 0 ? "out of stock" : String(n(r.stock)) }));
  const oosRows = oos.map((r) => ({ name: r.name, waiting: n(r.waiting), asked: n(r.asked) }));
  const insights: Record<string, string> = {};
  const total = sellerRows.reduce((t, r) => t + r.revenue, 0);
  insights.sellers = sellerRows.length ? `${sellerRows[0].name} brought ${pctText(pct(sellerRows[0].revenue, total))} of product sales (${plural(sellerRows[0].units, "unit")}).` : "No product was sold in this period.";
  const byUnits = [...sellerRows].sort((a, b) => b.units - a.units)[0];
  if (byUnits && sellerRows.length > 1 && byUnits.name !== sellerRows[0].name) insights.sellers += ` ${byUnits.name} sold the most units (${byUnits.units}).`;
  insights.asked = askedRows.length ? `${askedRows[0].name} is the most asked-about product (${plural(askedRows[0].customers, "customer")}).` : "The agent hasn't noted any product interest in this period.";
  const demand = oosRows.filter((r) => r.waiting || r.asked);
  insights.outOfStock = oosRows.length ? (demand.length ? `${demand[0].name} is out of stock with ${plural(demand[0].waiting, "customer")} waiting: restock it first.` : `${plural(oosRows.length, "product")} out of stock, with nobody waiting.`) : "Nothing is out of stock.";
  const tables: Table[] = [
    { key: "products-sellers", title: "Best sellers (fully paid orders)", columns: [col("name", "Product"), col("units", "Units", "int"), col("revenue", "Revenue", "money")], rows: sellerRows },
    { key: "products-asked", title: "Most asked-about products", columns: [col("name", "Product"), col("customers", "Customers interested", "int"), col("stock", "Stock")], rows: askedRows },
    { key: "products-out-of-stock", title: "Out-of-stock demand", columns: [col("name", "Product"), col("waiting", "Customers waiting", "int"), col("asked", "Asked in period", "int")], rows: oosRows },
  ];
  return { sellers: sellerRows, asked: askedRows, outOfStock: oosRows, insights, tables };
}

// ---------------------------------------------------------------- 7. bookings and follow-ups

export async function bookingsSection(s: Scope, p: Period) {
  const types = await rows<{ type: string; booked: number; held: number; completed: number; no_show: number; cancelled: number; upcoming: number }>(sql`
    ${withScope(s, p)} select bt.name as type,
      count(*) filter (where ${inW(sql`b.created_at`)})::int as booked,
      count(*) filter (where ${inW(sql`b.starts_at`)})::int as held,
      count(*) filter (where ${inW(sql`b.starts_at`)} and b.status = 'completed')::int as completed,
      count(*) filter (where ${inW(sql`b.starts_at`)} and b.status = 'no_show')::int as no_show,
      count(*) filter (where ${inW(sql`b.starts_at`)} and b.status = 'cancelled')::int as cancelled,
      count(*) filter (where ${inW(sql`b.starts_at`)} and b.status in ('requested','confirmed'))::int as upcoming
    from bookings b join biz on biz.id = b.business_id cross join w join booking_types bt on bt.id = b.type_id
    where ${inW(sql`b.created_at`)} or ${inW(sql`b.starts_at`)} group by bt.name order by 2 desc, 1`);
  const fu = await rows<{ kind: string; sent: number; replied: number; paid: number; booked: number }>(sql`
    ${withScope(s, p)} select f.kind, count(*)::int as sent,
      count(*) filter (where exists (select 1 from messages m join conversations c on c.id = m.conversation_id where c.contact_id = f.contact_id and m.direction = 'in' and m.created_at > f.due_at and m.created_at <= f.due_at + interval '72 hours'))::int as replied,
      count(*) filter (where exists (select 1 from payments x where x.contact_id = f.contact_id and x.business_id = f.business_id and x.status = 'paid' and x.paid_at > f.due_at and x.paid_at <= f.due_at + interval '72 hours'))::int as paid,
      count(*) filter (where exists (select 1 from bookings b where b.contact_id = f.contact_id and b.business_id = f.business_id and b.created_at > f.due_at and b.created_at <= f.due_at + interval '72 hours'))::int as booked
    from follow_ups f join biz on biz.id = f.business_id cross join w where f.status = 'sent' and ${inW(sql`f.due_at`)} group by 1 order by 2 desc, 1`);
  const typeRows = types.map((t) => ({ type: t.type, booked: n(t.booked), held: n(t.held), completed: n(t.completed), noShow: n(t.no_show), cancelled: n(t.cancelled), upcoming: n(t.upcoming), showRate: round1(pct(n(t.completed), n(t.completed) + n(t.no_show))) }));
  const sum = (k: "booked" | "completed" | "noShow" | "cancelled" | "upcoming" | "held") => typeRows.reduce((t, r) => t + r[k], 0);
  const totals = { booked: sum("booked"), held: sum("held"), completed: sum("completed"), noShow: sum("noShow"), cancelled: sum("cancelled"), upcoming: sum("upcoming") };
  const showRate = round1(pct(totals.completed, totals.completed + totals.noShow));
  const KIND: Record<string, string> = { nudge: "Quiet-chat nudge", booking_reminder: "Booking reminder", payment_reminder: "Payment reminder", after_sale: "After-sale check-in", birthday: "Birthday wish", reengage: "Win-back", custom: "Custom" };
  const fuRows = fu.map((f) => ({ key: f.kind, kind: KIND[f.kind] ?? f.kind, sent: n(f.sent), replied: n(f.replied), paid: n(f.paid), booked: n(f.booked), replyRate: round1(pct(n(f.replied), n(f.sent))) }));
  const fuTotal = { sent: fuRows.reduce((t, r) => t + r.sent, 0), replied: fuRows.reduce((t, r) => t + r.replied, 0), paid: fuRows.reduce((t, r) => t + r.paid, 0), booked: fuRows.reduce((t, r) => t + r.booked, 0) };

  const insights: Record<string, string> = {};
  insights.bookings = totals.booked || totals.held
    ? `${plural(totals.booked, "booking")} made; of ${totals.completed + totals.noShow} visits due, ${pctText(showRate)} showed up${totals.noShow ? ` and ${totals.noShow} did not` : ""}.`
    : "No bookings in this period.";
  const worstType = typeRows.filter((t) => t.completed + t.noShow >= 2).sort((a, b) => a.showRate - b.showRate)[0];
  if (worstType && typeRows.length > 1 && worstType.showRate < showRate) insights.types = `${worstType.type} has the lowest show rate (${pctText(worstType.showRate)}).`;
  insights.followUps = fuTotal.sent
    ? `${plural(fuTotal.sent, "follow-up")} sent: ${pctText(pct(fuTotal.replied, fuTotal.sent))} got a reply within 72 hours, ${fuTotal.paid} led to a payment and ${fuTotal.booked} to a booking.`
    : "No follow-ups were sent in this period.";
  const tables: Table[] = [
    { key: "bookings-types", title: "Bookings by type", columns: [col("type", "Type"), col("booked", "Booked in period", "int"), col("held", "Due in period", "int"), col("completed", "Showed up", "int"), col("noShow", "No-show", "int"), col("cancelled", "Cancelled", "int"), col("upcoming", "Not yet marked", "int"), col("showRate", "Show rate %", "pct")], rows: typeRows },
    { key: "bookings-followups", title: "Follow-ups and what happened within 72 hours", columns: [col("kind", "Follow-up"), col("sent", "Sent", "int"), col("replied", "Replied", "int"), col("paid", "Paid", "int"), col("booked", "Booked", "int"), col("replyRate", "Reply rate %", "pct")], rows: fuRows },
  ];
  return { totals, showRate, types: typeRows, followUps: fuRows, followUpTotals: fuTotal, insights, tables };
}

// ---------------------------------------------------------------- 8. content and ads

export async function contentSection(s: Scope, p: Period) {
  const posts = await rows<{ kind: string; c: number }>(sql`
    ${withScope(s, p)} select ch.kind, count(*)::int as c
    from posts po join biz on biz.id = po.business_id cross join w, jsonb_array_elements_text(po.channel_ids) cid
    join channels ch on ch.id = cid
    where po.status in ('published','partly_published') and coalesce((po.results->cid->>'ok')::boolean, false) and ${inW(sql`coalesce(po.scheduled_at, po.created_at)`)}
    group by 1 order by 2 desc, 1`);
  const ads = await rows<{ business: string; name: string; status: string; spend: number; revenue: number; orders: number; conversations: number; clicks: number }>(sql`
    ${withScope(s, p)} select biz.name as business, a.name, a.status,
      coalesce((a.stats->>'spend')::bigint, 0) as spend, coalesce((a.stats->>'revenue')::bigint, 0) as revenue,
      coalesce((a.stats->>'orders')::int, 0) as orders, coalesce((a.stats->>'conversations')::int, 0) as conversations, coalesce((a.stats->>'clicks')::int, 0) as clicks
    from ad_campaigns a join biz on biz.id = a.business_id where a.status not in ('draft','awaiting_approval') order by spend desc, a.name`);
  const postRows = posts.map((x) => ({ key: x.kind, channel: channelLabel(x.kind), posts: n(x.c) }));
  const adRows = ads.map((a) => ({ business: a.business, name: a.name, status: a.status, spend: n(a.spend), revenue: n(a.revenue), orders: n(a.orders), conversations: n(a.conversations), roas: n(a.spend) ? Math.round((n(a.revenue) / n(a.spend)) * 100) / 100 : null }));
  const spend = adRows.reduce((t, a) => t + a.spend, 0);
  const revenue = adRows.reduce((t, a) => t + a.revenue, 0);
  const roas = spend ? Math.round((revenue / spend) * 100) / 100 : null;
  const insights: Record<string, string> = {};
  const totalPosts = postRows.reduce((t, r) => t + r.posts, 0);
  insights.posts = totalPosts ? `${plural(totalPosts, "post")} went out${postRows.length > 1 ? `, most on ${postRows[0].channel} (${postRows[0].posts})` : ` on ${postRows[0].channel}`}.` : "No posts were published in this period.";
  insights.ads = spend ? `Ads have returned ${roas}× what they cost: ${formatMoney(revenue, s.currency, { compact: true })} in sales on ${formatMoney(spend, s.currency, { compact: true })} spent${adRows[0] ? `; ${[...adRows].filter((a) => a.roas !== null).sort((a, b) => b.roas! - a.roas!)[0]?.name} works best` : ""}.` : "No ads have run yet.";
  const multi = s.businessIds.length > 1;
  const tables: Table[] = [
    { key: "content-posts", title: "Posts published per channel", columns: [col("channel", "Channel"), col("posts", "Posts", "int")], rows: postRows },
    { key: "content-ads", title: "Ad campaigns (lifetime, as last synced)", columns: [...(multi ? [col("business", "Business")] : []), col("name", "Campaign"), col("status", "Status"), col("spend", "Spend", "money"), col("conversations", "Chats", "int"), col("orders", "Orders", "int"), col("revenue", "Sales", "money"), col("roas", "ROAS")], rows: adRows },
  ];
  return { posts: postRows, totalPosts, ads: adRows, spend, revenue, roas, insights, tables };
}

// ---------------------------------------------------------------- everything

export const SECTIONS = ["money", "funnel", "agent", "customers", "channels", "products", "bookings", "content"] as const;
export type SectionKey = (typeof SECTIONS)[number];

export async function sectionTables(key: SectionKey, s: Scope, p: Period): Promise<Table[]> {
  switch (key) {
    case "money": return (await moneySection(s, p)).tables;
    case "funnel": return (await funnelSection(s, p, false)).tables;
    case "agent": return (await agentSection(s, p, false)).tables;
    case "customers": return (await customersSection(s, p, false)).tables;
    case "channels": return (await channelsSection(s, p)).tables;
    case "products": return (await productsSection(s, p)).tables;
    case "bookings": return (await bookingsSection(s, p)).tables;
    case "content": return (await contentSection(s, p)).tables;
  }
}

export async function performance(s: Scope, p: Period, compare = true) {
  const [money, funnel, agent, customers, channels, products, bookings, content] = await Promise.all([
    moneySection(s, p, compare),
    funnelSection(s, p, compare),
    agentSection(s, p, compare),
    customersSection(s, p, compare),
    channelsSection(s, p),
    productsSection(s, p),
    bookingsSection(s, p),
    contentSection(s, p),
  ]);
  return { money, funnel, agent, customers, channels, products, bookings, content };
}

/** The scope a page or export works on: this business, or every business the person may see in the same currency. */
export async function resolveScope(ws: { user: { id: string }; business: { id: string; name: string; currency: string } }, all: boolean, now = new Date()) {
  const mine = await performanceBusinesses(ws.user.id);
  const current = mine.find((b) => b.id === ws.business.id);
  if (!all || mine.length < 2 || !current) {
    return { scope: { businessIds: [ws.business.id], names: { [ws.business.id]: ws.business.name }, currency: ws.business.currency, now } as Scope, all: false, businesses: mine, excluded: [] as string[] };
  }
  const same = mine.filter((b) => b.currency === current.currency);
  return {
    scope: { businessIds: same.map((b) => b.id), names: Object.fromEntries(same.map((b) => [b.id, b.name])), currency: current.currency, now } as Scope,
    all: true,
    businesses: mine,
    excluded: mine.filter((b) => b.currency !== current.currency).map((b) => b.name),
  };
}
