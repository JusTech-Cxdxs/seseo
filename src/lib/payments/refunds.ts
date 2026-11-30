import { and, eq, ne, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import type { Instalment } from "@/db/schema";
import { audit } from "@/lib/audit";
import { sendMessage } from "@/lib/conversations";
import { formatMoney } from "@/lib/money";
import { notifyOwner } from "@/lib/notify";
import { businessKeys, latestDm, SaleError } from "@/lib/sales";
import { isDryRun, providerCall } from "./api";
import { allocate } from "./schedule";

/**
 * Refunds and part refunds. Only a person with payments.confirm starts one (checked by the action), always
 * with a reason; the agent hands refund requests over and never refunds. Card and link payments go back
 * through the provider's refund API; bank transfers, cash and POS are recorded as "manual" (the business pays
 * them back itself).
 *
 * Effect on the order: refunding everything that was paid marks the order refunded. A part refund lowers both
 * the order's total and what was paid (the customer does not owe it again), taken off the instalments already
 * paid, so the remaining schedule is unchanged.
 * The customer's lifetime value goes down by the refund.
 */

export async function refundedSoFar(paymentId: string) {
  const [r] = await db
    .select({ v: sql<number>`coalesce(sum(${schema.refunds.amount}),0)::bigint` })
    .from(schema.refunds)
    .where(and(eq(schema.refunds.paymentId, paymentId), ne(schema.refunds.status, "failed")));
  return Number(r?.v ?? 0);
}

/**
 * Take `amount` off what was already paid for: the most recently paid instalments get smaller, so the refunded
 * money is never owed again and future instalments stay as they were. Returns what was taken from where.
 */
export function trimSchedule(schedule: Instalment[], amount: number) {
  const out = schedule.map((s) => ({ ...s }));
  const trimmed: Array<{ idx: number; by: number }> = [];
  let rest = amount;
  for (let i = out.length - 1; i >= 0 && rest > 0; i--) {
    const paid = out[i].paid ?? (out[i].paidAt ? out[i].amount : 0);
    const by = Math.min(rest, paid, out[i].amount);
    if (by <= 0) continue;
    out[i].amount -= by;
    rest -= by;
    trimmed.push({ idx: i, by });
  }
  return { schedule: out, trimmed };
}

export async function refundPayment(input: { businessId: string; paymentId: string; amount: number; reason: string; actor: string }) {
  const reason = input.reason.trim();
  if (reason.length < 3) throw new SaleError("A reason is required for every refund.");
  if (!Number.isInteger(input.amount) || input.amount <= 0) throw new SaleError("Enter the amount to refund.");
  const [p] = await db.select().from(schema.payments).where(and(eq(schema.payments.id, input.paymentId), eq(schema.payments.businessId, input.businessId)));
  if (!p) throw new SaleError("Payment not found");
  if (!["paid", "part_refunded"].includes(p.status)) throw new SaleError("Only received payments can be refunded.");
  if (p.provider === "credit") throw new SaleError("This was paid from the customer's credit; adjust the order instead.");
  const left = p.amount - (await refundedSoFar(p.id));
  if (input.amount > left) throw new SaleError(`At most ${formatMoney(left, p.currency)} can still be refunded on this payment.`);

  const [biz] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, input.businessId));
  const keys = businessKeys(biz);
  let status = "manual";
  let providerRef: string | null = null;
  let raw: Record<string, unknown> = {};
  if (p.provider === "paystack" || p.provider === "flutterwave") {
    if (isDryRun() || (p.providerData as { test?: boolean }).test) {
      status = "processed";
      raw = { test: true };
    } else if (p.provider === "paystack") {
      const r = await providerCall<{ id?: number; status?: string }>("paystack", keys.paystackSecret ?? "", "/refund", {
        body: { transaction: p.reference, amount: input.amount, currency: p.currency, merchant_note: reason.slice(0, 200), customer_note: `Refund from ${biz.name}` },
      });
      if (!r.ok) throw new SaleError(`Paystack refused the refund: ${r.message}`);
      status = r.data?.status === "processed" ? "processed" : "pending";
      providerRef = r.data?.id ? String(r.data.id) : null;
      raw = r.raw;
    } else {
      const txId = String((p.providerData as { id?: number | string }).id ?? (p.providerData as { verified?: { id?: number } }).verified?.id ?? "");
      if (!txId) throw new SaleError("Flutterwave's transaction id is missing for this payment; refund it from the Flutterwave dashboard.");
      const r = await providerCall<{ id?: number; status?: string }>("flutterwave", keys.flutterwaveSecret ?? "", `/transactions/${encodeURIComponent(txId)}/refund`, { body: { amount: input.amount / 100, comments: reason.slice(0, 200) } });
      if (!r.ok) throw new SaleError(`Flutterwave refused the refund: ${r.message}`);
      status = /completed|processed|success/i.test(r.data?.status ?? "") ? "processed" : "pending";
      providerRef = r.data?.id ? String(r.data.id) : null;
      raw = r.raw;
    }
  }

  const result = await db.transaction(async (tx) => {
    const [pay] = await tx.select().from(schema.payments).where(eq(schema.payments.id, p.id)).for("update");
    const already = Number((await tx.select({ v: sql<number>`coalesce(sum(amount),0)::bigint` }).from(schema.refunds).where(and(eq(schema.refunds.paymentId, p.id), ne(schema.refunds.status, "failed"))))[0]?.v ?? 0);
    if (input.amount > pay.amount - already) throw new SaleError("This payment was refunded meanwhile.");
    let before: Record<string, unknown> = {};
    let order: typeof schema.orders.$inferSelect | undefined;
    if (pay.orderId) {
      const [o] = await tx.select().from(schema.orders).where(eq(schema.orders.id, pay.orderId)).for("update");
      before = { total: o.total, paid: o.paid, status: o.status };
      const take = Math.min(input.amount, o.paid);
      if (take >= o.paid) {
        [order] = await tx.update(schema.orders).set({ paid: 0, status: "refunded", schedule: allocate(o.schedule, 0), updatedAt: new Date() }).where(eq(schema.orders.id, o.id)).returning();
      } else {
        const { schedule, trimmed } = trimSchedule(allocate(o.schedule, o.paid), take);
        before.trimmed = trimmed;
        const total = o.total - take;
        const paid = o.paid - take;
        [order] = await tx
          .update(schema.orders)
          .set({ total, paid, status: paid >= total ? "paid" : "part_paid", schedule: allocate(schedule, paid), updatedAt: new Date() })
          .where(eq(schema.orders.id, o.id))
          .returning();
      }
    }
    const [refund] = await tx
      .insert(schema.refunds)
      .values({ businessId: input.businessId, paymentId: p.id, orderId: p.orderId, contactId: p.contactId, provider: p.provider, amount: input.amount, currency: p.currency, reason, status, providerRef, requestedBy: input.actor, raw: { provider: raw, before } })
      .returning();
    await tx.update(schema.payments).set({ status: already + input.amount >= pay.amount ? "refunded" : "part_refunded" }).where(eq(schema.payments.id, p.id));
    if (p.contactId) await tx.update(schema.contacts).set({ lifetimeValue: sql`greatest(0, ${schema.contacts.lifetimeValue} - ${input.amount})` }).where(eq(schema.contacts.id, p.contactId));
    return { refund, order };
  });

  await audit({ businessId: input.businessId, actor: input.actor, action: "payment.refund", target: p.id, detail: { reference: p.reference, amount: input.amount, reason, status, provider: p.provider, refundId: result.refund.id } });
  const convId = result.order?.conversationId ?? (p.contactId ? await latestDm(input.businessId, p.contactId) : null);
  if (convId) {
    await sendMessage(
      convId,
      { text: `We've ${status === "manual" ? "sent back" : "refunded"} ${formatMoney(input.amount, p.currency)}${result.order ? ` for order ${result.order.reference}` : ""}. ${status === "manual" ? "" : "It can take a few working days to reach your account."}`.trim() },
      { author: "system", meta: { refundId: result.refund.id } },
    ).catch((e) => console.error("[refund] notify", e));
  }
  return result;
}

/** Paystack refund.processed / refund.failed (signature-checked). A failed refund is put back on the order. */
export async function refundEvent(businessId: string, event: string, body: Record<string, unknown>) {
  const data = body as { id?: number | string; transaction_reference?: string; transaction?: { reference?: string }; status?: string };
  const id = data.id !== undefined ? String(data.id) : null;
  const txRef = data.transaction_reference ?? data.transaction?.reference ?? null;
  const rows = await db.select().from(schema.refunds).where(and(eq(schema.refunds.businessId, businessId), eq(schema.refunds.provider, "paystack")));
  const refund = rows.find((r) => id && r.providerRef === id) ?? rows.find((r) => txRef && r.status === "pending" && (r.raw as { provider?: { data?: { transaction?: { reference?: string } } } }).provider?.data?.transaction?.reference === txRef);
  if (!refund) return { ignored: "unknown refund" };
  if (event === "refund.processed") {
    if (refund.status !== "pending") return { already: true };
    await db.update(schema.refunds).set({ status: "processed", updatedAt: new Date() }).where(eq(schema.refunds.id, refund.id));
    return { processed: true };
  }
  if (event === "refund.failed") {
    if (refund.status === "failed") return { already: true };
    await db.transaction(async (tx) => {
      await tx.update(schema.refunds).set({ status: "failed", updatedAt: new Date() }).where(eq(schema.refunds.id, refund.id));
      const [pay] = await tx.select().from(schema.payments).where(eq(schema.payments.id, refund.paymentId)).for("update");
      const left = Number((await tx.select({ v: sql<number>`coalesce(sum(amount),0)::bigint` }).from(schema.refunds).where(and(eq(schema.refunds.paymentId, pay.id), ne(schema.refunds.status, "failed"))))[0]?.v ?? 0);
      await tx.update(schema.payments).set({ status: left > 0 ? "part_refunded" : "paid" }).where(eq(schema.payments.id, pay.id));
      if (refund.orderId) {
        const [o] = await tx.select().from(schema.orders).where(eq(schema.orders.id, refund.orderId)).for("update");
        const before = ((refund.raw as { before?: { trimmed?: Array<{ idx: number; by: number }> } }).before ?? {}) as { trimmed?: Array<{ idx: number; by: number }> };
        const schedule = o.schedule.map((s, i) => ({ ...s, amount: s.amount + (before.trimmed?.filter((t) => t.idx === i).reduce((a, t) => a + t.by, 0) ?? 0) }));
        const total = before.trimmed ? o.total + refund.amount : o.total;
        const paid = o.paid + refund.amount;
        await tx.update(schema.orders).set({ total, paid, status: paid >= total ? "paid" : "part_paid", schedule: allocate(schedule, paid), updatedAt: new Date() }).where(eq(schema.orders.id, o.id));
      }
      if (refund.contactId) await tx.update(schema.contacts).set({ lifetimeValue: sql`${schema.contacts.lifetimeValue} + ${refund.amount}` }).where(eq(schema.contacts.id, refund.contactId));
    });
    await audit({ businessId, actor: "paystack", action: "payment.refund_failed", target: refund.paymentId, detail: { refundId: refund.id, amount: refund.amount } });
    await notifyOwner(businessId, "Refund failed", `↩️ Paystack could not complete the refund of ${formatMoney(refund.amount, refund.currency)} (${refund.reason}). The payment is back on the order; please refund it another way.`).catch(() => {});
    return { failed: true };
  }
  return { ignored: event };
}
