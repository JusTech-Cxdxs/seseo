import { and, asc, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import type { Instalment } from "@/db/schema";
import { audit } from "@/lib/audit";
import { sendMessage } from "@/lib/conversations";
import { formatMoney } from "@/lib/money";
import { notifyOwner } from "@/lib/notify";
import { enqueue } from "@/lib/queue";
import { reference } from "@/lib/refs";
import { businessKeys, confirmFromProvider, latestDm, markPaid, paymentLink, SaleError } from "@/lib/sales";
import { open, seal } from "@/lib/secret-box";
import { addDays, localDay } from "@/lib/time";
import { isDryRun, providerCall } from "./api";
import { allocate, amountDueNow, daysBetween, lateFeeFor, nextInstalment, shortDate, statementLine } from "./schedule";

/**
 * Collecting money without the owner having to be there: instalment reminders, payment links for exactly the
 * next instalment, card auto-debit for customers who agreed, late fees (off by default), credit from
 * over-payments, and rescheduling within the business's rules. Every action here is idempotent: the daily run
 * and the auto-debit job can run twice without sending a reminder twice or charging a card twice.
 */

export type CollectionSettings = typeof schema.collectionSettings.$inferSelect;

export const DEFAULT_SETTINGS: Omit<CollectionSettings, "businessId" | "updatedAt"> = {
  virtualAccounts: false,
  virtualAccountProvider: "paystack",
  preferredBank: "wema-bank",
  autoDebit: true,
  reminders: true,
  lateFeeEnabled: false,
  lateFeeBps: 0,
  lateFeeFlat: 0,
  lateFeeAfterDays: 3,
  customerRescheduleDays: 0,
  customerReschedulesPerOrder: 1,
  lastRunDay: null,
};

export async function collectionSettings(businessId: string): Promise<CollectionSettings> {
  const [row] = await db.select().from(schema.collectionSettings).where(eq(schema.collectionSettings.businessId, businessId));
  return row ?? { businessId, updatedAt: new Date(), ...DEFAULT_SETTINGS };
}

export async function saveCollectionSettings(businessId: string, patch: Partial<Omit<CollectionSettings, "businessId" | "updatedAt">>) {
  await db
    .insert(schema.collectionSettings)
    .values({ businessId, ...DEFAULT_SETTINGS, ...patch })
    .onConflictDoUpdate({ target: schema.collectionSettings.businessId, set: { ...patch, updatedAt: new Date() } });
  return collectionSettings(businessId);
}

/** Auto-debit retries after a failed charge: tomorrow, then three days later. */
export const AUTODEBIT_BACKOFF_HOURS = [24, 72];
export const AUTODEBIT_MAX_ATTEMPTS = AUTODEBIT_BACKOFF_HOURS.length + 1;
/** Reminder days relative to the due date: 3 and 1 day before, 1, 3 and 7 days overdue. */
export const REMINDER_DAYS = [3, 1, -1, -3, -7];

// ---------------------------------------------------------------- credit

export async function creditBalance(contactId: string) {
  const [r] = await db.select({ v: sql<number>`coalesce(sum(${schema.creditLedger.amount}),0)::bigint` }).from(schema.creditLedger).where(eq(schema.creditLedger.contactId, contactId));
  return Number(r?.v ?? 0);
}

/** Use the customer's credit towards an order (oldest instalment first). Returns what was applied. */
export async function applyCredit(orderId: string, max?: number) {
  const [o] = await db.select().from(schema.orders).where(eq(schema.orders.id, orderId));
  if (!o || !["pending", "part_paid"].includes(o.status)) return 0;
  const amount = Math.min(await creditBalance(o.contactId), max ?? o.total - o.paid, o.total - o.paid);
  if (amount <= 0) return 0;
  const ref = reference("CRD", 8);
  await db.insert(schema.payments).values({ businessId: o.businessId, orderId: o.id, contactId: o.contactId, provider: "credit", reference: ref, amount, currency: o.currency, status: "processing", providerData: { credit: true } });
  await markPaid(ref, { confirmedBy: "credit" });
  return amount;
}

// ---------------------------------------------------------------- saved cards (auto-debit)

type PaystackAuth = { authorization_code?: string; reusable?: boolean; signature?: string; last4?: string; bank?: string; brand?: string; card_type?: string; exp_month?: string; exp_year?: string; channel?: string };

/**
 * After a verified Paystack card payment on an order that still has instalments: keep the reusable authorization
 * (sealed) and ask the customer whether to charge that card automatically on each due date. Cards from one-off
 * payments are not kept.
 */
export async function rememberCard(businessId: string, contactId: string, raw: Record<string, unknown>, order: typeof schema.orders.$inferSelect | null) {
  const a = (raw.authorization ?? {}) as PaystackAuth;
  const email = String((raw.customer as { email?: string } | undefined)?.email ?? "");
  if (a.channel !== "card" || !a.reusable || !a.authorization_code || !email) return null;
  // Keep a card only when it could be used: auto-debit is offered and the order still has instalments to pay.
  const settings = await collectionSettings(businessId);
  if (!settings.autoDebit || !order || order.status === "paid" || !order.schedule.length) return null;
  const signature = a.signature ?? `${a.last4}-${a.exp_month}-${a.exp_year}-${a.bank}`;
  const [card] = await db
    .insert(schema.cardAuthorizations)
    .values({ businessId, contactId, authorization: seal(a.authorization_code), signature, email, last4: a.last4 ?? null, bank: a.bank ?? null, brand: (a.brand ?? a.card_type ?? null)?.trim() ?? null, expMonth: a.exp_month ?? null, expYear: a.exp_year ?? null, reusable: true })
    .onConflictDoUpdate({ target: [schema.cardAuthorizations.businessId, schema.cardAuthorizations.contactId, schema.cardAuthorizations.signature], set: { authorization: seal(a.authorization_code), email, status: "active", reusable: true } })
    .returning();
  if (card.consentAt) return card;
  const next = nextInstalment(order.schedule);
  const convId = order.conversationId ?? (await latestDm(businessId, contactId));
  if (next && convId) {
    await sendMessage(
      convId,
      {
        text: `Would you like us to charge your ${cardLabel(card)} automatically on each due date (next: ${formatMoney(Math.min(next.amount, order.total - order.paid), order.currency)} on ${shortDate(next.due)})? You'll get a reminder before every charge, and you can stop it any time.`,
        buttons: [
          { id: "autodebit:yes", title: "Yes, auto-debit" },
          { id: "autodebit:no", title: "No, I'll pay" },
        ],
      },
      { author: "system", meta: { ask: "autodebit", cardId: card.id } },
    ).catch((e) => console.error("[card] ask", e));
  }
  return card;
}

export const cardLabel = (c: { brand: string | null; last4: string | null; bank: string | null }) =>
  `${c.brand ? `${c.brand} ` : ""}card ending ${c.last4 ?? "••••"}${c.bank ? ` (${c.bank})` : ""}`;

/** The card the customer agreed to be charged on, if any. */
export async function consentedCard(contactId: string) {
  const [c] = await db
    .select()
    .from(schema.cardAuthorizations)
    .where(and(eq(schema.cardAuthorizations.contactId, contactId), eq(schema.cardAuthorizations.status, "active"), eq(schema.cardAuthorizations.reusable, true), isNotNull(schema.cardAuthorizations.consentAt)))
    .orderBy(desc(schema.cardAuthorizations.consentAt))
    .limit(1);
  return c ?? null;
}

/** The customer said yes (or no) to auto-debit. Yes applies to their most recent reusable card. */
export async function setAutoDebit(businessId: string, contactId: string, agree: boolean) {
  if (!agree) {
    await db.update(schema.cardAuthorizations).set({ consentAt: null }).where(and(eq(schema.cardAuthorizations.businessId, businessId), eq(schema.cardAuthorizations.contactId, contactId)));
    await audit({ businessId, actor: "customer", action: "autodebit.off", target: contactId });
    return { on: false as const };
  }
  const settings = await collectionSettings(businessId);
  if (!settings.autoDebit) throw new SaleError("This business does not offer automatic card payments.");
  const [card] = await db
    .select()
    .from(schema.cardAuthorizations)
    .where(and(eq(schema.cardAuthorizations.businessId, businessId), eq(schema.cardAuthorizations.contactId, contactId), eq(schema.cardAuthorizations.status, "active"), eq(schema.cardAuthorizations.reusable, true)))
    .orderBy(desc(schema.cardAuthorizations.createdAt))
    .limit(1);
  if (!card) throw new SaleError("Auto-debit needs one card payment first: pay the next instalment with the card link and we'll offer it.");
  await db.update(schema.cardAuthorizations).set({ consentAt: new Date() }).where(eq(schema.cardAuthorizations.id, card.id));
  await audit({ businessId, actor: "customer", action: "autodebit.on", target: contactId, detail: { cardId: card.id, last4: card.last4 } });
  return { on: true as const, card };
}

// ---------------------------------------------------------------- the daily collection run

async function claimEvent(o: { id: string; businessId: string }, idx: number, due: string, kind: string, detail: Record<string, unknown> = {}) {
  const rows = await db.insert(schema.instalmentEvents).values({ businessId: o.businessId, orderId: o.id, idx, due, kind, detail }).onConflictDoNothing().returning({ id: schema.instalmentEvents.id });
  return rows[0]?.id ?? null;
}

const openOrders = (businessId: string) =>
  db
    .select()
    .from(schema.orders)
    .where(and(eq(schema.orders.businessId, businessId), inArray(schema.orders.status, ["pending", "part_paid"]), sql`jsonb_array_length(${schema.orders.schedule}) > 0`))
    .orderBy(asc(schema.orders.createdAt));

/**
 * Once a day per business (from the sweep): late fees, credit, auto-debit on the due date, and reminders
 * 3 and 1 days before and 1, 3 and 7 days after each due date.
 */
export async function runCollections(businessId: string, now = new Date()) {
  const [biz] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, businessId));
  if (!biz) return null;
  const settings = await collectionSettings(businessId);
  const today = localDay(now, biz.timezone);
  const stats = { reminders: 0, lateFees: 0, autoDebits: 0, credit: 0 };
  for (let o of await openOrders(businessId)) {
    let next = nextInstalment(o.schedule);
    if (!next) continue;
    let until = daysBetween(today, next.due);

    // Late fee, once per instalment, only when the business switched it on.
    const inst = o.schedule[next.idx];
    if (settings.lateFeeEnabled && until < 0 && -until >= settings.lateFeeAfterDays && !inst.lateFee && !inst.lateFeeWaived) {
      const fee = lateFeeFor(inst.amount, settings.lateFeeBps, settings.lateFeeFlat);
      if (fee > 0 && (await claimEvent(o, next.idx, next.due, "late_fee", { fee }))) {
        o = await changeSchedule(o.id, (s) => s.map((x, i) => (i === next!.idx ? { ...x, lateFee: fee } : x)), fee);
        stats.lateFees++;
        next = nextInstalment(o.schedule)!;
      }
    }

    // Credit from an earlier over-payment goes to the instalment when it is close or late.
    if (until <= 3 && (await creditBalance(o.contactId)) > 0) {
      const used = await applyCredit(o.id, amountDueNow(o));
      if (used > 0) {
        stats.credit += used;
        const [fresh] = await db.select().from(schema.orders).where(eq(schema.orders.id, o.id));
        o = fresh;
        const n = nextInstalment(o.schedule);
        if (!n || o.status === "paid") continue;
        next = n;
        until = daysBetween(today, next.due);
      }
    }

    const card = settings.autoDebit ? await consentedCard(o.contactId) : null;
    if (card && until <= 0) {
      const id = await enqueue("autodebit.charge", { orderId: o.id, idx: next.idx, due: next.due, attempt: 1 }, { businessId, dedupeKey: `ad:${o.id}:${next.idx}:${next.due}:1` });
      if (id) stats.autoDebits++;
    }

    if (settings.reminders && REMINDER_DAYS.includes(until)) {
      const kind = `remind:${until > 0 ? "-" : "+"}${Math.abs(until)}`;
      if (await claimEvent(o, next.idx, next.due, kind)) {
        const text = await reminderText(biz, o, next, until, card, today);
        await db.insert(schema.followUps).values({
          businessId,
          contactId: o.contactId,
          conversationId: o.conversationId ?? (await latestDm(businessId, o.contactId)),
          kind: "payment_reminder",
          dueAt: now,
          brief: `Instalment reminder for order ${o.reference}`,
          fixedText: text,
          cancelOn: ["paid"],
          relatedId: o.id,
          createdBy: "system",
        });
        stats.reminders++;
      }
    }
  }
  await saveCollectionSettings(businessId, { lastRunDay: today });
  return stats;
}

/** The reminder: where they stand and exactly how to pay the next instalment. */
async function reminderText(
  biz: typeof schema.businesses.$inferSelect,
  o: typeof schema.orders.$inferSelect,
  next: NonNullable<ReturnType<typeof nextInstalment>>,
  until: number,
  card: typeof schema.cardAuthorizations.$inferSelect | null,
  today: string,
) {
  const m = (n: number) => formatMoney(n, o.currency);
  const [contact] = await db.select({ name: schema.contacts.name }).from(schema.contacts).where(eq(schema.contacts.id, o.contactId));
  const first = contact?.name?.split(" ")[0];
  const amount = Math.min(next.amount, o.total - o.paid);
  const when = until === 1 ? "tomorrow" : until > 0 ? `in ${until} days` : `${-until} day${until === -1 ? "" : "s"} ago`;
  const lines = [`Hi${first ? ` ${first}` : ""}, this is ${biz.name}. ${until > 0 ? `Your next instalment of ${m(amount)} is due ${when} (${shortDate(next.due)}).` : `Your instalment of ${m(amount)} was due ${when} (${shortDate(next.due)}).`}`, statementLine(o, today)];
  if (next.lateFee) lines.push(`This includes a late fee of ${m(next.lateFee)}.`);
  if (card && until > 0) {
    lines.push(`We'll charge your ${cardLabel(card)} on ${shortDate(next.due)}. Nothing else to do.`);
    return lines.join("\n");
  }
  const { activeVirtualAccount } = await import("./virtual-accounts");
  const va = await activeVirtualAccount(biz.id, o.contactId);
  if (va) {
    lines.push(`Transfer ${m(amount)} to your own account number ${va.accountNumber} (${va.bankName}, ${va.accountName}). It's matched to your order automatically.`);
  } else {
    try {
      const link = await paymentLink({ businessId: biz.id, orderReference: o.reference, amount, by: "system", reminders: false });
      lines.push(`Pay ${m(link.amount)} securely here: ${link.payment.linkUrl}`);
    } catch (e) {
      if (!(e instanceof SaleError)) console.error("[collections] link", e);
    }
  }
  if (until < 0) lines.push("If you need more time, just reply here.");
  return lines.join("\n");
}

/** Change an order's schedule in a transaction (total adjusted by `totalDelta`), re-deriving instalment progress. */
async function changeSchedule(orderId: string, fn: (s: Instalment[]) => Instalment[], totalDelta = 0) {
  return db.transaction(async (tx) => {
    const [o] = await tx.select().from(schema.orders).where(eq(schema.orders.id, orderId)).for("update");
    const total = o.total + totalDelta;
    const [u] = await tx
      .update(schema.orders)
      .set({ schedule: allocate(fn(o.schedule), o.paid), total, status: o.paid >= total ? "paid" : o.paid > 0 ? "part_paid" : o.status, updatedAt: new Date() })
      .where(eq(schema.orders.id, orderId))
      .returning();
    return u;
  });
}

// ---------------------------------------------------------------- auto-debit

/**
 * Charge the customer's agreed card for one instalment (Paystack charge_authorization). The attempt is
 * claimed first (instalment_events), so a job retried after a crash never charges twice. A success is only
 * counted after Paystack's verify call. Failures retry tomorrow, then in three days, then go to the owner.
 */
export async function chargeInstalment(input: { orderId: string; idx: number; due: string; attempt: number }) {
  const [o] = await db.select().from(schema.orders).where(eq(schema.orders.id, input.orderId));
  if (!o || !["pending", "part_paid"].includes(o.status)) return { skipped: "order not open" };
  const next = nextInstalment(o.schedule);
  if (!next || next.idx !== input.idx || next.due !== input.due) return { skipped: "instalment already paid or moved" };
  const settings = await collectionSettings(o.businessId);
  const card = settings.autoDebit ? await consentedCard(o.contactId) : null;
  if (!card) return { skipped: "no card the customer agreed to" };
  const inflight = await db
    .select({ id: schema.payments.id })
    .from(schema.payments)
    .where(and(eq(schema.payments.orderId, o.id), eq(schema.payments.status, "charging"), sql`${schema.payments.createdAt} > now() - interval '2 days'`));
  if (inflight.length) return { skipped: "a charge is still being processed" };
  if (!(await claimEvent(o, input.idx, input.due, `autodebit:${input.attempt}`, { cardId: card.id }))) return { skipped: "attempt already made" };

  const amount = Math.min(next.amount, o.total - o.paid);
  const ref = reference("PAY", 8);
  await db.insert(schema.payments).values({ businessId: o.businessId, orderId: o.id, contactId: o.contactId, provider: "paystack", reference: ref, amount, currency: o.currency, status: "charging", providerData: { autoDebit: true, attempt: input.attempt, cardId: card.id } });

  if (isDryRun()) {
    await markPaid(ref, { confirmedBy: "test-autodebit", providerData: { test: true } });
    return { charged: true, reference: ref, test: true };
  }
  const [biz] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, o.businessId));
  const sk = businessKeys(biz).paystackSecret;
  const authCode = open(card.authorization);
  const r = sk && authCode
    ? await providerCall<{ status?: string; gateway_response?: string }>("paystack", sk, "/transaction/charge_authorization", { body: { authorization_code: authCode, email: card.email, amount, reference: ref, currency: o.currency, metadata: { order: o.reference, instalment: input.idx + 1, autoDebit: true } } })
    : { ok: false, status: 0, message: "Paystack keys or the saved card are missing", raw: {}, retryable: false, data: undefined };
  const status = r.data?.status;
  if (r.ok && status === "success") {
    const c = await confirmFromProvider("paystack", ref);
    if ("already" in c || ("order" in c && c.order)) return { charged: true, reference: ref };
    return { pending: true, reference: ref };
  }
  if (r.ok && status && status !== "failed") return { pending: true, reference: ref, status }; // send_otp, pending...: the webhook settles it
  if (!r.ok && r.retryable) {
    // The charge may still have gone through: ask Paystack before treating it as failed.
    const c = await confirmFromProvider("paystack", ref).catch(() => ({ ignored: "verify failed" }));
    if ("already" in c || ("order" in c && c.order)) return { charged: true, reference: ref };
  }
  const why = r.data?.gateway_response || r.message || "declined";
  await db.update(schema.payments).set({ status: "failed", providerData: { autoDebit: true, attempt: input.attempt, cardId: card.id, error: why } }).where(eq(schema.payments.reference, ref));
  await db.update(schema.instalmentEvents).set({ detail: { cardId: card.id, failed: why, reference: ref } }).where(and(eq(schema.instalmentEvents.orderId, o.id), eq(schema.instalmentEvents.idx, input.idx), eq(schema.instalmentEvents.due, input.due), eq(schema.instalmentEvents.kind, `autodebit:${input.attempt}`)));

  const m = (n: number) => formatMoney(n, o.currency);
  const convId = o.conversationId ?? (await latestDm(o.businessId, o.contactId));
  const last = input.attempt >= AUTODEBIT_MAX_ATTEMPTS;
  let retryAt: Date | null = null;
  if (!last) {
    retryAt = new Date(Date.now() + AUTODEBIT_BACKOFF_HOURS[input.attempt - 1] * 3600_000);
    await enqueue("autodebit.charge", { ...input, attempt: input.attempt + 1 }, { businessId: o.businessId, runAt: retryAt, dedupeKey: `ad:${o.id}:${input.idx}:${input.due}:${input.attempt + 1}` });
  }
  if (convId && (input.attempt === 1 || last)) {
    let link = "";
    try {
      link = (await paymentLink({ businessId: o.businessId, orderReference: o.reference, amount, by: "system", reminders: false })).payment.linkUrl ?? "";
    } catch {}
    await sendMessage(
      convId,
      {
        text: `We couldn't charge your ${cardLabel(card)} for ${m(amount)} (order ${o.reference}).${retryAt ? ` We'll try again on ${shortDate(localDay(retryAt, biz.timezone))}.` : ""}${link ? ` You can also pay now here: ${link}` : ""}`,
      },
      { author: "system", meta: { autoDebit: "failed", attempt: input.attempt } },
    ).catch((e) => console.error("[autodebit] notify", e));
  }
  if (last) {
    await notifyOwner(o.businessId, "Auto-debit failed", `💳 We couldn't charge ${cardLabel(card)} for ${m(amount)} on order ${o.reference} after ${input.attempt} tries (${why}). The customer has a payment link; you may want to call them.`).catch(() => {});
  }
  return { failed: why, retryAt };
}

// ---------------------------------------------------------------- rescheduling and late fees

/** A person (or the agent within the business's rules) moves an unpaid instalment's due date. */
export async function rescheduleInstalment(input: { businessId: string; orderId: string; idx: number; newDue: string; reason: string; actor: string; byCustomer?: boolean }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.newDue) || Number.isNaN(Date.parse(input.newDue))) throw new SaleError("Pick a valid date.");
  const reason = input.reason.trim();
  if (reason.length < 3) throw new SaleError("Please give a reason.");
  const [o] = await db.select().from(schema.orders).where(and(eq(schema.orders.id, input.orderId), eq(schema.orders.businessId, input.businessId)));
  if (!o) throw new SaleError("Order not found");
  const [biz] = await db.select({ timezone: schema.businesses.timezone }).from(schema.businesses).where(eq(schema.businesses.id, input.businessId));
  const today = localDay(new Date(), biz.timezone);
  const s = o.schedule[input.idx];
  if (!s) throw new SaleError("Instalment not found");
  if (s.paidAt) throw new SaleError("That instalment is already paid.");
  if (input.newDue < today) throw new SaleError("The new date can't be in the past.");
  if (daysBetween(today, input.newDue) > 366) throw new SaleError("Pick a date within a year.");
  if (input.byCustomer) {
    const settings = await collectionSettings(input.businessId);
    const shift = daysBetween(s.originalDue ?? s.due, input.newDue);
    const done = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.auditLogs)
      .where(and(eq(schema.auditLogs.businessId, input.businessId), eq(schema.auditLogs.target, o.id), eq(schema.auditLogs.action, "instalment.reschedule"), eq(schema.auditLogs.actor, "ai")));
    if (settings.customerRescheduleDays <= 0) throw new SaleError("Moving a due date needs a person at this business.");
    if (shift > settings.customerRescheduleDays) throw new SaleError(`The agent can move a due date by up to ${settings.customerRescheduleDays} days; a person can decide on more.`);
    if ((done[0]?.n ?? 0) >= settings.customerReschedulesPerOrder) throw new SaleError("This order has already been rescheduled once through the chat; a person can decide on more.");
  }
  const from = s.due;
  const updated = await changeSchedule(o.id, (sch) => sch.map((x, i) => (i === input.idx ? { ...x, due: input.newDue, originalDue: x.originalDue ?? x.due } : x)));
  await audit({ businessId: input.businessId, actor: input.actor, action: "instalment.reschedule", target: o.id, detail: { reference: o.reference, instalment: input.idx + 1, from, to: input.newDue, reason } });
  // Pending reminders for the old date no longer apply; the daily run plans new ones for the new date.
  await db.execute(sql`update follow_ups set status = 'cancelled', result = 'rescheduled' where related_id = ${o.id} and kind = 'payment_reminder' and status = 'pending' and created_by = 'system' and fixed_text is not null`);
  return updated;
}

export async function waiveLateFee(input: { businessId: string; orderId: string; idx: number; reason: string; actor: string }) {
  const reason = input.reason.trim();
  if (reason.length < 3) throw new SaleError("Please give a reason.");
  const [o] = await db.select().from(schema.orders).where(and(eq(schema.orders.id, input.orderId), eq(schema.orders.businessId, input.businessId)));
  if (!o) throw new SaleError("Order not found");
  const s = o.schedule[input.idx];
  if (!s?.lateFee || s.lateFeeWaived) throw new SaleError("There is no late fee to waive on that instalment.");
  if (s.paidAt) throw new SaleError("That instalment is already paid.");
  const updated = await changeSchedule(o.id, (sch) => sch.map((x, i) => (i === input.idx ? { ...x, lateFeeWaived: true } : x)), -s.lateFee);
  await audit({ businessId: input.businessId, actor: input.actor, action: "instalment.waive_fee", target: o.id, detail: { reference: o.reference, instalment: input.idx + 1, fee: s.lateFee, reason } });
  return updated;
}

// ---------------------------------------------------------------- what a customer owes

/** "How much do I still owe?": every open order with its statement line, and any credit. */
export async function customerBalance(businessId: string, contactId: string, tz = "Africa/Lagos") {
  const orders = await db
    .select()
    .from(schema.orders)
    .where(and(eq(schema.orders.businessId, businessId), eq(schema.orders.contactId, contactId), inArray(schema.orders.status, ["pending", "part_paid"])))
    .orderBy(asc(schema.orders.createdAt));
  const today = localDay(new Date(), tz);
  const credit = await creditBalance(contactId);
  return {
    orders: orders.map((o) => ({ reference: o.reference, total: o.total, paid: o.paid, balance: o.total - o.paid, dueNow: amountDueNow(o), next: nextInstalment(o.schedule), statement: statementLine(o, today), currency: o.currency })),
    owed: orders.reduce((s, o) => s + o.total - o.paid, 0),
    credit,
  };
}

/** The owner's instalment book: due this week, overdue, and collected in the last 30 days. */
export async function instalmentBook(businessId: string, tz: string) {
  const today = localDay(new Date(), tz);
  const weekEnd = addDays(today, 7);
  const rows = await db
    .select({ o: schema.orders, name: schema.contacts.name, phone: schema.contacts.phone })
    .from(schema.orders)
    .innerJoin(schema.contacts, eq(schema.contacts.id, schema.orders.contactId))
    .where(and(eq(schema.orders.businessId, businessId), sql`jsonb_array_length(${schema.orders.schedule}) > 0`, inArray(schema.orders.status, ["pending", "part_paid", "paid"])))
    .orderBy(asc(schema.orders.createdAt))
    .limit(500);
  type Line = { order: (typeof rows)[number]["o"]; name: string | null; phone: string | null; idx: number; due: string; owed: number; paid: number; lateFee: number; waived: boolean; daysLate: number };
  const dueThisWeek: Line[] = [];
  const overdue: Line[] = [];
  for (const r of rows) {
    if (r.o.status === "paid") continue;
    r.o.schedule.forEach((s, idx) => {
      if (s.paidAt) return;
      const line: Line = { order: r.o, name: r.name, phone: r.phone, idx, due: s.due, owed: s.amount + (s.lateFeeWaived ? 0 : (s.lateFee ?? 0)) - (s.paid ?? 0), paid: s.paid ?? 0, lateFee: s.lateFee ?? 0, waived: !!s.lateFeeWaived, daysLate: daysBetween(s.due, today) };
      if (s.due < today) overdue.push(line);
      else if (s.due <= weekEnd) dueThisWeek.push(line);
    });
  }
  const ids = rows.map((r) => r.o.id);
  const collected = ids.length
    ? await db
        .select({ p: schema.payments, orderRef: schema.orders.reference, name: schema.contacts.name })
        .from(schema.payments)
        .innerJoin(schema.orders, eq(schema.orders.id, schema.payments.orderId))
        .leftJoin(schema.contacts, eq(schema.contacts.id, schema.payments.contactId))
        .where(and(inArray(schema.payments.orderId, ids), eq(schema.payments.status, "paid"), sql`${schema.payments.paidAt} > now() - interval '30 days'`))
        .orderBy(desc(schema.payments.paidAt))
        .limit(100)
    : [];
  return { today, dueThisWeek: dueThisWeek.sort((a, b) => a.due.localeCompare(b.due)), overdue: overdue.sort((a, b) => a.due.localeCompare(b.due)), collected, plans: rows };
}

/** Businesses whose daily collection run is due: they have open instalment plans and it is 8am or later locally. */
export async function dueCollectionRuns(now = new Date()) {
  const rows = await db.execute<{ id: string; timezone: string; last_run_day: string | null }>(sql`
    select distinct b.id, b.timezone, cs.last_run_day
    from orders o join businesses b on b.id = o.business_id
    left join collection_settings cs on cs.business_id = b.id
    where o.status in ('pending','part_paid') and jsonb_array_length(o.schedule) > 0
    limit 1000`);
  const { localHour } = await import("@/lib/time");
  return rows.rows
    .map((r) => ({ businessId: r.id, day: localDay(now, r.timezone), hour: localHour(now, r.timezone), last: r.last_run_day }))
    .filter((r) => r.hour >= 8 && r.last !== r.day);
}
