import type { Instalment } from "@/db/schema";
import { formatMoney } from "@/lib/money";

/**
 * Instalment arithmetic, kept pure so it is easy to test. Money is in minor units (kobo).
 *
 * The order's `paid` is the single source of truth; each instalment's `paid` and `paidAt` are derived from it by
 * `allocate`, oldest instalment first. Late fees (when the business switched them on) are owed on top of the
 * instalment unless a person waived them.
 */

export const owedOn = (s: Instalment) => s.amount + (s.lateFeeWaived ? 0 : (s.lateFee ?? 0));

/** Spread the order's total paid over its instalments, oldest first. Instalments that stay fully paid keep their paidAt. */
export function allocate(schedule: Instalment[], totalPaid: number, now = new Date()): Instalment[] {
  let rest = Math.max(0, totalPaid);
  return schedule.map((s) => {
    const owed = owedOn(s);
    const paid = Math.min(rest, owed);
    rest -= paid;
    const next: Instalment = { ...s, paid };
    if (paid >= owed) next.paidAt = s.paidAt ?? now.toISOString();
    else delete next.paidAt;
    return next;
  });
}

export type NextInstalment = { idx: number; due: string; amount: number; owed: number; paid: number; lateFee: number };

/** The first instalment not yet fully paid, with what is still owed on it. */
export function nextInstalment(schedule: Instalment[]): NextInstalment | null {
  for (let i = 0; i < schedule.length; i++) {
    const s = schedule[i];
    const owed = owedOn(s);
    const paid = s.paid ?? (s.paidAt ? owed : 0);
    if (paid < owed) return { idx: i, due: s.due, amount: owed - paid, owed, paid, lateFee: s.lateFeeWaived ? 0 : (s.lateFee ?? 0) };
  }
  return null;
}

/** What the customer should pay now: the rest of the next instalment, or the whole balance without a plan. */
export function amountDueNow(order: { total: number; paid: number; schedule: Instalment[] }) {
  const balance = Math.max(0, order.total - order.paid);
  const next = order.schedule.length ? nextInstalment(order.schedule) : null;
  return Math.min(balance, next ? next.amount : balance);
}

/** Whole days from `fromDay` to `toDay` (YYYY-MM-DD): positive when toDay is later. */
export function daysBetween(fromDay: string, toDay: string) {
  return Math.round((Date.parse(`${toDay}T12:00:00Z`) - Date.parse(`${fromDay}T12:00:00Z`)) / 86400_000);
}

/** "5 Dec" */
export function shortDate(day: string) {
  return new Date(`${day}T12:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
}

/** "You've paid ₦X of ₦Y; next ₦Z due 5 Dec." */
export function statementLine(order: { reference: string; total: number; paid: number; currency: string; schedule: Instalment[] }, today?: string) {
  const m = (n: number) => formatMoney(n, order.currency);
  if (order.paid >= order.total) return `Order ${order.reference} is fully paid (${m(order.total)}).`;
  const next = order.schedule.length ? nextInstalment(order.schedule) : null;
  const head = `You've paid ${m(order.paid)} of ${m(order.total)} for order ${order.reference}`;
  if (!next) return `${head}; the balance is ${m(order.total - order.paid)}.`;
  const overdue = today ? daysBetween(next.due, today) > 0 : false;
  return `${head}; next ${m(Math.min(next.amount, order.total - order.paid))} ${overdue ? "was due" : "due"} ${shortDate(next.due)}${overdue ? " (overdue)" : ""}.`;
}

/** A late fee for an instalment: basis points of the instalment plus a flat amount. */
export function lateFeeFor(amount: number, bps: number, flat: number) {
  return Math.max(0, Math.round((amount * bps) / 10_000) + flat);
}
