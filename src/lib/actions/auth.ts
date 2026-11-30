"use server";

import { eq } from "drizzle-orm";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
import { db, schema } from "@/db";
import { BUSINESS_COOKIE, checkPassword, currentWorkspace, endSession, findUserByEmail, hashPassword, passwordProblem, recordFailedLogin, startSession } from "@/lib/auth";
import { audit } from "@/lib/audit";
import { clientKey, rateLimit } from "@/lib/guard";
import { createAccount, createBusiness } from "@/lib/onboarding";

export type FormState = { error?: string; ok?: string } | undefined;

const safeNext = (v: FormDataEntryValue | null) => {
  const s = String(v ?? "");
  return s.startsWith("/app") || s.startsWith("/partners") ? s : "/app";
};

export async function login(_: FormState, form: FormData): Promise<FormState> {
  const email = String(form.get("email") ?? "").trim().toLowerCase();
  const password = String(form.get("password") ?? "");
  // Only failed attempts count, so a team behind one office address can sign in freely.
  const ipKey = `login-fail:${await clientKey()}`;
  if (!(await rateLimit(ipKey, 20, 15 * 60_000, { failClosed: true, cost: 0 }))) return { error: "Too many attempts. Try again in 15 minutes." };
  const user = await findUserByEmail(email);
  if (user?.lockedUntil && user.lockedUntil > new Date()) return { error: "This account is locked for a few minutes after too many wrong passwords." };
  // Same work and same message whether or not the email exists.
  const ok = user ? await checkPassword(password, user.passwordHash) : await checkPassword(password, "$2b$12$JGA6glc7TtHPNderLEtirujS4/iAqWQtTK4CpJWZLhXm5B/Kz76pC").catch(() => false);
  if (!user || !ok) {
    if (user) await recordFailedLogin(email);
    await rateLimit(ipKey, 20, 15 * 60_000, { failClosed: true });
    return { error: "That email and password don't match." };
  }
  await startSession(user);
  await audit({ actor: user.id, action: "auth.login" });
  redirect(safeNext(form.get("next")));
}

const signupSchema = z.object({
  name: z.string().trim().min(2, "Your name, please.").max(120),
  email: z.string().trim().toLowerCase().email("A valid email, please."),
  phone: z.string().trim().max(30).optional(),
  password: z.string(),
  businessName: z.string().trim().min(2, "Your business name, please.").max(120),
  industry: z.string().default("retail"),
  partner: z.string().max(60).optional(),
});

export async function signup(_: FormState, form: FormData): Promise<FormState> {
  if (!(await rateLimit(`signup:${await clientKey()}`, 5, 60 * 60_000, { failClosed: true }))) return { error: "Too many sign-ups from here. Try again later." };
  if (String(form.get("website") ?? "")) return { error: "Please try again." }; // bot trap
  const r = signupSchema.safeParse(Object.fromEntries(form.entries()));
  if (!r.success) return { error: r.error.issues[0]?.message ?? "Please check the form." };
  const pw = passwordProblem(r.data.password);
  if (pw) return { error: pw };
  if (await findUserByEmail(r.data.email)) return { error: "There is already an account with that email. Sign in instead." };
  const { user } = await createAccount({ ...r.data, passwordHash: await hashPassword(r.data.password), partnerSlug: r.data.partner || (await cookies()).get("seseo_partner")?.value || null });
  await startSession(user);
  await audit({ actor: user.id, action: "auth.signup" });
  redirect("/app?welcome=1");
}

export async function logout() {
  await endSession();
  redirect("/login");
}

export async function logoutEverywhere() {
  await endSession(true);
  redirect("/login");
}

export async function switchBusiness(form: FormData) {
  const ws = await currentWorkspace();
  const id = String(form.get("businessId") ?? "");
  if (!ws || !ws.businesses.some((b) => b.id === id)) return;
  (await cookies()).set(BUSINESS_COOKIE, id, { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/", maxAge: 365 * 86400 });
  redirect("/app");
}

export async function addBusiness(_: FormState, form: FormData): Promise<FormState> {
  const ws = await currentWorkspace();
  if (!ws?.account || !["owner", "admin"].includes(ws.role)) return { error: "Only owners and administrators can add a business." };
  const name = String(form.get("name") ?? "").trim();
  if (name.length < 2) return { error: "Name the business." };
  const { assertCanAddBusiness } = await import("@/lib/billing/core");
  try {
    await assertCanAddBusiness(ws.account.id);
  } catch (e) {
    return { error: e instanceof Error ? e.message : "Your plan does not allow another business." };
  }
  const b = await createBusiness({ accountId: ws.account.id, name, industry: String(form.get("industry") ?? "retail") });
  await db.update(schema.businesses).set({ briefTo: { email: ws.user.email } }).where(eq(schema.businesses.id, b.id));
  (await cookies()).set(BUSINESS_COOKIE, b.id, { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/", maxAge: 365 * 86400 });
  await audit({ accountId: ws.account.id, businessId: b.id, actor: ws.user.id, action: "business.create" });
  redirect("/app?welcome=1");
}
