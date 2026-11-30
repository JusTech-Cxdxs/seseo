"use server";

import { revalidatePath } from "next/cache";
import { authorize } from "@/lib/auth";
import { audit } from "@/lib/audit";
import { parseMoney } from "@/lib/money";
import { rescheduleInstalment, saveCollectionSettings, waiveLateFee } from "@/lib/payments/collections";
import { refundPayment } from "@/lib/payments/refunds";
import { SaleError } from "@/lib/sales";
import type { FormState } from "./auth";

/**
 * Owner actions on money: refunds, instalment reschedules, late-fee waivers and collection rules. Each checks
 * the person's permission first and only touches rows of the business they are working in. Every change is
 * written to the audit log with the person and the reason.
 */

const str = (form: FormData, k: string, max = 300) => String(form.get(k) ?? "").trim().slice(0, max);

const fail = (e: unknown): FormState => {
  if (e instanceof SaleError) return { error: e.message };
  if (e instanceof Error && /Your role|sign in/i.test(e.message)) return { error: e.message };
  console.error("[payments]", e);
  return { error: "Something went wrong. Please try again." };
};

export async function refundAction(_: FormState, form: FormData): Promise<FormState> {
  try {
    const ws = await authorize("payments.confirm");
    const amount = parseMoney(str(form, "amount", 30));
    if (!amount) return { error: "Enter the amount to refund in naira, like 5000." };
    const reason = str(form, "reason", 300);
    if (reason.length < 3) return { error: "A reason is required for every refund." };
    const r = await refundPayment({ businessId: ws.business.id, paymentId: str(form, "paymentId"), amount, reason, actor: ws.user.id });
    revalidatePath("/app/sales");
    return { ok: r.refund.status === "manual" ? "Recorded. Send the money back to the customer yourself (bank transfer or cash)." : `Refund ${r.refund.status === "processed" ? "done" : "started"}. The customer has been told.` };
  } catch (e) {
    return fail(e);
  }
}

export async function rescheduleAction(_: FormState, form: FormData): Promise<FormState> {
  try {
    const ws = await authorize("payments.confirm");
    await rescheduleInstalment({ businessId: ws.business.id, orderId: str(form, "orderId"), idx: Number(str(form, "idx", 4)), newDue: str(form, "due", 10), reason: str(form, "reason", 300), actor: ws.user.id });
    revalidatePath("/app/sales");
    return { ok: "Due date moved. Reminders follow the new date." };
  } catch (e) {
    return fail(e);
  }
}

export async function waiveFeeAction(_: FormState, form: FormData): Promise<FormState> {
  try {
    const ws = await authorize("payments.confirm");
    await waiveLateFee({ businessId: ws.business.id, orderId: str(form, "orderId"), idx: Number(str(form, "idx", 4)), reason: str(form, "reason", 300) || "Waived by the team", actor: ws.user.id });
    revalidatePath("/app/sales");
    return { ok: "Late fee waived." };
  } catch (e) {
    return fail(e);
  }
}

const int = (form: FormData, k: string, min: number, max: number, dflt: number) => {
  const n = Math.floor(Number(str(form, k, 12) || dflt));
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : dflt;
};

export async function saveCollectionsAction(_: FormState, form: FormData): Promise<FormState> {
  try {
    const ws = await authorize("business.manage");
    const flat = str(form, "lateFeeFlat", 30) ? parseMoney(str(form, "lateFeeFlat", 30)) : 0;
    if (flat === null) return { error: "Flat late fee must be an amount in naira, like 2000." };
    const pct = Number(str(form, "lateFeePercent", 6) || 0);
    if (!Number.isFinite(pct) || pct < 0 || pct > 25) return { error: "Late fee percent should be between 0 and 25." };
    const provider = str(form, "virtualAccountProvider") === "flutterwave" ? "flutterwave" : "paystack";
    const bank = str(form, "preferredBank", 40);
    const patch = {
      virtualAccounts: form.get("virtualAccounts") === "on",
      virtualAccountProvider: provider,
      preferredBank: /^[a-z0-9-]{2,40}$/.test(bank) ? bank : "wema-bank",
      autoDebit: form.get("autoDebit") === "on",
      reminders: form.get("reminders") === "on",
      lateFeeEnabled: form.get("lateFeeEnabled") === "on",
      lateFeeBps: Math.round(pct * 100),
      lateFeeFlat: flat,
      lateFeeAfterDays: int(form, "lateFeeAfterDays", 1, 60, 3),
      customerRescheduleDays: int(form, "customerRescheduleDays", 0, 90, 0),
      customerReschedulesPerOrder: int(form, "customerReschedulesPerOrder", 0, 6, 1),
    };
    await saveCollectionSettings(ws.business.id, patch);
    await audit({ accountId: ws.account.id, businessId: ws.business.id, actor: ws.user.id, action: "collections.settings", detail: patch });
    revalidatePath("/app/sales");
    return { ok: "Collection rules saved." };
  } catch (e) {
    return fail(e);
  }
}
