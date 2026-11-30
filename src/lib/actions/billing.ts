"use server";

import { and, eq } from "drizzle-orm";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { db, schema } from "@/db";
import { authorize } from "@/lib/auth";
import { audit } from "@/lib/audit";
import { applyInvoicePaid, BillingError, cancelAtPeriodEnd, chargeSaved, checkout, chooseLicence, choosePlan } from "@/lib/billing/core";
import { PlatformPaymentError } from "@/lib/billing/paystack";
import { env } from "@/lib/env";
import type { FormState } from "./auth";

/** Billing is the owner's (billing.manage): plans, payments, card, licence. */
async function owner() {
  return authorize("billing.manage");
}

const say = (e: unknown): FormState => ({ error: e instanceof BillingError || e instanceof PlatformPaymentError ? e.message : "Something went wrong. Please try again." });

export async function selectPlan(_: FormState, form: FormData): Promise<FormState> {
  const ws = await owner();
  const plan = String(form.get("plan"));
  if (plan !== "starter" && plan !== "growth") return { error: "Choose Starter or Growth." };
  let url: string;
  try {
    const r = await choosePlan(ws.account.id, plan);
    await audit({ accountId: ws.account.id, actor: ws.user.id, action: "billing.plan", detail: { plan, result: r.changed } });
    if (r.changed !== "invoice") {
      revalidatePath("/app/billing");
      return { ok: r.changed === "kept" ? "You're on this plan." : "Done: you'll move to Starter at your next renewal." };
    }
    url = (await checkout(ws.account.id, r.invoice.id)).url;
  } catch (e) {
    return say(e);
  }
  redirect(url);
}

export async function selectLicence(_: FormState, form: FormData): Promise<FormState> {
  const ws = await owner();
  const mode = form.get("mode") === "outright" ? "outright" : "instalments";
  try {
    const r = await chooseLicence(ws.account.id, { mode, depositPercent: Number(form.get("deposit") ?? 40), months: Number(form.get("months") ?? 3) });
    await audit({ accountId: ws.account.id, actor: ws.user.id, action: "billing.licence", detail: { mode, invoices: r.invoices.length } });
  } catch (e) {
    return say(e);
  }
  revalidatePath("/app", "layout");
  return { ok: "Your 30-day guided pilot has started. Your payment schedule is below; pay whenever you're ready." };
}

/** Pay one invoice: the saved card when asked for, otherwise Paystack's checkout. */
export async function payInvoice(form: FormData) {
  const ws = await owner();
  const id = String(form.get("invoiceId"));
  if (form.get("method") === "saved") {
    const [inv] = await db.select().from(schema.platformInvoices).where(and(eq(schema.platformInvoices.id, id), eq(schema.platformInvoices.accountId, ws.account.id)));
    if (!inv) redirect("/app/billing?error=invoice");
    const ok = await chargeSaved(inv.id).catch(() => false);
    redirect(ok ? "/app/billing?paid=1" : "/app/billing?error=card");
  }
  let url = "/app/billing?error=checkout";
  try {
    url = (await checkout(ws.account.id, id)).url;
  } catch (e) {
    console.error("[billing] checkout", e instanceof Error ? e.message : e);
  }
  redirect(url);
}

export async function setAutoCharge(form: FormData) {
  const ws = await owner();
  await db.update(schema.accountBilling).set({ autoCharge: form.get("autoCharge") === "on", updatedAt: new Date() }).where(eq(schema.accountBilling.accountId, ws.account.id));
  revalidatePath("/app/billing");
}

export async function setBillingEmail(_: FormState, form: FormData): Promise<FormState> {
  const ws = await owner();
  const email = String(form.get("email") ?? "").trim().toLowerCase();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { error: "A valid email, please." };
  await db.update(schema.accountBilling).set({ billingEmail: email || null, updatedAt: new Date() }).where(eq(schema.accountBilling.accountId, ws.account.id));
  revalidatePath("/app/billing");
  return { ok: "Saved." };
}

export async function toggleCancel(form: FormData) {
  const ws = await owner();
  const cancel = form.get("cancel") === "1";
  await cancelAtPeriodEnd(ws.account.id, cancel);
  await audit({ accountId: ws.account.id, actor: ws.user.id, action: cancel ? "billing.cancel" : "billing.resume" });
  revalidatePath("/app/billing");
}

/** The test checkout (dry-run only): pays the invoice as if Paystack had, saving a test card. */
export async function payPlatformTest(form: FormData) {
  if (env.deliveryMode !== "dry-run") throw new Error("Test payments are switched off.");
  const ws = await owner();
  const ref = String(form.get("reference") ?? "");
  const [inv] = await db.select().from(schema.platformInvoices).where(and(eq(schema.platformInvoices.reference, ref), eq(schema.platformInvoices.accountId, ws.account.id)));
  if (!inv) redirect("/app/billing?error=invoice");
  await applyInvoicePaid(ref, {
    via: "test-checkout",
    tx: { status: "success", amount: inv.total, currency: "NGN", authorization: { authorization_code: "AUTH_test", reusable: true, last4: "4081", brand: "visa", exp_month: "12", exp_year: "2030" } },
  });
  redirect("/app/billing?paid=1");
}
