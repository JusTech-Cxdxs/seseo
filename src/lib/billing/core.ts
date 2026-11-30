import { and, asc, eq, inArray, isNull, lte, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { sendMail } from "@/lib/mail";
import { formatMoney } from "@/lib/money";
import { limitsFor, listPrice, planInfo, type PlanKey } from "@/lib/pricing";
import { reference } from "@/lib/refs";
import { open, seal } from "@/lib/secret-box";
import { billingConfig, DAY } from "./config";
import { recordCommission } from "./partners";
import { chargeAuthorization, initializeCheckout, PlatformPaymentError, verifyTransaction, type PaystackTransaction } from "./paystack";

/**
 * Seseo billing its own customers. One `account_billing` row per account holds the plan and where the
 * account stands; invoices are rows in `platform_invoices`. The status is worked out from dates and
 * unpaid invoices (evaluate()), so it is right even if the sweep runs late:
 *
 *   trialing ──(trial ends unpaid)──▶ past_due ──(7 days)──▶ read_only
 *   pilot (Enterprise, 30 days) ──(deposit unpaid at pilot end)──▶ past_due ──▶ read_only
 *   active ──(period ends unpaid, or an instalment is overdue)──▶ past_due ──▶ read_only
 *   any ──(paid)──▶ active        comped: never changes (demo and hand-managed accounts)
 *
 * read_only (and cancelled): the agent pauses and nobody can send, but the inbox stays readable.
 */

export type Billing = typeof schema.accountBilling.$inferSelect;
export type Invoice = typeof schema.platformInvoices.$inferSelect;
type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Q = typeof db | Tx;

export class BillingError extends Error {}

const SUB_PLANS = ["starter", "growth"];
export const month = (d = new Date()) => d.toISOString().slice(0, 7);

export function addMonths(d: Date, n: number) {
  const day = d.getUTCDate();
  const r = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()));
  const last = new Date(Date.UTC(r.getUTCFullYear(), r.getUTCMonth() + 1, 0)).getUTCDate();
  r.setUTCDate(Math.min(day, last));
  return r;
}

// ---------------------------------------------------------------- the billing row

export async function ensureBilling(accountId: string, q: Q = db): Promise<Billing> {
  const [b] = await q.select().from(schema.accountBilling).where(eq(schema.accountBilling.accountId, accountId));
  if (b) return b;
  const [a] = await q.select().from(schema.accounts).where(eq(schema.accounts.id, accountId));
  if (!a) throw new BillingError("Account not found");
  // Accounts that already had a paid plan before billing existed (the demo, hand-set accounts) are comped.
  const paidBefore = a.plan !== "trial";
  await q
    .insert(schema.accountBilling)
    .values({
      accountId,
      plan: paidBefore ? a.plan : "trial",
      status: paidBefore ? "comped" : "trialing",
      trialEndsAt: a.trialEndsAt ?? new Date(a.createdAt.getTime() + billingConfig.trialDays * DAY),
    })
    .onConflictDoNothing();
  const [row] = await q.select().from(schema.accountBilling).where(eq(schema.accountBilling.accountId, accountId));
  return row;
}

/** Pure: the status an account should be in now. `overdueSince` is the earliest unpaid licence due date already past. */
export function evaluate(b: Pick<Billing, "status" | "plan" | "trialEndsAt" | "pilotEndsAt" | "currentPeriodEnd" | "cancelAtPeriodEnd">, now: Date, overdueSince: Date | null, graceDays = billingConfig.graceDays) {
  if (b.status === "comped") return { status: "comped", graceEndsAt: null as Date | null };
  const since: Date[] = [];
  if (b.plan === "trial" && b.trialEndsAt && b.trialEndsAt <= now) since.push(b.trialEndsAt);
  const sub = SUB_PLANS.includes(b.plan);
  if (sub && (!b.currentPeriodEnd || b.currentPeriodEnd <= now)) since.push(b.currentPeriodEnd ?? now);
  if (b.plan === "enterprise" && overdueSince) since.push(overdueSince);
  if (!since.length) {
    const status = b.plan === "trial" ? "trialing" : b.plan === "enterprise" && b.pilotEndsAt && b.pilotEndsAt > now ? "pilot" : "active";
    return { status, graceEndsAt: null };
  }
  if (sub && b.cancelAtPeriodEnd) return { status: "cancelled", graceEndsAt: null };
  const first = new Date(Math.min(...since.map((d) => d.getTime())));
  const graceEndsAt = new Date(first.getTime() + graceDays * DAY);
  return { status: now < graceEndsAt ? "past_due" : "read_only", graceEndsAt };
}

async function overdueSince(accountId: string, now: Date, q: Q = db) {
  const [r] = await q
    .select({ d: sql<Date | null>`min(${schema.platformInvoices.dueAt})` })
    .from(schema.platformInvoices)
    .where(and(eq(schema.platformInvoices.accountId, accountId), eq(schema.platformInvoices.kind, "licence"), eq(schema.platformInvoices.status, "open"), lte(schema.platformInvoices.dueAt, now)));
  return r?.d ? new Date(r.d) : null;
}

/** Re-works out the status and stores it when it changed; tells the owner when it got worse. */
export async function refresh(accountId: string, now = new Date(), q: Q = db): Promise<Billing> {
  const b = await ensureBilling(accountId, q);
  const next = evaluate(b, now, b.plan === "enterprise" ? await overdueSince(accountId, now, q) : null);
  const sameGrace = (next.graceEndsAt?.getTime() ?? null) === (b.graceEndsAt?.getTime() ?? null);
  if (next.status === b.status && sameGrace) return b;
  const [row] = await q.update(schema.accountBilling).set({ status: next.status, graceEndsAt: next.graceEndsAt, updatedAt: now }).where(eq(schema.accountBilling.accountId, accountId)).returning();
  if (q === db && (next.status === "past_due" || next.status === "read_only") && next.status !== b.status) await statusNotice(row);
  return row;
}

// ---------------------------------------------------------------- what the account may do

export type Access = Awaited<ReturnType<typeof access>>;

export async function accountReplies(accountId: string, m = month()) {
  const [r] = await db
    .select({ n: sql<number>`coalesce(sum(${schema.usage.aiReplies}), 0)::int` })
    .from(schema.usage)
    .innerJoin(schema.businesses, eq(schema.businesses.id, schema.usage.businessId))
    .where(and(eq(schema.businesses.accountId, accountId), eq(schema.usage.month, m)));
  return Number(r?.n ?? 0);
}

export async function access(accountId: string, now = new Date()) {
  const b = await refresh(accountId, now);
  const limits = limitsFor(b.plan);
  const replies = await accountReplies(accountId, month(now));
  const readOnly = b.status === "read_only" || b.status === "cancelled";
  const days = (d: Date | null) => (d ? Math.max(0, Math.ceil((d.getTime() - now.getTime()) / DAY)) : null);
  return {
    billing: b,
    plan: b.plan as PlanKey,
    status: b.status,
    limits,
    readOnly,
    replies,
    replyPercent: Math.round((replies / limits.replies) * 100),
    overCap: replies >= limits.replies,
    trialDaysLeft: b.status === "trialing" ? days(b.trialEndsAt) : null,
    pilotDaysLeft: b.status === "pilot" ? days(b.pilotEndsAt) : null,
    graceDaysLeft: b.status === "past_due" ? days(b.graceEndsAt) : null,
  };
}

/** The banner shown across the dashboard, or null. */
export function banner(a: Access): { tone: "info" | "warn" | "bad"; text: string } | null {
  if (a.readOnly)
    return {
      tone: "bad",
      text:
        a.status === "cancelled"
          ? "Your subscription has ended. The agent is paused and replies can't be sent, but your inbox is still here. Choose a plan to switch everything back on."
          : "Your account is read-only: a payment is overdue. The agent is paused and replies can't be sent, but your inbox is still here. Pay the overdue invoice to switch everything back on.",
    };
  if (a.status === "past_due") return { tone: "warn", text: `A payment is overdue. Everything keeps working for ${a.graceDaysLeft} more day${a.graceDaysLeft === 1 ? "" : "s"}; after that the agent pauses and the account becomes read-only.` };
  if (a.overCap) return { tone: "warn", text: `You've used all ${a.limits.replies.toLocaleString("en-NG")} agent replies on your plan this month. The agent still writes replies, but each one now waits for a person to approve it. Upgrade to lift the limit.` };
  if (a.replyPercent >= 80) return { tone: "info", text: `You've used ${a.replyPercent}% of this month's agent replies (${a.replies.toLocaleString("en-NG")} of ${a.limits.replies.toLocaleString("en-NG")}).` };
  if (a.status === "trialing" && a.trialDaysLeft !== null && a.trialDaysLeft <= 7) return { tone: "info", text: `Your free trial ends in ${a.trialDaysLeft} day${a.trialDaysLeft === 1 ? "" : "s"}. Choose a plan to keep your agent working.` };
  if (a.status === "pilot") return { tone: "info", text: `Guided pilot: ${a.pilotDaysLeft} day${a.pilotDaysLeft === 1 ? "" : "s"} left. We're training the agent with your team.` };
  return null;
}

/**
 * Called by the agent before it replies: paused when the account is read-only; above the monthly reply
 * limit every reply becomes a draft for a person to approve (the safest soft cap: nothing is lost, nothing
 * goes out unchecked, and the owner's own reply-mode setting is left as it was).
 */
export async function agentGate(businessId: string) {
  const [biz] = await db.select({ accountId: schema.businesses.accountId }).from(schema.businesses).where(eq(schema.businesses.id, businessId));
  if (!biz) return { paused: false, forceApproval: false, reason: "" };
  const a = await access(biz.accountId);
  if (a.readOnly) return { paused: true, forceApproval: false, reason: "account is read-only (billing)" };
  if (a.overCap) return { paused: false, forceApproval: true, reason: "monthly agent reply limit reached" };
  return { paused: false, forceApproval: false, reason: "" };
}

/** For people sending from the inbox: refused while the account is read-only. */
export async function assertCanSend(businessId: string) {
  const [biz] = await db.select({ accountId: schema.businesses.accountId }).from(schema.businesses).where(eq(schema.businesses.id, businessId));
  if (!biz) return;
  const a = await access(biz.accountId);
  if (a.readOnly) throw new BillingError("This account is read-only until the overdue invoice is paid. You can still read every chat.");
}

export async function assertCanAddBusiness(accountId: string) {
  const a = await access(accountId);
  if (a.readOnly) throw new BillingError("This account is read-only until the overdue invoice is paid.");
  const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.businesses).where(eq(schema.businesses.accountId, accountId));
  if (Number(r?.n ?? 0) >= a.limits.businesses) throw new BillingError(`Your ${planInfo(a.plan)?.name ?? "trial"} plan allows ${a.limits.businesses} business${a.limits.businesses === 1 ? "" : "es"}. Upgrade under Billing to add more.`);
}

export async function assertChannelAllowed(businessId: string, kind: string) {
  const [biz] = await db.select({ accountId: schema.businesses.accountId }).from(schema.businesses).where(eq(schema.businesses.id, businessId));
  if (!biz) return;
  const a = await access(biz.accountId);
  if (!a.limits.channels.includes(kind)) throw new BillingError(`Your ${planInfo(a.plan)?.name ?? "current"} plan doesn't include this channel. Upgrade to Growth under Billing to connect it.`);
}

// ---------------------------------------------------------------- prices and invoices

/** List price, the referring partner's markup (theirs to keep), VAT. */
export async function quote(accountId: string, plan: string, listAmount = listPrice(plan), q: Q = db) {
  const [a] = await q.select({ partnerId: schema.accounts.partnerId }).from(schema.accounts).where(eq(schema.accounts.id, accountId));
  let markupPercent = 0;
  if (a?.partnerId) {
    const [p] = await q.select({ markup: schema.partners.markupPercent, status: schema.partners.status }).from(schema.partners).where(eq(schema.partners.id, a.partnerId));
    if (p?.status === "active") markupPercent = p.markup;
  }
  return priced(listAmount, Math.round((listAmount * markupPercent) / 100));
}

export function priced(listAmount: number, markup: number, vatBps = billingConfig.vatBps) {
  const subtotal = listAmount + markup;
  const vat = Math.round((subtotal * vatBps) / 10_000);
  return { listAmount, markup, subtotal, vatBps, vat, total: subtotal + vat };
}

export async function billingEmail(accountId: string, q: Q = db) {
  const b = await ensureBilling(accountId, q);
  if (b.billingEmail) return b.billingEmail;
  const [o] = await q
    .select({ email: schema.users.email })
    .from(schema.memberships)
    .innerJoin(schema.users, eq(schema.users.id, schema.memberships.userId))
    .where(and(eq(schema.memberships.accountId, accountId), eq(schema.memberships.role, "owner")))
    .orderBy(asc(schema.memberships.createdAt))
    .limit(1);
  return o?.email ?? "";
}

async function createInvoice(
  q: Q,
  input: { accountId: string; kind: "subscription" | "licence"; plan: string; description: string; price: ReturnType<typeof priced>; dueAt: Date; periodStart?: Date | null; periodEnd?: Date | null; licenceId?: string; instalmentNo?: number },
) {
  const [seq] = (await q.execute<{ n: string }>(sql`select nextval('platform_invoice_seq')::text as n`)).rows;
  const [acct] = await q.select({ name: schema.accounts.name }).from(schema.accounts).where(eq(schema.accounts.id, input.accountId));
  const [inv] = await q
    .insert(schema.platformInvoices)
    .values({
      accountId: input.accountId,
      number: `SES-${new Date().getUTCFullYear()}-${seq.n.padStart(6, "0")}`,
      reference: reference("SESINV", 8),
      kind: input.kind,
      plan: input.plan,
      description: input.description,
      licenceId: input.licenceId ?? null,
      instalmentNo: input.instalmentNo ?? null,
      periodStart: input.periodStart ?? null,
      periodEnd: input.periodEnd ?? null,
      ...input.price,
      dueAt: input.dueAt,
      billTo: { name: acct?.name, email: await billingEmail(input.accountId, q) },
    })
    .returning();
  return inv;
}

export async function openInvoices(accountId: string) {
  return db.select().from(schema.platformInvoices).where(and(eq(schema.platformInvoices.accountId, accountId), eq(schema.platformInvoices.status, "open"))).orderBy(asc(schema.platformInvoices.dueAt));
}

// ---------------------------------------------------------------- choosing a plan

/**
 * Starter or Growth. Upgrades (and the first plan after the trial) are invoiced now and start when paid;
 * moving down takes effect at the next renewal so nobody loses days they paid for.
 */
export async function choosePlan(accountId: string, plan: "starter" | "growth", now = new Date()) {
  const b = await refresh(accountId, now);
  if (b.plan === "enterprise" && b.status !== "read_only") throw new BillingError("Enterprise accounts are on a licence. Talk to us to change it.");
  const [n] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.businesses).where(eq(schema.businesses.accountId, accountId));
  const fits = limitsFor(plan).businesses;
  if (Number(n?.n ?? 0) > fits) throw new BillingError(`${planInfo(plan)!.name} is for ${fits} business${fits === 1 ? "" : "es"}; this account has ${n.n}. Choose Growth, or remove businesses first.`);
  const paidUp = SUB_PLANS.includes(b.plan) && b.currentPeriodEnd && b.currentPeriodEnd > now;
  if (paidUp && b.plan === plan) {
    await db.update(schema.accountBilling).set({ pendingPlan: null, cancelAtPeriodEnd: false, updatedAt: now }).where(eq(schema.accountBilling.accountId, accountId));
    return { changed: "kept" as const };
  }
  if (paidUp && b.plan === "growth" && plan === "starter") {
    await db.update(schema.accountBilling).set({ pendingPlan: "starter", updatedAt: now }).where(eq(schema.accountBilling.accountId, accountId));
    return { changed: "at_renewal" as const };
  }
  // Void earlier unpaid plan invoices so only one is ever open.
  await db
    .update(schema.platformInvoices)
    .set({ status: "void" })
    .where(and(eq(schema.platformInvoices.accountId, accountId), eq(schema.platformInvoices.kind, "subscription"), eq(schema.platformInvoices.status, "open"), isNull(schema.platformInvoices.periodStart)));
  const price = await quote(accountId, plan);
  const invoice = await createInvoice(db, { accountId, kind: "subscription", plan, description: `Seseo ${planInfo(plan)!.name}: one month`, price, dueAt: now });
  return { changed: "invoice" as const, invoice };
}

/**
 * Enterprise licence (₦2.5m list): outright, or a deposit then monthly instalments. The 30-day guided
 * pilot starts at once; the first payment is due when the pilot ends, the rest a month apart.
 */
export async function chooseLicence(accountId: string, input: { mode: "outright" | "instalments"; depositPercent?: number; months?: number }, now = new Date()) {
  const b = await refresh(accountId, now);
  const [existing] = await db.select().from(schema.licences).where(and(eq(schema.licences.accountId, accountId), inArray(schema.licences.status, ["active", "paid"])));
  if (existing) throw new BillingError("This account already has an Enterprise licence.");
  const months = input.mode === "outright" ? 0 : Math.round(input.months ?? 3);
  const depositPercent = input.mode === "outright" ? 100 : Math.round(input.depositPercent ?? 40);
  if (input.mode === "instalments" && (months < 1 || months > 12)) throw new BillingError("Choose between 1 and 12 monthly instalments.");
  if (input.mode === "instalments" && (depositPercent < 20 || depositPercent > 90)) throw new BillingError("The deposit must be between 20% and 90%.");
  const base = await quote(accountId, "enterprise");
  const amount = base.subtotal; // list + partner markup, before VAT
  const pilotEndsAt = b.status === "pilot" && b.pilotEndsAt ? b.pilotEndsAt : new Date(now.getTime() + billingConfig.pilotDays * DAY);
  const schedule = licenceSchedule(amount, depositPercent, months, pilotEndsAt);
  return db.transaction(async (tx) => {
    const [lic] = await tx.insert(schema.licences).values({ accountId, mode: input.mode, amount, depositPercent, months, schedule }).returning();
    const invoices: Invoice[] = [];
    for (const s of schedule) {
      // Split the list price and the markup in the same proportion, so commission follows each instalment.
      const share = (v: number) => (s.no === schedule.length ? v - schedule.slice(0, -1).reduce((t, x) => t + Math.round((v * x.amount) / amount), 0) : Math.round((v * s.amount) / amount));
      const label = input.mode === "outright" ? "Enterprise licence (paid outright)" : s.no === 1 ? `Enterprise licence: deposit (${depositPercent}%)` : `Enterprise licence: instalment ${s.no - 1} of ${months}`;
      invoices.push(await createInvoice(tx, { accountId, kind: "licence", plan: "enterprise", description: label, price: priced(share(base.listAmount), share(base.markup)), dueAt: new Date(`${s.due}T09:00:00Z`), licenceId: lic.id, instalmentNo: s.no }));
    }
    await tx.update(schema.accountBilling).set({ plan: "enterprise", status: "pilot", pilotEndsAt, pendingPlan: null, cancelAtPeriodEnd: false, graceEndsAt: null, updatedAt: now }).where(eq(schema.accountBilling.accountId, accountId));
    await tx.update(schema.accounts).set({ plan: "enterprise" }).where(eq(schema.accounts.id, accountId));
    return { licence: lic, invoices };
  });
}

/** Deposit on the first due date, then equal monthly instalments; the first instalment carries any remainder. */
export function licenceSchedule(amount: number, depositPercent: number, months: number, firstDue: Date) {
  if (months <= 0) return [{ no: 1, due: firstDue.toISOString().slice(0, 10), amount }];
  const deposit = Math.round((amount * depositPercent) / 100);
  const rest = amount - deposit;
  const each = Math.floor(rest / months);
  const out = [{ no: 1, due: firstDue.toISOString().slice(0, 10), amount: deposit }];
  for (let i = 1; i <= months; i++) out.push({ no: i + 1, due: addMonths(firstDue, i).toISOString().slice(0, 10), amount: i === 1 ? rest - each * (months - 1) : each });
  return out;
}

export async function cancelAtPeriodEnd(accountId: string, cancel: boolean) {
  await db.update(schema.accountBilling).set({ cancelAtPeriodEnd: cancel, updatedAt: new Date() }).where(eq(schema.accountBilling.accountId, accountId));
}

// ---------------------------------------------------------------- paying

/** A Paystack checkout (or the test checkout in dry-run) for one open invoice of this account. */
export async function checkout(accountId: string, invoiceId: string) {
  const [inv] = await db.select().from(schema.platformInvoices).where(and(eq(schema.platformInvoices.id, invoiceId), eq(schema.platformInvoices.accountId, accountId)));
  if (!inv || inv.status !== "open") throw new BillingError("That invoice is not open.");
  const plan = inv.kind === "subscription" && inv.markup === 0 ? billingConfig.paystackPlan(inv.plan) : "";
  return initializeCheckout({ reference: inv.reference, email: (await billingEmail(accountId)) || "billing@seseo.app", amount: inv.total, plan: plan || undefined, metadata: { invoiceId: inv.id, accountId, invoiceNumber: inv.number } });
}

/** Charge the saved card for one open invoice. Returns true when paid. */
export async function chargeSaved(invoiceId: string, now = new Date()) {
  const [inv] = await db.select().from(schema.platformInvoices).where(eq(schema.platformInvoices.id, invoiceId));
  if (!inv || inv.status !== "open") return false;
  const b = await ensureBilling(inv.accountId);
  const auth = savedAuthorization(b);
  if (!auth) throw new BillingError("No saved card. Pay once by card to save it.");
  await db.update(schema.platformInvoices).set({ attempts: sql`${schema.platformInvoices.attempts} + 1`, lastAttemptAt: now }).where(eq(schema.platformInvoices.id, inv.id));
  let tx: PaystackTransaction;
  try {
    tx = await chargeAuthorization({ authorizationCode: auth.code, email: auth.email || (await billingEmail(inv.accountId)), amount: inv.total, reference: `${inv.reference}-${inv.attempts + 1}`, metadata: { invoiceId: inv.id, accountId: inv.accountId, invoiceNumber: inv.number } });
  } catch (e) {
    await db.update(schema.platformInvoices).set({ lastError: String(e instanceof Error ? e.message : e).slice(0, 300) }).where(eq(schema.platformInvoices.id, inv.id));
    return false;
  }
  if (tx.status === "success" && Number(tx.amount ?? 0) >= inv.total && (tx.currency ?? "NGN") === "NGN") {
    await applyInvoicePaid(inv.reference, { via: "saved_card", tx, now });
    return true;
  }
  await db.update(schema.platformInvoices).set({ lastError: (tx.gateway_response ?? tx.status ?? "declined").slice(0, 300) }).where(eq(schema.platformInvoices.id, inv.id));
  return false;
}

/** Back from Paystack's checkout: confirm at once with a verify call instead of waiting for the webhook. */
export async function confirmReturn(accountId: string, ref: string) {
  const [inv] = await db.select().from(schema.platformInvoices).where(and(eq(schema.platformInvoices.reference, ref), eq(schema.platformInvoices.accountId, accountId)));
  if (!inv || inv.status !== "open" || !billingConfig.paystackSecret) return inv?.status === "paid";
  try {
    const tx = await verifyTransaction(ref);
    if (tx.status !== "success" || Number(tx.amount ?? 0) < inv.total || (tx.currency ?? "NGN") !== inv.currency) return false;
    await applyInvoicePaid(ref, { via: "paystack", tx });
    return true;
  } catch (e) {
    console.error("[billing] confirm", e instanceof Error ? e.message : e);
    return false;
  }
}

export function savedAuthorization(b: Pick<Billing, "authorization">): { code: string; email?: string } | null {
  if (!b.authorization) return null;
  try {
    const v = JSON.parse(open(b.authorization) ?? "null") as { code?: string; email?: string } | null;
    return v?.code ? { code: v.code, email: v.email } : null;
  } catch {
    return null;
  }
}

/**
 * Marks an invoice paid (idempotent: a second call changes nothing), moves the plan and period on, saves
 * a reusable card, records the partner's commission, then emails a receipt.
 */
export async function applyInvoicePaid(ref: string, opts: { via: string; tx?: PaystackTransaction; now?: Date }) {
  const now = opts.now ?? new Date();
  const inv = await db.transaction(async (tx) => {
    const [inv] = await tx
      .update(schema.platformInvoices)
      .set({ status: "paid", paidAt: now, paidVia: opts.via, providerData: (opts.tx ?? {}) as Record<string, unknown>, lastError: null })
      .where(and(eq(schema.platformInvoices.reference, ref), eq(schema.platformInvoices.status, "open")))
      .returning();
    if (!inv) return null;
    const [b] = await tx.select().from(schema.accountBilling).where(eq(schema.accountBilling.accountId, inv.accountId)).for("update");
    const set: Partial<Billing> = { updatedAt: now };
    if (inv.kind === "subscription") {
      let start = inv.periodStart;
      let end = inv.periodEnd;
      if (!start || !end) {
        // A new plan starts when paid; days left on the trial or the current period are kept.
        start = now;
        const keep = [b?.status === "trialing" ? b.trialEndsAt : null, b && SUB_PLANS.includes(b.plan) ? b.currentPeriodEnd : null].filter((d): d is Date => !!d && d > now);
        end = addMonths(keep.length ? new Date(Math.max(...keep.map((d) => d.getTime()))) : now, 1);
        await tx.update(schema.platformInvoices).set({ periodStart: start, periodEnd: end }).where(eq(schema.platformInvoices.id, inv.id));
      }
      Object.assign(set, { plan: inv.plan, currentPeriodStart: start, currentPeriodEnd: end, cancelAtPeriodEnd: false, ...(b?.pendingPlan === inv.plan ? { pendingPlan: null } : {}) });
      if (b?.status === "comped") set.status = "active";
    } else {
      Object.assign(set, { plan: "enterprise" });
      const [left] = await tx
        .select({ n: sql<number>`count(*)::int` })
        .from(schema.platformInvoices)
        .where(and(eq(schema.platformInvoices.licenceId, inv.licenceId ?? ""), eq(schema.platformInvoices.status, "open")));
      if (inv.licenceId && Number(left?.n ?? 0) === 0) await tx.update(schema.licences).set({ status: "paid", paidAt: now }).where(eq(schema.licences.id, inv.licenceId));
    }
    const card = opts.tx?.authorization;
    if (card?.reusable && card.authorization_code) {
      Object.assign(set, {
        authorization: seal(JSON.stringify({ code: card.authorization_code, email: opts.tx?.customer?.email })),
        cardBrand: card.brand ?? card.card_type ?? null,
        cardLast4: card.last4 ?? null,
        cardExp: card.exp_month && card.exp_year ? `${card.exp_month}/${String(card.exp_year).slice(-2)}` : null,
      });
    }
    if (opts.tx?.customer?.customer_code) set.paystackCustomer = opts.tx.customer.customer_code;
    await tx.update(schema.accountBilling).set(set).where(eq(schema.accountBilling.accountId, inv.accountId));
    await tx.update(schema.accounts).set({ plan: inv.plan }).where(eq(schema.accounts.id, inv.accountId));
    await recordCommission(tx, inv, now);
    await refresh(inv.accountId, now, tx);
    return inv;
  });
  if (!inv) return { already: true as const };
  await mail(inv.accountId, `Receipt: ${inv.number}`, `Thank you. We received ${formatMoney(inv.total)} for ${inv.description} (invoice ${inv.number}).\n\nYour invoice: ${appLink(`/app/billing/invoices/${inv.id}`)}`);
  return { already: false as const, invoice: inv };
}

const appLink = (path: string) => `${(process.env.APP_URL ?? "http://localhost:3000").replace(/\/+$/, "")}${path}`;

async function mail(accountId: string, subject: string, text: string) {
  const to = await billingEmail(accountId);
  if (!to) return;
  try {
    await sendMail({ to, subject: `Seseo: ${subject}`, text });
  } catch (e) {
    console.error("[billing] mail", e instanceof Error ? e.message : e);
  }
}

async function statusNotice(b: Billing) {
  const key = `status:${b.status}:${b.graceEndsAt?.toISOString().slice(0, 10) ?? ""}`;
  if (b.notices[key]) return;
  await db.update(schema.accountBilling).set({ notices: sql`${schema.accountBilling.notices} || ${JSON.stringify({ [key]: new Date().toISOString() })}::jsonb` }).where(eq(schema.accountBilling.accountId, b.accountId));
  const day = b.graceEndsAt?.toISOString().slice(0, 10);
  if (b.status === "past_due")
    await mail(b.accountId, "payment overdue", `We couldn't collect your Seseo payment. Everything keeps working until ${day}; after that the agent pauses and your account becomes read-only.\n\nPay now: ${appLink("/app/billing")}`);
  else
    await mail(b.accountId, "your account is read-only", `Your Seseo account is now read-only because a payment is overdue. The agent is paused; your inbox and customers are safe.\n\nPay to switch everything back on: ${appLink("/app/billing")}`);
}

// ---------------------------------------------------------------- the sweep

/**
 * Every few minutes: billing rows for new accounts, status changes, monthly renewals, saved-card charges,
 * instalment reminders, and 80%/100% usage notices.
 */
export async function billingSweep(now = new Date()) {
  // Rows for accounts that have none yet.
  await db.execute(sql`
    insert into account_billing (account_id, plan, status, trial_ends_at)
    select a.id, a.plan, case when a.plan = 'trial' then 'trialing' else 'comped' end, coalesce(a.trial_ends_at, a.created_at + make_interval(days => ${billingConfig.trialDays}))
    from accounts a where not exists (select 1 from account_billing b where b.account_id = a.id)
    on conflict do nothing`);

  // Renewal invoices at the end of each paid month.
  const due = await db.execute<{ account_id: string }>(sql`
    select b.account_id from account_billing b
    where b.plan in ('starter','growth') and b.status not in ('comped','cancelled') and b.cancel_at_period_end = false
      and b.current_period_end <= ${now}
      and not exists (select 1 from platform_invoices i where i.account_id = b.account_id and i.kind = 'subscription' and i.period_start = b.current_period_end and i.status <> 'void')
    limit 200`);
  for (const r of due.rows) await renew(r.account_id);

  // Saved-card charges: renewals and instalments that are due, once a day, up to four tries.
  const charge = await db.execute<{ id: string }>(sql`
    select i.id from platform_invoices i join account_billing b on b.account_id = i.account_id
    where i.status = 'open' and i.due_at <= ${now} and i.attempts < 4 and b.auto_charge and b.authorization <> '' and b.paystack_subscription is null
      and (i.last_attempt_at is null or i.last_attempt_at < ${new Date(now.getTime() - DAY)})
      and (i.kind = 'licence' or i.period_start is not null)
    limit 100`);
  for (const r of charge.rows) {
    const ok = await chargeSaved(r.id, now).catch(() => false);
    if (!ok) {
      const [inv] = await db.select().from(schema.platformInvoices).where(eq(schema.platformInvoices.id, r.id));
      if (inv) await mail(inv.accountId, `card payment failed for ${inv.number}`, `We tried to charge your saved card ${formatMoney(inv.total)} for ${inv.description} and it didn't go through (${inv.lastError ?? "declined"}). We'll try again tomorrow, or pay now: ${appLink("/app/billing")}`);
    }
  }

  await remind(now);

  // Status changes driven by dates.
  const moving = await db.execute<{ account_id: string }>(sql`
    select b.account_id from account_billing b where b.status <> 'comped' and (
      (b.status = 'trialing' and b.trial_ends_at <= ${now}) or (b.status = 'pilot' and b.pilot_ends_at <= ${now})
      or (b.status in ('active','past_due') and b.plan in ('starter','growth') and b.current_period_end <= ${now})
      or (b.status = 'past_due' and b.grace_ends_at <= ${now})
      or (b.status in ('active','pilot') and exists (select 1 from platform_invoices i where i.account_id = b.account_id and i.kind = 'licence' and i.status = 'open' and i.due_at <= ${now})))
    limit 500`);
  for (const r of moving.rows) await refresh(r.account_id, now);

  await usageNotices(now);
}

async function renew(accountId: string) {
  const b = await ensureBilling(accountId);
  if (!b.currentPeriodEnd) return;
  const plan = b.pendingPlan && SUB_PLANS.includes(b.pendingPlan) ? b.pendingPlan : b.plan;
  const price = await quote(accountId, plan);
  const end = addMonths(b.currentPeriodEnd, 1);
  await createInvoice(db, { accountId, kind: "subscription", plan, description: `Seseo ${planInfo(plan)!.name}: ${b.currentPeriodEnd.toISOString().slice(0, 10)} to ${end.toISOString().slice(0, 10)}`, price, dueAt: b.currentPeriodEnd, periodStart: b.currentPeriodEnd, periodEnd: end });
}

const STAGES: Array<{ key: string; days: number }> = [
  { key: "7d", days: 7 },
  { key: "1d", days: 1 },
  { key: "due", days: 0 },
  { key: "overdue", days: -3 },
];

/** Instalment reminders by email: a week before, the day before, on the day, and three days late. */
async function remind(now: Date) {
  const rows = await db
    .select()
    .from(schema.platformInvoices)
    .where(and(eq(schema.platformInvoices.kind, "licence"), eq(schema.platformInvoices.status, "open"), lte(schema.platformInvoices.dueAt, new Date(now.getTime() + 7 * DAY))))
    .limit(500);
  for (const inv of rows) {
    const daysLeft = (inv.dueAt.getTime() - now.getTime()) / DAY;
    const reached = STAGES.filter((s) => daysLeft <= s.days);
    const stage = reached.at(-1);
    if (!stage || inv.reminders.includes(stage.key)) continue;
    const keys = [...new Set([...inv.reminders, ...reached.map((s) => s.key)])];
    await db.update(schema.platformInvoices).set({ reminders: keys }).where(eq(schema.platformInvoices.id, inv.id));
    const b = await ensureBilling(inv.accountId);
    const card = savedAuthorization(b) && b.autoCharge ? ` We'll charge your saved ${b.cardBrand ?? "card"} ending ${b.cardLast4 ?? ""} on the due date.` : "";
    const day = inv.dueAt.toISOString().slice(0, 10);
    const text =
      stage.key === "overdue"
        ? `${inv.description} (${formatMoney(inv.total)}, invoice ${inv.number}) was due on ${day} and is still unpaid. Please pay to avoid the account becoming read-only.`
        : stage.key === "due"
          ? `${inv.description} (${formatMoney(inv.total)}, invoice ${inv.number}) is due today.${card}`
          : `A reminder: ${inv.description} (${formatMoney(inv.total)}, invoice ${inv.number}) is due on ${day}.${card}`;
    await mail(inv.accountId, stage.key === "overdue" ? `${inv.number} is overdue` : `${inv.number} due ${day}`, `${text}\n\nPay or download the invoice: ${appLink(`/app/billing/invoices/${inv.id}`)}`);
  }
}

/** Once a month per account: a notice at 80% of the reply limit, and at 100% (replies then wait for approval). */
async function usageNotices(now: Date) {
  const m = month(now);
  const rows = await db.execute<{ account_id: string; plan: string; replies: number; notices: Record<string, string> }>(sql`
    select b.account_id, b.plan, b.notices, sum(u.ai_replies)::int as replies
    from usage u join businesses z on z.id = u.business_id join account_billing b on b.account_id = z.account_id
    where u.month = ${m} group by b.account_id, b.plan, b.notices`);
  for (const r of rows.rows) {
    const limit = limitsFor(r.plan).replies;
    const pct = (Number(r.replies) / limit) * 100;
    const level = pct >= 100 ? 100 : pct >= 80 ? 80 : 0;
    const key = `usage:${m}:${level}`;
    if (!level || r.notices?.[key]) continue;
    await db.update(schema.accountBilling).set({ notices: sql`${schema.accountBilling.notices} || ${JSON.stringify({ [key]: now.toISOString(), ...(level === 100 ? { [`usage:${m}:80`]: now.toISOString() } : {}) })}::jsonb` }).where(eq(schema.accountBilling.accountId, r.account_id));
    const text =
      level === 100
        ? `Your agent has used all ${limit.toLocaleString("en-NG")} replies on your plan this month. It keeps writing replies, but each one now waits for a person to approve it in the inbox ("To approve"). Upgrade to lift the limit.`
        : `Your agent has used ${Math.floor(pct)}% of this month's ${limit.toLocaleString("en-NG")} replies. At 100% replies will wait for a person to approve them.`;
    const [biz] = await db.select({ id: schema.businesses.id }).from(schema.businesses).where(eq(schema.businesses.accountId, r.account_id)).orderBy(asc(schema.businesses.createdAt)).limit(1);
    if (biz) {
      const { notifyOwner } = await import("@/lib/notify");
      await notifyOwner(biz.id, level === 100 ? "Agent reply limit reached" : "80% of agent replies used", text, { link: appLink("/app/billing") }).catch(() => []);
    } else await mail(r.account_id, level === 100 ? "agent reply limit reached" : "80% of agent replies used", text);
  }
}

// ---------------------------------------------------------------- Paystack webhook events

type PaystackEvent = { event?: string; data?: Record<string, unknown> };

/** One verified event from Seseo's own Paystack account. */
export async function handlePlatformEvent(ev: PaystackEvent, verify: (ref: string) => Promise<PaystackTransaction>) {
  const d = (ev.data ?? {}) as Record<string, unknown>;
  const now = new Date();
  switch (ev.event) {
    case "charge.success": {
      const ref = String(d.reference ?? "");
      const tx = await verify(ref); // the amount comes from Paystack's verify call, never from the webhook
      if (tx.status !== "success") return { ignored: "not successful on verify" };
      const meta = (typeof tx.metadata === "object" && tx.metadata ? tx.metadata : typeof d.metadata === "object" && d.metadata ? d.metadata : {}) as Record<string, unknown>;
      // Our own references (saved-card retries add "-<n>").
      const base = ref.replace(/-\d+$/, "");
      let [inv] = await db.select().from(schema.platformInvoices).where(inArray(schema.platformInvoices.reference, [ref, base]));
      if (!inv && meta.invoiceId) [inv] = await db.select().from(schema.platformInvoices).where(eq(schema.platformInvoices.id, String(meta.invoiceId)));
      // A Paystack-run subscription renewal: Paystack makes its own reference. Match the customer.
      if (!inv && tx.customer?.customer_code) {
        const [b] = await db.select().from(schema.accountBilling).where(eq(schema.accountBilling.paystackCustomer, tx.customer.customer_code));
        if (b) {
          if (!(await db.select().from(schema.platformInvoices).where(and(eq(schema.platformInvoices.accountId, b.accountId), eq(schema.platformInvoices.kind, "subscription"), eq(schema.platformInvoices.status, "open")))).length) await renew(b.accountId);
          [inv] = await db
            .select()
            .from(schema.platformInvoices)
            .where(and(eq(schema.platformInvoices.accountId, b.accountId), eq(schema.platformInvoices.kind, "subscription"), eq(schema.platformInvoices.status, "open")))
            .orderBy(asc(schema.platformInvoices.dueAt))
            .limit(1);
        }
      }
      if (!inv) return { ignored: "unknown reference" };
      if (inv.status === "paid") return { already: true };
      if ((tx.currency ?? "NGN") !== inv.currency || Number(tx.amount ?? 0) < inv.total) {
        await db.update(schema.platformInvoices).set({ lastError: `Paystack reported ${tx.currency} ${tx.amount}; expected ${inv.total}. Check by hand.` }).where(eq(schema.platformInvoices.id, inv.id));
        return { mismatch: true };
      }
      const r = await applyInvoicePaid(inv.reference, { via: "paystack", tx, now });
      return { paid: inv.number, already: r.already };
    }
    case "subscription.create": {
      const customer = (d.customer ?? {}) as { customer_code?: string; email?: string };
      const b = await findBilling(customer.customer_code, customer.email);
      if (!b) return { ignored: "unknown customer" };
      await db
        .update(schema.accountBilling)
        .set({ paystackSubscription: String(d.subscription_code ?? "") || null, paystackEmailToken: String(d.email_token ?? "") || null, paystackCustomer: customer.customer_code ?? b.paystackCustomer, cancelAtPeriodEnd: false, updatedAt: now })
        .where(eq(schema.accountBilling.accountId, b.accountId));
      return { subscription: d.subscription_code };
    }
    case "subscription.disable":
    case "subscription.not_renew": {
      const [b] = await db.select().from(schema.accountBilling).where(eq(schema.accountBilling.paystackSubscription, String(d.subscription_code ?? "")));
      if (!b) return { ignored: "unknown subscription" };
      // Paid days are kept; the account stops at the end of the period.
      await db.update(schema.accountBilling).set({ cancelAtPeriodEnd: true, ...(ev.event === "subscription.disable" ? { paystackSubscription: null } : {}), updatedAt: now }).where(eq(schema.accountBilling.accountId, b.accountId));
      return { cancelAtPeriodEnd: true };
    }
    case "invoice.payment_failed": {
      const sub = (d.subscription ?? {}) as { subscription_code?: string };
      const customer = (d.customer ?? {}) as { customer_code?: string; email?: string };
      const [bySub] = sub.subscription_code ? await db.select().from(schema.accountBilling).where(eq(schema.accountBilling.paystackSubscription, sub.subscription_code)) : [];
      const b = bySub ?? (await findBilling(customer.customer_code, customer.email));
      if (!b) return { ignored: "unknown subscription" };
      // Paystack couldn't renew: the period runs out unpaid, so the grace clock (evaluate) is already running.
      const row = await refresh(b.accountId, now);
      await mail(b.accountId, "card payment failed", `Paystack couldn't charge your card for your Seseo subscription. Everything keeps working for ${billingConfig.graceDays} days; please update your card or pay now: ${appLink("/app/billing")}`);
      return { status: row.status };
    }
    default:
      return { ignored: ev.event ?? "no event" };
  }
}

async function findBilling(customerCode?: string, email?: string) {
  if (customerCode) {
    const [b] = await db.select().from(schema.accountBilling).where(eq(schema.accountBilling.paystackCustomer, customerCode));
    if (b) return b;
  }
  if (!email) return null;
  const [b] = await db.select().from(schema.accountBilling).where(sql`lower(${schema.accountBilling.billingEmail}) = lower(${email})`);
  if (b) return b;
  const [o] = await db
    .select({ accountId: schema.memberships.accountId })
    .from(schema.memberships)
    .innerJoin(schema.users, eq(schema.users.id, schema.memberships.userId))
    .where(and(eq(schema.memberships.role, "owner"), sql`lower(${schema.users.email}) = lower(${email})`))
    .limit(1);
  return o ? ensureBilling(o.accountId) : null;
}

export { PlatformPaymentError };
