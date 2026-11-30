import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db, pool, schema } from "@/db";
import {
  agentSection,
  bookingsSection,
  channelsSection,
  contentSection,
  csvCell,
  customersSection,
  funnelSection,
  moneySection,
  performanceBusinesses,
  productsSection,
  resolvePeriod,
  sectionTables,
  tablesToCsv,
  type Scope,
} from "@/lib/analytics";
import { createAccount, createBusiness } from "@/lib/onboarding";

/**
 * Deterministic fixtures: business A (Lagos, UTC+1), business B (New York) under the same owner, and an
 * unrelated business C in another account. "Now" is 2026-03-15 12:00 UTC; the period is 1–14 March.
 */
const NOW = new Date("2026-03-15T12:00:00Z");
const t = (s: string) => new Date(s);
const PERIOD = resolvePeriod({ period: "custom", from: "2026-03-01", to: "2026-03-14" }, "Africa/Lagos", NOW);

let A: string;
let B: string;
let C: string;
let ownerId: string;
let scopeA: Scope;

async function contact(businessId: string, v: Partial<typeof schema.contacts.$inferInsert> & { createdAt: Date }) {
  const [c] = await db.insert(schema.contacts).values({ businessId, ...v }).returning();
  return c;
}
async function conv(businessId: string, contactId: string, channelId: string, createdAt: Date, extra: Partial<typeof schema.conversations.$inferInsert> = {}) {
  const [c] = await db.insert(schema.conversations).values({ businessId, contactId, channelId, createdAt, lastMessageAt: createdAt, ...extra }).returning();
  return c;
}
type Msg = { at: string; dir: "in" | "out"; author?: string; status?: string; meta?: Record<string, unknown> };
async function msgs(businessId: string, conversationId: string, channelId: string, list: Msg[]) {
  await db.insert(schema.messages).values(
    list.map((m) => ({
      businessId,
      conversationId,
      channelId,
      direction: m.dir,
      author: m.author ?? (m.dir === "in" ? "customer" : "ai"),
      body: "x",
      status: m.status ?? (m.dir === "in" ? "received" : "sent"),
      meta: m.meta ?? {},
      externalId: randomUUID(),
      createdAt: t(m.at),
    })),
  );
}
async function order(businessId: string, v: Partial<typeof schema.orders.$inferInsert> & { contactId: string; total: number; createdAt: Date }) {
  const [o] = await db
    .insert(schema.orders)
    .values({ businessId, reference: `SO-${randomUUID().slice(0, 8)}`, items: [], subtotal: v.total, ...v })
    .returning();
  return o;
}
async function pay(businessId: string, v: { orderId?: string; contactId: string; provider: string; amount: number; status?: string; paidAt?: Date; createdAt?: Date }) {
  await db.insert(schema.payments).values({ businessId, reference: `PAY-${randomUUID()}`, status: "paid", ...v, createdAt: v.createdAt ?? v.paidAt ?? NOW });
}

beforeAll(async () => {
  const acc = await createAccount({ name: "Owner", email: `${randomUUID()}@example.com`, passwordHash: "x", businessName: "Analytics A", industry: "fashion" });
  ownerId = acc.user.id;
  A = acc.business.id;
  B = (await createBusiness({ accountId: acc.account.id, name: "Analytics B", industry: "retail", timezone: "America/New_York" })).id;
  const other = await createAccount({ name: "Stranger", email: `${randomUUID()}@example.com`, passwordHash: "x", businessName: "Analytics C", industry: "retail" });
  C = other.business.id;
  scopeA = { businessIds: [A], names: { [A]: "Analytics A" }, currency: "NGN", now: NOW };

  const [wa, ig] = await db
    .insert(schema.channels)
    .values([
      { businessId: A, kind: "whatsapp", name: "WA", externalId: `wa-${randomUUID()}` },
      { businessId: A, kind: "instagram", name: "IG", externalId: `ig-${randomUUID()}` },
    ])
    .returning();
  const [redShoe, blueDress] = await db
    .insert(schema.products)
    .values([
      { businessId: A, name: "Red Shoe", price: 50_000, stock: 4 },
      { businessId: A, name: "Blue Dress", price: 80_000, stock: 0 },
    ])
    .returning();

  const c1 = await contact(A, { name: "Chi", stage: "customer", marketingConsent: true, birthday: "1900-03-20", language: "en", createdAt: t("2026-03-02T09:00:00Z") });
  const c2 = await contact(A, { name: "Bola", stage: "prospect", marketingConsent: false, language: "pcm", createdAt: t("2026-03-05T08:00:00Z") });
  const c3 = await contact(A, { name: "Sade", stage: "lead", birthday: "1990-04-01", language: "en", createdAt: t("2026-03-06T11:00:00Z") });
  const c4 = await contact(A, { name: "Dayo", stage: "vip", language: "yo", createdAt: t("2026-01-10T10:00:00Z") });
  const c5 = await contact(A, { name: "Emeka", stage: "customer", createdAt: t("2026-01-01T10:00:00Z") });

  // Chat 1 (WhatsApp): three customer messages, the agent answers in 1 min, a person in 30 min. Paid in two parts.
  const v1 = await conv(A, c1.id, wa.id, t("2026-03-02T10:00:00Z"), { sentiment: 50, lastMessageAt: t("2026-03-02T10:36:00Z") });
  await msgs(A, v1.id, wa.id, [
    { at: "2026-03-02T10:00:00Z", dir: "in" },
    { at: "2026-03-02T10:01:00Z", dir: "out" },
    { at: "2026-03-02T10:02:00Z", dir: "out", status: "discarded", meta: { awaitingApproval: true, discardedBy: "u" } },
    { at: "2026-03-02T10:05:00Z", dir: "in" },
    { at: "2026-03-02T10:06:00Z", dir: "in" },
    { at: "2026-03-02T10:20:00Z", dir: "out", author: "system" },
    { at: "2026-03-02T10:35:00Z", dir: "out", author: "human" },
  ]);
  const o1 = await order(A, { contactId: c1.id, conversationId: v1.id, total: 100_000, paid: 100_000, status: "paid", items: [{ productId: redShoe.id, name: "Red Shoe", qty: 2, unitPrice: 50_000 }], createdAt: t("2026-03-02T10:30:00Z") });
  // 23:30 UTC on 2 March is 00:30 on 3 March in Lagos.
  await pay(A, { orderId: o1.id, contactId: c1.id, provider: "paystack", amount: 60_000, paidAt: t("2026-03-02T23:30:00Z") });
  await pay(A, { orderId: o1.id, contactId: c1.id, provider: "transfer", amount: 40_000, paidAt: t("2026-03-04T10:00:00Z") });

  // Chat 2 (Instagram): engaged, an order that is not paid, one approved draft and one still waiting.
  const v2 = await conv(A, c2.id, ig.id, t("2026-03-05T09:00:00Z"), { sentiment: -40, lastMessageAt: t("2026-03-05T09:30:00Z") });
  await msgs(A, v2.id, ig.id, [
    { at: "2026-03-05T09:00:00Z", dir: "in" },
    { at: "2026-03-05T09:03:00Z", dir: "out", meta: { awaitingApproval: true, approvedBy: "u" } },
    { at: "2026-03-05T09:10:00Z", dir: "in" },
    { at: "2026-03-05T09:12:00Z", dir: "out" },
    { at: "2026-03-05T09:30:00Z", dir: "out", status: "draft", meta: { awaitingApproval: true } },
  ]);
  await order(A, { contactId: c2.id, conversationId: v2.id, total: 50_000, status: "pending", createdAt: t("2026-03-05T09:20:00Z") });
  await pay(A, { contactId: c2.id, provider: "paystack", amount: 10_000, status: "refunded", paidAt: t("2026-03-08T10:00:00Z") });

  // Chat 3 (WhatsApp): one message, declined as off-topic, a reply held back, handed to a person.
  const v3 = await conv(A, c3.id, wa.id, t("2026-03-06T12:00:00Z"), { handoffAt: t("2026-03-06T12:10:00Z"), handoffReason: "Asked for a person", mode: "human", status: "needs_human" });
  await msgs(A, v3.id, wa.id, [
    { at: "2026-03-06T12:00:00Z", dir: "in" },
    { at: "2026-03-06T12:05:00Z", dir: "out", meta: { guard: "out_of_scope" } },
    { at: "2026-03-06T12:06:00Z", dir: "out", meta: { guard: "link", heldBack: "..." } },
  ]);

  // Chat 4 (Instagram, a returning customer): an edited draft, a person in 60 min, paid an hour after the first message.
  const v4 = await conv(A, c4.id, ig.id, t("2026-03-07T08:00:00Z"));
  await msgs(A, v4.id, ig.id, [
    { at: "2026-03-07T08:00:00Z", dir: "in" },
    { at: "2026-03-07T08:10:00Z", dir: "out", meta: { awaitingApproval: true, approvedBy: "u", editedBy: "u" } },
    { at: "2026-03-07T08:20:00Z", dir: "in" },
    { at: "2026-03-07T09:20:00Z", dir: "out", author: "human" },
  ]);
  const o3 = await order(A, { contactId: c4.id, conversationId: v4.id, total: 200_000, paid: 200_000, status: "paid", items: [{ productId: "x", name: "Bag", qty: 1, unitPrice: 200_000 }], createdAt: t("2026-03-07T08:30:00Z") });
  await pay(A, { orderId: o3.id, contactId: c4.id, provider: "flutterwave", amount: 200_000, paidAt: t("2026-03-07T09:00:00Z") });

  // An older instalment order: one instalment overdue on 15 March, one paid in the previous period.
  const o5 = await order(A, {
    contactId: c5.id,
    total: 90_000,
    paid: 30_000,
    status: "part_paid",
    schedule: [
      { due: "2026-02-20", amount: 30_000, paidAt: "2026-02-20" },
      { due: "2026-03-10", amount: 30_000 },
      { due: "2026-04-10", amount: 30_000 },
    ],
    createdAt: t("2026-02-01T10:00:00Z"),
  });
  await pay(A, { orderId: o5.id, contactId: c5.id, provider: "paystack", amount: 30_000, paidAt: t("2026-02-20T10:00:00Z") });

  // Memory: interest and stock waits.
  await db.insert(schema.contactFacts).values([
    { businessId: A, contactId: c1.id, kind: "intent", label: "Interested in", value: redShoe.id, createdAt: t("2026-03-02T10:00:00Z") },
    { businessId: A, contactId: c4.id, kind: "intent", label: "Interested in", value: redShoe.id, createdAt: t("2026-03-07T08:00:00Z") },
    { businessId: A, contactId: c2.id, kind: "intent", label: "Interested in", value: blueDress.id, createdAt: t("2026-03-05T09:00:00Z") },
    { businessId: A, contactId: c2.id, kind: "intent", label: "Waiting for stock", value: "Blue Dress", createdAt: t("2026-03-05T09:00:00Z") },
  ]);

  // Bookings: one showed up, one no-show, one booked for later.
  const [fitting] = await db.insert(schema.bookingTypes).values({ businessId: A, key: "fitting_test", name: "Fitting (test)" }).returning();
  await db.insert(schema.bookings).values([
    { businessId: A, reference: "BK-1", typeId: fitting.id, contactId: c1.id, startsAt: t("2026-03-05T10:00:00Z"), endsAt: t("2026-03-05T11:00:00Z"), status: "completed", createdAt: t("2026-03-03T10:00:00Z") },
    { businessId: A, reference: "BK-2", typeId: fitting.id, contactId: c3.id, startsAt: t("2026-03-06T10:00:00Z"), endsAt: t("2026-03-06T11:00:00Z"), status: "no_show", createdAt: t("2026-03-04T10:00:00Z") },
    { businessId: A, reference: "BK-3", typeId: fitting.id, contactId: c4.id, startsAt: t("2026-03-20T10:00:00Z"), endsAt: t("2026-03-20T11:00:00Z"), status: "confirmed", createdAt: t("2026-03-08T10:00:00Z") },
  ]);
  // Follow-ups: a nudge Bola replied to within 72 hours, a reminder nobody answered, one still pending.
  await db.insert(schema.followUps).values([
    { businessId: A, contactId: c2.id, kind: "nudge", dueAt: t("2026-03-05T08:00:00Z"), brief: "x", status: "sent" },
    { businessId: A, contactId: c1.id, kind: "payment_reminder", dueAt: t("2026-03-06T08:00:00Z"), brief: "x", status: "sent" },
    { businessId: A, contactId: c3.id, kind: "nudge", dueAt: t("2026-03-09T08:00:00Z"), brief: "x", status: "pending" },
  ]);

  // WhatsApp charges: March so far (15 days elapsed by "now"), and February (outside the period).
  await db.insert(schema.messagingCosts).values([
    { businessId: A, month: "2026-03", category: "utility", messages: 200, billable: 200, costMicros: 1_400_000 },
    { businessId: A, month: "2026-02", category: "marketing", messages: 50, billable: 50, costMicros: 2_800_000 },
  ]);
  // Content and ads.
  await db.insert(schema.posts).values([
    { businessId: A, channelIds: [ig.id, wa.id], caption: "New in", status: "partly_published", scheduledAt: t("2026-03-05T10:00:00Z"), results: { [ig.id]: { ok: true }, [wa.id]: { ok: false, error: "no" } } },
    { businessId: A, channelIds: [ig.id], caption: "Draft", status: "draft", scheduledAt: t("2026-03-06T10:00:00Z") },
  ]);
  await db.insert(schema.adCampaigns).values([
    { businessId: A, name: "March promo", status: "active", stats: { spend: 100_000, revenue: 400_000, orders: 2, conversations: 9 } },
    { businessId: A, name: "Draft idea", status: "draft", stats: { spend: 0 } },
  ]);

  // Business B (New York): 03:00 UTC on 15 March is still 14 March there. And 23:00 UTC on 28 Feb is in Feb.
  const [bweb] = await db.select().from(schema.channels).where(eq(schema.channels.businessId, B));
  const bc = await contact(B, { name: "Nia", createdAt: t("2026-03-09T10:00:00Z") });
  const bv = await conv(B, bc.id, bweb.id, t("2026-03-09T12:00:00Z"));
  await msgs(B, bv.id, bweb.id, [{ at: "2026-03-09T12:00:00Z", dir: "in" }, { at: "2026-03-09T12:04:00Z", dir: "out" }]);
  await pay(B, { contactId: bc.id, provider: "paystack", amount: 25_000, paidAt: t("2026-03-10T12:00:00Z") });
  await pay(B, { contactId: bc.id, provider: "paystack", amount: 70_000, paidAt: t("2026-03-15T03:00:00Z") });

  // Business C (another account): must never show up.
  const [cweb] = await db.select().from(schema.channels).where(eq(schema.channels.businessId, C));
  const cc = await contact(C, { name: "Stranger", createdAt: t("2026-03-05T10:00:00Z") });
  const cv = await conv(C, cc.id, cweb.id, t("2026-03-05T10:00:00Z"));
  await msgs(C, cv.id, cweb.id, [{ at: "2026-03-05T10:00:00Z", dir: "in" }]);
  await pay(C, { contactId: cc.id, provider: "paystack", amount: 999_999, paidAt: t("2026-03-05T10:00:00Z") });
});
afterAll(() => pool.end());

describe("period", () => {
  it("resolves presets and custom ranges with the previous period of the same length", () => {
    expect(PERIOD).toMatchObject({ from: "2026-03-01", to: "2026-03-14", days: 14, prev: { from: "2026-02-15", to: "2026-02-28" } });
    const seven = resolvePeriod({ period: "7" }, "Africa/Lagos", new Date("2026-03-14T23:30:00Z"));
    expect(seven).toMatchObject({ from: "2026-03-09", to: "2026-03-15", days: 7 }); // already 15 March in Lagos
    expect(resolvePeriod({ period: "bogus" }, "Africa/Lagos", NOW).days).toBe(30);
    expect(resolvePeriod({ period: "custom", from: "2026-03-10", to: "2027-01-01" }, "Africa/Lagos", NOW).to).toBe("2026-03-15");
  });
});

describe("money", () => {
  it("totals, days in the business's timezone, methods, balances and the previous period", async () => {
    const m = await moneySection(scopeA, PERIOD);
    expect(m.cur).toEqual({ collected: 300_000, payments: 3, ordersCreated: 3, createdValue: 350_000, ordersPaid: 2, paidValue: 300_000, aov: 150_000, collectionRate: 85.7, refunds: 10_000, refundCount: 1 });
    expect(m.prev?.collected).toBe(30_000);
    expect(m.days).toHaveLength(14);
    const day = (d: string) => m.days.find((x) => x.day === d)!;
    expect(day("2026-03-02").collected).toBe(0);
    expect(day("2026-03-03").collected).toBe(60_000);
    expect(day("2026-03-04")).toEqual({ day: "2026-03-04", collected: 40_000, ordersCreated: 0, ordersPaid: 1 });
    expect(day("2026-03-07")).toEqual({ day: "2026-03-07", collected: 200_000, ordersCreated: 1, ordersPaid: 1 });
    expect(m.prevDays?.find((x) => x.day === "2026-02-20")?.collected).toBe(30_000);
    expect(m.methods.map((x) => [x.key, x.amount, x.share])).toEqual([["flutterwave", 200_000, 66.7], ["paystack", 60_000, 20], ["transfer", 40_000, 13.3]]);
    expect(m.owed).toEqual({ openOrders: 2, balance: 110_000, overdueCount: 1, overdueAmount: 30_000 });
    expect(m.insights.collected).toBe("You collected ₦3,000 from 3 payments, up 900% on the previous period.");
    expect(m.insights.methods).toBe("Flutterwave carried 67% of the money collected.");
  });
});

describe("funnel", () => {
  it("counts started → engaged → ordered → paid per channel, and time to first payment", async () => {
    const f = await funnelSection(scopeA, PERIOD);
    expect(f.total).toEqual({ started: 4, engaged: 3, ordered: 3, paid: 2 });
    expect(f.conversion).toBe(50);
    const by = Object.fromEntries(f.channels.map((c) => [c.key, c]));
    expect(by.whatsapp).toMatchObject({ started: 2, engaged: 1, ordered: 1, paid: 1, conversion: 50, hoursToPay: 13.5 });
    expect(by.instagram).toMatchObject({ started: 2, engaged: 2, ordered: 2, paid: 1, conversion: 50, hoursToPay: 1 });
    expect(f.hoursToPay).toEqual({ median: 7.3, p90: 12.3 });
  });
});

describe("agent", () => {
  it("reply shares, first-response times for the agent and people, hand-overs, approvals and guardrails", async () => {
    const a = await agentSection(scopeA, PERIOD);
    expect(a.replies).toEqual({ ai: 6, human: 2 });
    expect(a.aiShare).toBe(75);
    expect(a.response.ai).toEqual({ turns: 5, median: 3, p90: 8 });
    expect(a.response.human).toEqual({ turns: 2, median: 45, p90: 57 });
    expect(a.active).toBe(4);
    expect(a.handed).toBe(1);
    expect(a.handoverRate).toBe(25);
    expect(a.reasons).toEqual([{ reason: "Asked for a person", chats: 1 }]);
    expect(a.approval).toEqual({ approved: 1, edited: 1, discarded: 1, pending: 1 });
    expect(a.scopeRefusals).toBe(1);
    expect(a.guardrailHolds).toBe(1);
    expect(a.sentiment).toMatchObject({ measured: 2, positive: 1, negative: 1 });
    expect(a.languages.map((l) => [l.key, l.customers])).toEqual([["en", 2], ["pcm", 1], ["yo", 1]]);
    expect(a.insights.response).toBe("The agent answers in a median of 3 min; people take 45 min (15× longer).");
  });
});

describe("customers", () => {
  it("new vs returning, top customers, stages, birthdays, stock waits and consent", async () => {
    const c = await customersSection(scopeA, PERIOD);
    expect(c.cur).toEqual({ new: 3, returning: 1 });
    expect(c.top.map((x) => [x.name, x.paid])).toEqual([["Dayo", 200_000], ["Chi", 100_000]]);
    expect(Object.fromEntries(c.stages.map((s) => [s.key, s.customers]))).toEqual({ lead: 1, prospect: 1, customer: 2, vip: 1, lost: 0 });
    expect(c.birthdays).toBe(1);
    expect(c.waiting).toBe(1);
    expect(c.consent).toEqual({ yes: 1, no: 1, unknown: 3 });
    expect(c.consentRate).toBe(20);
  });
});

describe("channels", () => {
  it("chats and money by channel, and WhatsApp cost per sale prorated from messaging_costs", async () => {
    const ch = await channelsSection(scopeA, PERIOD);
    const by = Object.fromEntries(ch.list.map((c) => [c.key, c]));
    expect(by.whatsapp).toMatchObject({ chats: 2, chatShare: 50, orders: 1, revenue: 100_000, revenueShare: 33.3 });
    expect(by.instagram).toMatchObject({ chats: 2, chatShare: 50, orders: 1, revenue: 200_000, revenueShare: 66.7 });
    expect(ch.insights.mix).toBe("Instagram brought 67% of sales but only 50% of chats.");
    // US$1.40 for 15 elapsed days of March, 14 of them in the period.
    expect(ch.whatsapp.costMicros).toBe(1_306_667);
    expect(ch.whatsapp.sales).toBe(1);
    expect(ch.whatsapp.costPerSaleMicros).toBe(1_306_667);
  });
});

describe("products, bookings, content", () => {
  it("best sellers, most asked-about and out-of-stock demand", async () => {
    const p = await productsSection(scopeA, PERIOD);
    expect(p.sellers).toEqual([{ name: "Bag", units: 1, revenue: 200_000 }, { name: "Red Shoe", units: 2, revenue: 100_000 }]);
    expect(p.asked.map((x) => [x.name, x.customers])).toEqual([["Red Shoe", 2], ["Blue Dress", 1]]);
    expect(p.outOfStock).toEqual([{ name: "Blue Dress", waiting: 1, asked: 1 }]);
  });

  it("bookings show rate and follow-up outcomes within 72 hours", async () => {
    const b = await bookingsSection(scopeA, PERIOD);
    expect(b.totals).toEqual({ booked: 3, held: 2, completed: 1, noShow: 1, cancelled: 0, upcoming: 0 });
    expect(b.showRate).toBe(50);
    expect(b.followUpTotals).toEqual({ sent: 2, replied: 1, paid: 0, booked: 0 });
  });

  it("posts per channel and ads ROAS", async () => {
    const c = await contentSection(scopeA, PERIOD);
    expect(c.posts).toEqual([{ key: "instagram", channel: "Instagram", posts: 1 }]);
    expect(c.spend).toBe(100_000);
    expect(c.roas).toBe(4);
    expect(c.ads).toHaveLength(1);
  });
});

describe("several businesses and isolation", () => {
  it("lists only the owner's businesses", async () => {
    const mine = await performanceBusinesses(ownerId);
    expect(mine.map((b) => b.id).sort()).toEqual([A, B].sort());
  });

  it("totals A and B, each on its own local days, never C", async () => {
    const both: Scope = { businessIds: [A, B], names: {}, currency: "NGN", now: NOW };
    const onlyB: Scope = { businessIds: [B], names: {}, currency: "NGN", now: NOW };
    expect((await moneySection(onlyB, PERIOD)).cur.collected).toBe(95_000);
    const m = await moneySection(both, PERIOD);
    expect(m.cur.collected).toBe(395_000);
    expect(m.days.find((d) => d.day === "2026-03-14")?.collected).toBe(70_000);
    expect((await funnelSection(both, PERIOD)).total.started).toBe(5);
    expect((await agentSection(both, PERIOD)).replies.ai).toBe(7);
    const c = await customersSection(both, PERIOD);
    expect(c.top.map((x) => x.name)).not.toContain("Stranger");
    expect((await channelsSection(both, PERIOD)).revTotal).toBe(395_000);
  });

  it("a scope with only C sees none of A's figures", async () => {
    const onlyC: Scope = { businessIds: [C], names: {}, currency: "NGN", now: NOW };
    expect((await moneySection(onlyC, PERIOD)).cur.collected).toBe(999_999);
    expect((await funnelSection(onlyC, PERIOD)).total.started).toBe(1);
    expect((await productsSection(onlyC, PERIOD)).sellers).toEqual([]);
  });
});

describe("csv", () => {
  it("writes every table of a section with money in naira and formula-safe cells", async () => {
    const csv = tablesToCsv(await sectionTables("money", scopeA, PERIOD), "NGN");
    expect(csv.startsWith("﻿Money per day\r\nDay,Collected (NGN),Orders created,Orders paid,Previous period day,Previous collected (NGN)\r\n")).toBe(true);
    expect(csv).toContain("2026-03-03,600.00,0,0,2026-02-17,0.00");
    expect(csv).toContain("Flutterwave,1,2000.00,66.7");
    expect(csvCell("=HYPERLINK(1)")).toBe("'=HYPERLINK(1)");
    expect(csvCell("-12.5")).toBe("-12.5");
    expect(csvCell('a,"b"')).toBe('"a,""b"""');
  });
});
