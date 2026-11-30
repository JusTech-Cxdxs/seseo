/**
 * Invented history for the demo businesses, so the Performance dashboard has ~180 days to show (so a 90-day period has a previous period to compare with): chats on
 * every channel, replies by the agent and by people, drafts, hand-overs, orders, payments (Paystack,
 * Flutterwave, transfer), instalments, refunds, bookings, follow-ups, WhatsApp charges, posts and ads.
 * Every name and number is made up. Demo only: it touches nothing but the demo owner's businesses, and
 * refuses to run in production.
 *
 * Idempotent: it removes what it generated before (marked with `demoHistory`, references starting
 * SO-H-/PAY-H-/BK-H-, "(demo)" ads) and generates the same history again from a fixed seed, ending
 * yesterday.
 *
 *   npx tsx scripts/demo-history.ts            (DEMO_HISTORY_DAYS=180)
 */
import "./load-env";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { db, pool, schema } from "@/db";
import { addDays, localDay, zonedToUtc } from "@/lib/time";

const EMAIL = process.env.SEED_EMAIL ?? "demo@seseo.app";
const DAYS = Math.min(365, Math.max(7, Number(process.env.DEMO_HISTORY_DAYS ?? 180)));
const MARK = { demoHistory: true };

// A small seeded random generator (mulberry32), so every run produces the same history.
let seed = 20261130;
function rnd() {
  seed |= 0;
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const chance = (p: number) => rnd() < p;
const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));
const pick = <T,>(xs: readonly T[]) => xs[Math.floor(rnd() * xs.length)];
function weighted<T extends string>(w: Record<T, number>): T {
  const total = Object.values<number>(w).reduce((a, b) => a + b, 0);
  let r = rnd() * total;
  for (const [k, v] of Object.entries<number>(w)) if ((r -= v) < 0) return k as T;
  return Object.keys(w)[0] as T;
}

const FIRST = ["Chinedu", "Ngozi", "Tunde", "Aisha", "Emeka", "Funke", "Ibrahim", "Kemi", "Uche", "Bola", "Yusuf", "Ada", "Segun", "Halima", "Obinna", "Zainab", "Femi", "Amaka", "Musa", "Tolu", "Ifeoma", "Kunle", "Hauwa", "Chioma", "Dele", "Bisi", "Nnamdi", "Sade", "Gbenga", "Rukayat"];
const LAST = ["Okafor", "Adeyemi", "Bello", "Eze", "Balogun", "Ibrahim", "Okonkwo", "Ogunleye", "Abubakar", "Nwosu", "Adebayo", "Danjuma", "Obi", "Afolabi", "Lawal", "Chukwu", "Oyelaran", "Musa", "Ikenna", "Akande"];
const HANDOFF = ["Asked for a person", "Asked for a financing quote", "Price negotiation beyond the limit", "Complaint about delivery", "Agent reply held back (amount)", "Refund request", "Asked about a trade-in"];
const LANG = { en: 70, pcm: 15, yo: 7, ha: 4, ig: 4 } as const;

type Biz = typeof schema.businesses.$inferSelect;
type Profile = {
  perDay: [number, number];
  channels: Record<string, number>;
  providers: Record<string, number>;
  orderRate: number;
  bookRate: number;
  instalments: boolean;
};
const PROFILES: Record<string, Profile> = {
  "Eko Motors": { perDay: [2, 6], channels: { whatsapp: 50, instagram: 18, messenger: 12, tiktok: 6, email: 6, webchat: 8 }, providers: { paystack: 50, transfer: 42, flutterwave: 8 }, orderRate: 0.32, bookRate: 0.25, instalments: true },
  "Adire House": { perDay: [5, 12], channels: { instagram: 42, whatsapp: 34, tiktok: 14, webchat: 10 }, providers: { transfer: 55, paystack: 28, flutterwave: 17 }, orderRate: 0.5, bookRate: 0.1, instalments: false },
};

async function main() {
  if (process.env.NODE_ENV === "production") throw new Error("demo-history is for demo databases only.");
  const [user] = await db.select().from(schema.users).where(eq(schema.users.email, EMAIL));
  if (!user) throw new Error(`No demo owner ${EMAIL}; run npm run db:seed first.`);
  const ms = await db.select().from(schema.memberships).where(eq(schema.memberships.userId, user.id));
  const all = ms.length ? await db.select().from(schema.businesses).where(inArray(schema.businesses.accountId, ms.map((m) => m.accountId))) : [];
  const businesses = all.filter((b) => PROFILES[b.name]);
  if (!businesses.length) throw new Error("The demo businesses (Eko Motors, Adire House) were not found.");
  for (const b of businesses) {
    await wipe(b.id);
    const n = await generate(b, PROFILES[b.name]);
    console.log(`${b.name}: ${n.conversations} chats, ${n.messages} messages, ${n.orders} orders, ${n.payments} payments, ${n.bookings} bookings over ${DAYS} days`);
  }
}

async function wipe(businessId: string) {
  const contactIds = (await db.execute<{ id: string }>(sql`select id from contacts where business_id = ${businessId} and source @> '{"demoHistory": true}'::jsonb`)).rows.map((r) => r.id);
  await db.execute(sql`delete from payments where business_id = ${businessId} and reference like 'PAY-H-%'`);
  await db.execute(sql`delete from orders where business_id = ${businessId} and reference like 'SO-H-%'`);
  await db.execute(sql`delete from bookings where business_id = ${businessId} and reference like 'BK-H-%'`);
  if (contactIds.length) await db.delete(schema.contacts).where(and(eq(schema.contacts.businessId, businessId), inArray(schema.contacts.id, contactIds)));
  await db.execute(sql`delete from posts where business_id = ${businessId} and campaign = 'demo-history'`);
  await db.execute(sql`delete from ad_campaigns where business_id = ${businessId} and name like '(demo) %'`);
  await db.execute(sql`delete from messaging_costs where business_id = ${businessId}`);
}

async function ensureChannels(b: Biz, kinds: string[]) {
  const have = await db.select().from(schema.channels).where(eq(schema.channels.businessId, b.id));
  for (const k of kinds) {
    if (have.some((c) => c.kind === k)) continue;
    const [c] = await db
      .insert(schema.channels)
      .values({ businessId: b.id, kind: k, name: `${k[0].toUpperCase()}${k.slice(1)} · ${b.name} (demo)`, externalId: `demo-${b.slug}-${k}`, config: { ...MARK } })
      .onConflictDoNothing()
      .returning();
    if (c) have.push(c);
  }
  return have;
}

async function generate(b: Biz, prof: Profile) {
  seed = 20261130 + b.name.length * 7919;
  const tz = b.timezone;
  const today = localDay(new Date(), tz);
  const channels = await ensureChannels(b, Object.keys(prof.channels));
  const chanOf = (k: string) => channels.find((c) => c.kind === k)!;
  if (b.name === "Adire House") {
    const [g] = await db.select().from(schema.products).where(and(eq(schema.products.businessId, b.id), eq(schema.products.name, "Aso-oke gele")));
    if (!g) await db.insert(schema.products).values({ businessId: b.id, name: "Aso-oke gele", category: "Women", price: 25_000_00, stock: 0, description: "Hand-woven aso-oke head tie.", attributes: { demoHistory: "true" } });
  }
  const products = await db.select().from(schema.products).where(and(eq(schema.products.businessId, b.id), eq(schema.products.active, true)));
  const types = await db.select().from(schema.bookingTypes).where(eq(schema.bookingTypes.businessId, b.id));
  const people: Array<{ id: string; created: Date }> = [];
  const counts = { conversations: 0, messages: 0, orders: 0, payments: 0, bookings: 0 };
  const waFollowUps = new Map<string, number>();
  const waService = new Map<string, number>();
  let ref = 0;
  // One conversation per customer per channel: a returning customer carries on in their chat.
  const convByKey = new Map<string, string>();

  for (let i = DAYS; i >= 1; i--) {
    const day = addDays(today, -i);
    const weekday = new Date(`${day}T12:00:00Z`).getUTCDay();
    const growth = 0.75 + 0.5 * ((DAYS - i) / DAYS); // business picks up over the quarter
    const perDay = Math.round(int(prof.perDay[0], prof.perDay[1]) * growth * (weekday === 0 ? 0.5 : 1));
    const contacts: Array<typeof schema.contacts.$inferInsert> = [];
    const convs: Array<typeof schema.conversations.$inferInsert> = [];
    const msgs: Array<typeof schema.messages.$inferInsert> = [];
    const orders: Array<typeof schema.orders.$inferInsert> = [];
    const pays: Array<typeof schema.payments.$inferInsert> = [];
    const facts: Array<typeof schema.contactFacts.$inferInsert> = [];
    const bks: Array<typeof schema.bookings.$inferInsert> = [];
    const fus: Array<typeof schema.followUps.$inferInsert> = [];

    for (let k = 0; k < perDay; k++) {
      const kind = weighted(prof.channels);
      const ch = chanOf(kind);
      const start = new Date(zonedToUtc(day, `${String(int(7, 21)).padStart(2, "0")}:${String(int(0, 59)).padStart(2, "0")}`, tz).getTime() + int(0, 59) * 1000);
      let contactId: string;
      const returning = people.length > 10 && chance(0.25) ? pick(people) : null;
      if (returning) contactId = returning.id;
      else {
        contactId = randomUUID();
        const consent = rnd();
        contacts.push({
          id: contactId,
          businessId: b.id,
          name: `${pick(FIRST)} ${pick(LAST)}`,
          phone: `+23480${String(int(10_000_000, 99_999_999))}`,
          language: weighted(LANG),
          birthday: chance(0.4) ? `1900-${String(int(1, 12)).padStart(2, "0")}-${String(int(1, 28)).padStart(2, "0")}` : null,
          marketingConsent: consent < 0.45 ? true : consent < 0.6 ? false : null,
          consentAt: consent < 0.6 ? start : null,
          city: pick(["Lagos", "Abuja", "Ibadan", "Port Harcourt", "Kano", "Enugu", "Benin City"]),
          source: { channel: kind, ...MARK },
          lastSeenAt: start,
          createdAt: start,
        });
        people.push({ id: contactId, created: start });
      }
      const existing = convByKey.get(`${contactId}:${ch.id}`);
      const convId = existing ?? randomUUID();
      convByKey.set(`${contactId}:${ch.id}`, convId);
      const inbound = chance(0.68) ? int(2, 6) : 1;
      let t = start.getTime();
      let last = t;
      const handover = chance(0.1);
      const offTopic = !handover && chance(0.03);
      const held = !handover && !offTopic && chance(0.015);
      const sale = inbound >= 2 && chance(prof.orderRate);
      const product = products.length ? pick(products.filter((p) => p.stock !== 0).length ? products.filter((p) => p.stock !== 0) : products) : null;
      const asked = products.length ? pick(products) : null;
      for (let j = 0; j < inbound; j++) {
        msgs.push({ businessId: b.id, conversationId: convId, channelId: ch.id, direction: "in", author: "customer", body: j === 0 ? `Hello, I'm interested in ${asked?.name ?? "your products"}` : pick(["How much?", "Do you deliver to Abuja?", "Is it available?", "Okay, let me think", "Can I pay in parts?", "I'll take it", "What colours do you have?"]), status: "received", externalId: `demo-h-${randomUUID()}`, createdAt: new Date(t) });
        const human = handover && j > 0;
        const delayMin = human ? int(4, 140) : rnd() * 2.5 + 0.2;
        t += delayMin * 60_000;
        const draft = !human && sale && j === inbound - 1;
        const fate = draft ? weighted({ approved: 76, edited: 16, discarded: 8 }) : null;
        const meta: Record<string, unknown> = { ...MARK, lang: "en" };
        if (offTopic && j === 0) meta.guard = "out_of_scope";
        if (held && j === 0) Object.assign(meta, { guard: "amount", heldBack: "(demo)" });
        if (fate) Object.assign(meta, { awaitingApproval: true, ...(fate !== "discarded" ? { approvedBy: "demo" } : { discardedBy: "demo" }), ...(fate === "edited" ? { editedBy: "demo", original: "(demo)" } : {}) });
        msgs.push({ businessId: b.id, conversationId: convId, channelId: ch.id, direction: "out", author: human ? "human" : "ai", body: human ? "Thanks for waiting, I'm here to help." : "Happy to help! Here are the details.", status: fate === "discarded" ? "discarded" : "read", meta, createdAt: new Date(t) });
        if (fate === "discarded") {
          t += int(2, 20) * 60_000;
          msgs.push({ businessId: b.id, conversationId: convId, channelId: ch.id, direction: "out", author: "human", body: "Let me confirm that for you.", status: "read", meta: { ...MARK }, createdAt: new Date(t) });
        }
        if (kind === "whatsapp") waService.set(day.slice(0, 7), (waService.get(day.slice(0, 7)) ?? 0) + 1);
        last = t;
        t += int(1, 30) * 60_000;
      }
      if (asked && chance(0.6)) facts.push({ businessId: b.id, contactId, kind: "intent", label: "Interested in", value: asked.id, addedBy: "ai", createdAt: start });
      if (asked && asked.stock === 0 && chance(0.25)) facts.push({ businessId: b.id, contactId, kind: "intent", label: "Waiting for stock", value: asked.name, addedBy: "ai", createdAt: start });

      if (sale && product) {
        const qty = product.price > 10_000_000_00 ? 1 : int(1, 3);
        const total = product.price * qty;
        const orderId = randomUUID();
        const created = new Date(last + 60_000);
        const instal = prof.instalments && product.instalmentMonths && total > 20_000_000_00 && chance(0.35);
        const willPay = chance(instal ? 0.9 : 0.62);
        const paidAt = new Date(created.getTime() + (rnd() < 0.6 ? rnd() * 6 : rnd() * 72) * 3600_000);
        const provider = weighted(prof.providers);
        let paid = 0;
        let schedule: Array<{ due: string; amount: number; paidAt?: string }> = [];
        let status = "pending";
        if (instal) {
          const deposit = Math.round(total * 0.3);
          const rest = total - deposit;
          const months = Math.min(6, product.instalmentMonths!);
          schedule = [{ due: day, amount: deposit, ...(willPay ? { paidAt: day } : {}) }];
          for (let mth = 1; mth <= months; mth++) {
            const due = addDays(day, 30 * mth);
            const amount = mth === months ? rest - Math.floor(rest / months) * (months - 1) : Math.floor(rest / months);
            const onTime = willPay && due < today && chance(0.8);
            schedule.push({ due, amount, ...(onTime ? { paidAt: due } : {}) });
          }
          for (const s of schedule) if (s.paidAt) {
            paid += s.amount;
            pays.push({ businessId: b.id, orderId, contactId, provider, reference: `PAY-H-${randomUUID().slice(0, 12)}`, amount: s.amount, status: "paid", paidAt: s.paidAt === day ? paidAt : zonedToUtc(s.paidAt, "10:00", tz), confirmedBy: provider === "transfer" ? "demo" : provider, createdAt: created });
          }
          status = paid >= total ? "paid" : paid > 0 ? "part_paid" : "pending";
        } else if (willPay && paidAt.getTime() < Date.now()) {
          paid = total;
          status = "paid";
          const refunded = chance(0.03);
          pays.push({ businessId: b.id, orderId, contactId, provider, reference: `PAY-H-${randomUUID().slice(0, 12)}`, amount: total, status: refunded ? "refunded" : "paid", paidAt, confirmedBy: provider === "transfer" ? "demo" : provider, createdAt: created });
          if (refunded) {
            paid = 0;
            status = "refunded";
          }
        } else if (chance(0.3)) {
          status = "cancelled";
        }
        orders.push({ id: orderId, businessId: b.id, reference: `SO-H-${b.slug.replace(/-/g, "").slice(0, 4).toUpperCase()}-${String(++ref).padStart(5, "0")}`, contactId, conversationId: convId, items: [{ productId: product.id, name: product.name, qty, unitPrice: product.price }], subtotal: total, total, paid, status, schedule, attribution: { channel: kind, ...MARK }, createdAt: created, updatedAt: paidAt });
        if (status === "pending" && chance(0.7)) fus.push({ businessId: b.id, contactId, conversationId: convId, kind: "payment_reminder", dueAt: new Date(created.getTime() + 24 * 3600_000), brief: "Payment reminder", status: "sent", cancelOn: ["paid"], createdAt: created });
      }
      if (inbound >= 2 && types.length && chance(prof.bookRate)) {
        const type = pick(types);
        const startsAt = zonedToUtc(addDays(day, int(1, 5)), `${String(int(9, 16)).padStart(2, "0")}:00`, tz);
        if (startsAt.getTime() < Date.now()) {
          bks.push({ businessId: b.id, reference: `BK-H-${randomUUID().slice(0, 8).toUpperCase()}`, typeId: type.id, contactId, productId: product?.id, conversationId: convId, startsAt, endsAt: new Date(startsAt.getTime() + type.durationMin * 60_000), status: weighted({ completed: 70, no_show: 20, cancelled: 10 }), createdAt: new Date(last), createdBy: "ai" });
        }
      }
      if (inbound === 1 && chance(0.5)) {
        const due = new Date(last + 22 * 3600_000);
        fus.push({ businessId: b.id, contactId, conversationId: convId, kind: "nudge", dueAt: due, brief: "Gentle nudge", status: due.getTime() < Date.now() ? "sent" : "skipped", createdAt: new Date(last) });
        if (kind === "whatsapp") waFollowUps.set(day.slice(0, 7), (waFollowUps.get(day.slice(0, 7)) ?? 0) + 1);
        if (chance(0.35) && due.getTime() + 3 * 3600_000 < Date.now()) {
          const back = new Date(due.getTime() + int(10, 600) * 60_000);
          msgs.push({ businessId: b.id, conversationId: convId, channelId: ch.id, direction: "in", author: "customer", body: "Sorry for the late reply, still interested", status: "received", externalId: `demo-h-${randomUUID()}`, createdAt: back });
          msgs.push({ businessId: b.id, conversationId: convId, channelId: ch.id, direction: "out", author: "ai", body: "Welcome back! Here's where we left off.", status: "read", meta: { ...MARK }, createdAt: new Date(back.getTime() + 60_000) });
          last = back.getTime() + 60_000;
        }
      }
      if (!existing) convs.push({
        id: convId,
        businessId: b.id,
        contactId,
        channelId: ch.id,
        status: "closed",
        mode: handover ? "human" : "ai",
        handoffReason: handover ? pick(HANDOFF) : held ? "Agent reply held back (amount)" : null,
        handoffAt: handover || held ? new Date(start.getTime() + 3 * 60_000) : null,
        lastInboundAt: new Date(last),
        lastMessageAt: new Date(last),
        lastPreview: "(demo history)",
        sentiment: chance(0.6) ? Math.round(rnd() * 150 - 60) : null,
        createdAt: start,
      });
    }

    if (contacts.length) await db.insert(schema.contacts).values(contacts);
    if (convs.length) await db.insert(schema.conversations).values(convs);
    for (let s = 0; s < msgs.length; s += 500) await db.insert(schema.messages).values(msgs.slice(s, s + 500));
    if (orders.length) await db.insert(schema.orders).values(orders);
    if (pays.length) await db.insert(schema.payments).values(pays);
    if (facts.length) await db.insert(schema.contactFacts).values(facts).onConflictDoNothing();
    if (bks.length) await db.insert(schema.bookings).values(bks);
    if (fus.length) await db.insert(schema.followUps).values(fus);
    counts.conversations += convs.length;
    counts.messages += msgs.length;
    counts.orders += orders.length;
    counts.payments += pays.length;
    counts.bookings += bks.length;

    // Posts: about three a week.
    if (chance(0.42)) {
      const targets = channels.filter((c) => ["instagram", "messenger", "tiktok"].includes(c.kind)).filter(() => chance(0.7));
      if (targets.length) {
        await db.insert(schema.posts).values({
          businessId: b.id,
          channelIds: targets.map((c) => c.id),
          caption: `This week at ${b.name} (demo)`,
          status: "published",
          scheduledAt: zonedToUtc(day, "11:00", tz),
          results: Object.fromEntries(targets.map((c) => [c.id, { ok: true }])),
          campaign: "demo-history",
          createdBy: chance(0.5) ? "ai" : "human",
        });
      }
    }
  }

  await db.execute(sql`
    update conversations c set last_message_at = m.mx, last_inbound_at = m.mi
    from (select conversation_id, max(created_at) as mx, max(created_at) filter (where direction = 'in') as mi from messages where business_id = ${b.id} group by 1) m
    where m.conversation_id = c.id and c.business_id = ${b.id} and c.last_preview = '(demo history)'`);

  // Stage and lifetime value from what each invented customer paid.
  await db.execute(sql`
    update contacts ct set
      lifetime_value = coalesce(p.total, 0),
      stage = case when coalesce(p.total, 0) >= ${b.name === "Eko Motors" ? 60_000_000_00 : 300_000_00} then 'vip'
                   when coalesce(p.total, 0) > 0 then 'customer'
                   when exists (select 1 from orders o where o.contact_id = ct.id) then 'prospect'
                   when ct.created_at < now() - interval '45 days' and random() < 0.2 then 'lost'
                   else 'lead' end
    from (select c.id, (select sum(x.amount) from payments x where x.contact_id = c.id and x.status = 'paid') as total from contacts c where c.business_id = ${b.id}) p
    where p.id = ct.id and ct.business_id = ${b.id} and ct.source @> '{"demoHistory": true}'::jsonb`);

  // WhatsApp charges per month: free service replies, utility follow-ups, a few marketing templates.
  const months = new Set([...waService.keys(), ...waFollowUps.keys()]);
  for (const month of months) {
    const service = waService.get(month) ?? 0;
    const utility = waFollowUps.get(month) ?? 0;
    const marketing = Math.round(utility / 4);
    const rows = [
      { category: "service", messages: service, billable: 0, costMicros: 0 },
      { category: "utility", messages: utility, billable: utility, costMicros: utility * 6_700 },
      { category: "marketing", messages: marketing, billable: marketing, costMicros: marketing * 51_600 },
    ];
    for (const r of rows) {
      await db
        .insert(schema.messagingCosts)
        .values({ businessId: b.id, month, channelKind: "whatsapp", ...r })
        .onConflictDoUpdate({ target: [schema.messagingCosts.businessId, schema.messagingCosts.month, schema.messagingCosts.channelKind, schema.messagingCosts.category], set: r });
    }
  }

  // Two ad campaigns with stats as if synced from Meta.
  const big = b.name === "Eko Motors";
  await db.insert(schema.adCampaigns).values([
    { businessId: b.id, name: `(demo) ${big ? "Pickup season" : "Adire weekend drop"}`, status: "active", objective: "messages", dailyBudget: big ? 25_000_00 : 8_000_00, approvedBy: "demo", stats: { spend: big ? 1_850_000_00 : 420_000_00, impressions: big ? 210_000 : 96_000, clicks: big ? 3_400 : 2_150, conversations: big ? 180 : 310, orders: big ? 4 : 41, revenue: big ? 119_600_000_00 : 1_845_000_00 } },
    { businessId: b.id, name: `(demo) ${big ? "Fleet owners retarget" : "Owambe lookbook"}`, status: "ended", objective: "retarget", dailyBudget: big ? 15_000_00 : 5_000_00, approvedBy: "demo", stats: { spend: big ? 900_000_00 : 260_000_00, impressions: big ? 88_000 : 51_000, clicks: big ? 1_200 : 900, conversations: big ? 60 : 120, orders: big ? 1 : 12, revenue: big ? 38_500_000_00 : 540_000_00 } },
  ]);
  return counts;
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
