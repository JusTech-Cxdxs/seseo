import { and, eq, inArray, sql } from "drizzle-orm";
import { publish } from "@/lib/realtime/publish";
import { db, schema } from "@/db";
import type { Instalment } from "@/db/schema";
import { readPlaybook } from "@/lib/agent/playbook";
import { cancelFollowUps, sendMessage } from "@/lib/conversations";
import { emit } from "@/lib/events";
import { formatMoney, instalments } from "@/lib/money";
import { createLink, verify } from "@/lib/payments/providers";
import { receiptUrl } from "@/lib/payments/receipts";
import { allocate, amountDueNow, nextInstalment, shortDate } from "@/lib/payments/schedule";
import { enqueue } from "@/lib/queue";
import { reference } from "@/lib/refs";
import { open } from "@/lib/secret-box";

/**
 * Orders and payments. The agent may create an order and send a payment link within the business's
 * rules; only a provider's verified webhook, or a person, can mark money as received.
 */

export class SaleError extends Error {}

export function businessKeys(b: { secrets: string }): Record<string, string> {
  if (!b.secrets) return {};
  try {
    return JSON.parse(open(b.secrets) ?? "{}");
  } catch {
    return {};
  }
}

export async function createOrder(input: {
  businessId: string;
  contactId: string;
  conversationId?: string | null;
  items: Array<{ productId: string; qty: number }>;
  discountPercent?: number;
  instalmentMonths?: number;
  depositPercent?: number;
  createdBy: "ai" | "human" | "api";
  note?: string;
}) {
  const [biz] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, input.businessId));
  if (!biz) throw new SaleError("Business not found");
  const pb = readPlaybook(biz.playbook);
  if (!input.items.length) throw new SaleError("An order needs at least one item.");
  const ids = input.items.map((i) => i.productId);
  const products = await db
    .select()
    .from(schema.products)
    .where(and(eq(schema.products.businessId, input.businessId), inArray(schema.products.id, ids), eq(schema.products.active, true)));
  const byId = new Map(products.map((p) => [p.id, p]));
  const items = input.items.map((i) => {
    const p = byId.get(i.productId);
    if (!p) throw new SaleError(`Product ${i.productId} is not in the catalogue.`);
    const qty = Math.max(1, Math.min(1000, Math.floor(i.qty)));
    if (p.stock !== null && p.stock < qty) throw new SaleError(`Only ${p.stock} of ${p.name} in stock.`);
    return { productId: p.id, name: p.name, qty, unitPrice: p.price };
  });
  const subtotal = items.reduce((s, i) => s + i.unitPrice * i.qty, 0);

  const pct = Math.max(0, input.discountPercent ?? 0);
  if (input.createdBy === "ai" && pct > pb.maxDiscountPercent) throw new SaleError(`The agent may give at most ${pb.maxDiscountPercent}% discount.`);
  let discount = Math.round((subtotal * pct) / 100);
  // Never below any item's floor price.
  for (const i of items) {
    const p = byId.get(i.productId)!;
    const floor = p.floorPrice ?? p.price;
    if (input.createdBy === "ai" && i.unitPrice * (1 - pct / 100) < floor - 1 && pct > 0) throw new SaleError(`${p.name} cannot go below ${formatMoney(floor, biz.currency)}.`);
  }
  discount = Math.min(discount, subtotal);
  const total = subtotal - discount;

  let schedule: Instalment[] = [];
  if (input.instalmentMonths && input.instalmentMonths > 0) {
    if (input.createdBy === "ai" && !pb.payments.allowInstalments) throw new SaleError("This business does not offer instalments through the agent.");
    const maxMonths = Math.min(...items.map((i) => byId.get(i.productId)!.instalmentMonths ?? 0));
    if (input.createdBy === "ai" && input.instalmentMonths > maxMonths) throw new SaleError(`Instalments up to ${maxMonths} months only for these items.`);
    const depPct = Math.max(pb.payments.minDepositPercent, input.depositPercent ?? 0);
    schedule = instalments(total, input.instalmentMonths, new Date(), Math.round((total * depPct) / 100));
  }

  const [conv] = input.conversationId ? await db.select().from(schema.conversations).where(eq(schema.conversations.id, input.conversationId)) : [];
  const [contact] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, input.contactId));
  // The chat's own ad referral (last touch) wins over the contact's first-touch source.
  const attribution = { ...((contact?.source as object) ?? {}), ...(conv?.referral ? { referral: conv.referral } : {}) };

  const [order] = await db
    .insert(schema.orders)
    .values({
      businessId: input.businessId,
      reference: reference("SO"),
      contactId: input.contactId,
      conversationId: input.conversationId ?? null,
      items,
      subtotal,
      discount,
      total,
      currency: biz.currency,
      createdBy: input.createdBy,
      schedule,
      attribution,
      note: input.note ?? null,
    })
    .returning();
  await db
    .update(schema.contacts)
    .set({ stage: sql`case when ${schema.contacts.stage} = 'lead' then 'prospect' else ${schema.contacts.stage} end` })
    .where(eq(schema.contacts.id, input.contactId));
  await emit(input.businessId, "order.created", { orderId: order.id, reference: order.reference, total, currency: biz.currency, contactId: input.contactId, items });
  return order;
}

/** A payment link for the order's balance, or exactly what is left of the next instalment. */
export async function paymentLink(input: {
  businessId: string;
  orderReference: string;
  provider?: "paystack" | "flutterwave";
  amount?: number;
  by: "ai" | "human" | "api" | "system";
  /** Plan the 6 h / 24 h unpaid-link nudges (instalment reminders plan their own). */
  reminders?: boolean;
}) {
  const [biz] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, input.businessId));
  const [order] = await db
    .select()
    .from(schema.orders)
    .where(and(eq(schema.orders.businessId, input.businessId), eq(schema.orders.reference, input.orderReference)));
  if (!biz || !order) throw new SaleError("Order not found");
  if (order.status === "paid") throw new SaleError("This order is already paid.");
  if (order.status === "cancelled" || order.status === "refunded") throw new SaleError(`This order is ${order.status}.`);
  const pb = readPlaybook(biz.playbook);
  if (input.by === "ai" && pb.approvalAbove > 0 && order.total > pb.approvalAbove) {
    throw new SaleError(`Orders above ${formatMoney(pb.approvalAbove, biz.currency)} need a person's approval first.`);
  }
  const balance = order.total - order.paid;
  const amount = Math.min(balance, input.amount ?? amountDueNow(order));
  if (amount <= 0) throw new SaleError("Nothing left to pay on this order.");
  const provider = input.provider ?? (pb.payments.providers.find((p) => p !== "transfer") as "paystack" | "flutterwave" | undefined) ?? "paystack";
  const [contact] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, order.contactId));
  const ref = reference("PAY", 8);
  const next = nextInstalment(order.schedule);
  const link = await createLink(provider, businessKeys(biz), {
    reference: ref,
    amount,
    currency: order.currency,
    // Providers need an email; customers on WhatsApp often have none, so a per-customer placeholder is used.
    email: contact?.email ?? placeholderEmail(order.contactId),
    phone: contact?.phone,
    name: contact?.name,
    description: `${biz.name} order ${order.reference}${next && order.schedule.length > 1 ? ` (instalment due ${shortDate(next.due)})` : ""}`,
  });
  const [payment] = await db
    .insert(schema.payments)
    .values({ businessId: input.businessId, orderId: order.id, contactId: order.contactId, provider, reference: ref, amount, currency: order.currency, linkUrl: link.url, providerData: link.data })
    .returning();
  // Nudge if unpaid after 6 hours, again after 24.
  for (const h of input.reminders === false ? [] : [6, 24]) {
    await db.insert(schema.followUps).values({
      businessId: input.businessId,
      contactId: order.contactId,
      conversationId: order.conversationId,
      kind: "payment_reminder",
      dueAt: new Date(Date.now() + h * 3600_000),
      brief: `Gently remind them about payment for order ${order.reference} (${formatMoney(amount, order.currency)}). Link: ${link.url}`,
      cancelOn: ["paid"],
      relatedId: order.id,
      createdBy: "system",
    });
  }
  return { payment, order, amount };
}

/** Paystack and Flutterwave need an email; customers on WhatsApp often have none. */
export const placeholderEmail = (contactId: string) => `customer-${contactId.slice(0, 8)}@pay.seseo.app`;

/** The customer's most recent direct chat in this business, to tell them about money. */
export async function latestDm(businessId: string, contactId: string) {
  const [c] = await db
    .select({ id: schema.conversations.id })
    .from(schema.conversations)
    .where(and(eq(schema.conversations.businessId, businessId), eq(schema.conversations.contactId, contactId), eq(schema.conversations.kind, "dm")))
    .orderBy(sql`${schema.conversations.lastInboundAt} desc nulls last`)
    .limit(1);
  return c?.id ?? null;
}

/**
 * Money received: from a verified provider webhook, the test checkout, a person confirming a transfer, or the
 * customer's own credit. Idempotent on the payment reference.
 *
 * - The order's paid amount is capped at its total; anything above becomes credit on the customer (credit_ledger).
 * - A payment without an order (a transfer into the customer's account number with nothing open) is all credit.
 * - Instalments are re-derived from the order's paid amount (lib/payments/schedule.ts), so part payments count.
 * - Credit used to pay (provider "credit") is not counted again in lifetime value.
 */
export async function markPaid(reference: string, opts: { confirmedBy: string; providerData?: Record<string, unknown>; amount?: number; notify?: boolean }) {
  const result = await db.transaction(async (tx) => {
    const [p] = await tx.select().from(schema.payments).where(eq(schema.payments.reference, reference)).for("update");
    if (!p) throw new SaleError("Payment not found");
    if (p.status === "paid" || p.status === "refunded" || p.status === "part_refunded") return null;
    const amount = opts.amount ?? p.amount;
    const fromCredit = p.provider === "credit";
    if (fromCredit && p.contactId) {
      await tx.select({ id: schema.contacts.id }).from(schema.contacts).where(eq(schema.contacts.id, p.contactId)).for("update");
      const [bal] = await tx.select({ v: sql<number>`coalesce(sum(${schema.creditLedger.amount}),0)::bigint` }).from(schema.creditLedger).where(eq(schema.creditLedger.contactId, p.contactId));
      if (Number(bal?.v ?? 0) < amount) throw new SaleError("Not enough credit.");
      await tx.insert(schema.creditLedger).values({ businessId: p.businessId, contactId: p.contactId, amount: -amount, currency: p.currency, reason: "applied", paymentId: p.id, orderId: p.orderId });
    }
    await tx
      .update(schema.payments)
      .set({ status: "paid", paidAt: new Date(), confirmedBy: opts.confirmedBy, amount, providerData: { ...((p.providerData as object) ?? {}), ...(opts.providerData ?? {}) } })
      .where(eq(schema.payments.id, p.id));
    let order: typeof schema.orders.$inferSelect | undefined;
    let credit = 0;
    if (p.orderId) {
      const [o] = await tx.select().from(schema.orders).where(eq(schema.orders.id, p.orderId)).for("update");
      const room = Math.max(0, o.total - o.paid);
      const applied = Math.min(room, amount);
      credit = amount - applied;
      const paid = o.paid + applied;
      [order] = await tx
        .update(schema.orders)
        .set({ paid, status: paid >= o.total ? "paid" : "part_paid", schedule: allocate(o.schedule, paid), updatedAt: new Date() })
        .where(eq(schema.orders.id, o.id))
        .returning();
      if (paid >= o.total && o.paid < o.total) {
        for (const item of o.items) {
          await tx.execute(sql`update products set stock = greatest(0, stock - ${item.qty}) where id = ${item.productId} and stock is not null`);
        }
      }
    } else {
      credit = amount;
    }
    if (p.contactId && credit > 0) {
      await tx.insert(schema.creditLedger).values({ businessId: p.businessId, contactId: p.contactId, amount: credit, currency: p.currency, reason: p.orderId ? "overpayment" : "unmatched_transfer", paymentId: p.id, orderId: p.orderId });
    }
    if (p.contactId && !fromCredit) {
      await tx
        .update(schema.contacts)
        .set({ lifetimeValue: sql`${schema.contacts.lifetimeValue} + ${amount}`, stage: sql`case when ${schema.contacts.stage} in ('lead','prospect','lost') then 'customer' else ${schema.contacts.stage} end` })
        .where(eq(schema.contacts.id, p.contactId));
    }
    return { payment: { ...p, amount, status: "paid" }, order, credit };
  });
  if (!result) return { already: true };
  const { payment, order, credit } = result;
  if (payment.contactId) await cancelFollowUps(payment.contactId, "paid", order?.id);
  await publish(payment.businessId, "payment.paid", { p: payment.id, order: order?.reference, c: order?.conversationId ?? undefined, amount: formatMoney(payment.amount, order?.currency ?? payment.currency) });
  const m = (n: number) => formatMoney(n, payment.currency);
  const receipt = receiptUrl(payment.reference);
  const extra = credit > 0 ? ` We've kept the extra ${m(credit)} as credit towards your next payment.` : "";
  if (order) {
    await emit(payment.businessId, "order.paid", { orderId: order.id, reference: order.reference, amountPaid: payment.amount, total: order.total, paid: order.paid, status: order.status, contactId: order.contactId });
    const convId = order.conversationId ?? (await latestDm(order.businessId, order.contactId));
    if (convId && opts.notify !== false) {
      const left = order.total - order.paid;
      const next = nextInstalment(order.schedule);
      await sendMessage(
        convId,
        {
          text:
            (left > 0
              ? `Thank you! We have received ${m(payment.amount)} for order ${order.reference}. Balance: ${m(left)}.${next && order.schedule.length ? ` Next: ${m(Math.min(next.amount, left))} due ${shortDate(next.due)}.` : ""}`
              : `Thank you! Payment for order ${order.reference} is complete. Our team will be in touch about delivery.`) + `${extra}\nYour receipt: ${receipt}`,
        },
        { author: "system", meta: { paymentReference: reference, receipt: true } },
      ).catch((e) => console.error("[markPaid] thank-you", e));
      // After-sale check-in a week later.
      if (left <= 0) {
        await db.insert(schema.followUps).values({
          businessId: order.businessId,
          contactId: order.contactId,
          conversationId: convId,
          kind: "after_sale",
          dueAt: new Date(Date.now() + 7 * 86400_000),
          brief: `Ask how they are finding their purchase (${order.items.map((i) => i.name).join(", ")}). Invite a review and ask if they know anyone who needs the same.`,
          cancelOn: [],
          relatedId: order.id,
          createdBy: "system",
        });
      }
    }
    // Every paid order that started from an ad is reported to Meta (once; lib/ads.ts sendConversion).
    const { fromAd } = await import("@/lib/ads");
    if (fromAd(order.attribution)) await enqueue("conversion.send", { orderId: order.id, paymentId: payment.id }, { businessId: order.businessId, dedupeKey: `capi:${order.id}` });
  } else if (payment.contactId && opts.notify !== false) {
    const convId = await latestDm(payment.businessId, payment.contactId);
    if (convId) {
      await sendMessage(convId, { text: `Thank you! We have received ${m(payment.amount)}. You have no unpaid order right now, so we've kept it as credit for your next purchase.\nYour receipt: ${receipt}` }, { author: "system", meta: { paymentReference: reference, receipt: true } }).catch((e) => console.error("[markPaid] credit", e));
    }
  }
  return { already: false, order, credit };
}

/** Customer sent a transfer receipt: store it and ask a person to check the bank before confirming. */
export async function transferProof(input: { businessId: string; orderReference: string; proofUrl: string; amount?: number }) {
  const [order] = await db.select().from(schema.orders).where(and(eq(schema.orders.businessId, input.businessId), eq(schema.orders.reference, input.orderReference)));
  if (!order) throw new SaleError("Order not found");
  const [p] = await db
    .insert(schema.payments)
    .values({
      businessId: input.businessId,
      orderId: order.id,
      contactId: order.contactId,
      provider: "transfer",
      reference: reference("TRF", 8),
      amount: input.amount ?? order.total - order.paid,
      currency: order.currency,
      status: "pending_review",
      proofUrl: input.proofUrl,
    })
    .returning();
  await emit(input.businessId, "payment.pending_review", { paymentId: p.id, orderReference: order.reference, amount: p.amount });
  await publish(input.businessId, "payment.review", { p: p.id, order: order.reference, c: order.conversationId ?? undefined });
  const { alertTeam } = await import("@/lib/notify");
  await alertTeam(input.businessId, "transfer", { conversationId: order.conversationId ?? undefined, paymentId: p.id, body: `Receipt for order ${order.reference} (${formatMoney(p.amount, p.currency)}). Check your bank, then confirm.`, dedupe: `transfer:${p.id}` });
  return p;
}

/** Called by provider webhooks after the signature check: verify with the provider, then mark paid. */
export async function confirmFromProvider(provider: "paystack" | "flutterwave", reference: string) {
  const [p] = await db.select().from(schema.payments).where(eq(schema.payments.reference, reference));
  if (!p) return { ignored: "unknown reference" };
  if (p.provider !== provider) return { ignored: `reference belongs to ${p.provider}` };
  if (p.status === "paid") return { already: true };
  const [biz] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, p.businessId));
  const v = await verify(provider, businessKeys(biz), reference);
  if (!v.paid) return { ignored: "provider says not paid" };
  if (v.currency.toUpperCase() !== p.currency.toUpperCase()) {
    await db.update(schema.payments).set({ status: "pending_review", providerData: v.raw }).where(eq(schema.payments.id, p.id));
    return { ignored: `paid in ${v.currency}, expected ${p.currency}; sent for review` };
  }
  if (v.amount < p.amount) {
    await db.update(schema.payments).set({ status: "pending_review", providerData: v.raw }).where(eq(schema.payments.id, p.id));
    return { ignored: "amount lower than expected; sent for review" };
  }
  const r = await markPaid(reference, { confirmedBy: provider, providerData: v.raw, amount: v.amount });
  // A reusable card from a verified Paystack payment can be offered for instalment auto-debit (only with consent).
  if (provider === "paystack" && !r.already && p.contactId) {
    const { rememberCard } = await import("@/lib/payments/collections");
    await rememberCard(p.businessId, p.contactId, v.raw, r.order ?? null).catch((e) => console.error("[confirm] card", e));
  }
  return r;
}

/**
 * A customer sends a picture or PDF while an order is waiting for payment: almost always a transfer receipt.
 * It is filed for a person to check against the bank statement (fake alerts and edited receipts are common),
 * the customer is told it is being checked, and the owner is alerted. The agent never confirms it.
 */
export async function receiptFromMessage(input: { businessId: string; contactId: string; messageId: string; text: string; attachments: Array<{ type: string }> }) {
  const file = input.attachments.findIndex((a) => a.type === "image" || a.type === "document");
  if (file < 0) return null;
  if (input.text && !/\b(paid|pay|transfer(red)?|sent|receipt|alert|done|credited|proof|evidence|don pay|i don send|teller)\b/i.test(input.text)) return null;
  const [order] = await db
    .select()
    .from(schema.orders)
    .where(and(eq(schema.orders.businessId, input.businessId), eq(schema.orders.contactId, input.contactId), inArray(schema.orders.status, ["pending", "part_paid"])))
    .orderBy(sql`${schema.orders.createdAt} desc`)
    .limit(1);
  if (!order) return null;
  const [dupe] = await db
    .select({ id: schema.payments.id })
    .from(schema.payments)
    .where(and(eq(schema.payments.businessId, input.businessId), sql`${schema.payments.providerData}->>'messageId' = ${input.messageId}`));
  if (dupe) return null;
  const p = await transferProof({ businessId: input.businessId, orderReference: order.reference, proofUrl: `/app/media/${input.messageId}?i=${file}` });
  await db.update(schema.payments).set({ providerData: { messageId: input.messageId } }).where(eq(schema.payments.id, p.id));
  return { payment: p, order };
}
