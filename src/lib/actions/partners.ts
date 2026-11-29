"use server";

import { and, eq } from "drizzle-orm";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db, schema } from "@/db";
import { currentUser, findUserByEmail, hashPassword, passwordProblem, startSession } from "@/lib/auth";
import { clientKey, looksLikeSpam, rateLimit } from "@/lib/guard";
import { parseMoney } from "@/lib/money";
import { slugify } from "@/lib/refs";
import type { FormState } from "./auth";

const apply = z.object({
  name: z.string().trim().min(2).max(120),
  email: z.string().trim().toLowerCase().email(),
  phone: z.string().trim().max(30).optional(),
  brand: z.string().trim().min(2).max(80),
  password: z.string(),
});

/** Partner sign-up: a user (if new) and a partner page, active straight away with the standard terms. */
export async function applyAsPartner(_: FormState, form: FormData): Promise<FormState> {
  if (!(await rateLimit(`partner:${await clientKey()}`, 5, 3600_000, { failClosed: true }))) return { error: "Too many attempts; try later." };
  const r = apply.safeParse(Object.fromEntries(form.entries()));
  if (!r.success) return { error: "Please fill in your name, email and brand name." };
  let user = await currentUser();
  if (!user) {
    const pw = passwordProblem(r.data.password);
    if (pw) return { error: pw };
    if (await findUserByEmail(r.data.email)) return { error: "That email already has an account: sign in first, then apply." };
    [user] = await db.insert(schema.users).values({ email: r.data.email, name: r.data.name, phone: r.data.phone ?? null, passwordHash: await hashPassword(r.data.password) }).returning();
  }
  const [has] = await db.select().from(schema.partners).where(eq(schema.partners.userId, user.id));
  if (!has) {
    let slug = slugify(r.data.brand);
    for (let i = 2; (await db.select({ id: schema.partners.id }).from(schema.partners).where(eq(schema.partners.slug, slug))).length; i++) slug = `${slugify(r.data.brand)}-${i}`;
    await db.insert(schema.partners).values({ userId: user.id, slug, name: r.data.name, email: r.data.email, phone: r.data.phone ?? null, page: { brand: r.data.brand, headline: `${r.data.brand}: an AI sales team for your business`, color: "#1D4ED8" } });
  }
  await startSession(user);
  redirect("/partners/dashboard");
}

async function myPartner() {
  const u = await currentUser();
  if (!u) throw new Error("Please sign in.");
  const [p] = await db.select().from(schema.partners).where(eq(schema.partners.userId, u.id));
  if (!p) throw new Error("No partner page for this account.");
  return p;
}

export async function savePartnerPage(_: FormState, form: FormData): Promise<FormState> {
  const p = await myPartner();
  const color = String(form.get("color") ?? "#1D4ED8");
  const logo = String(form.get("logo") ?? "").trim();
  if (logo && !/^https:\/\//.test(logo)) return { error: "The logo must be an https:// link." };
  const markup = Math.max(0, Math.min(200, Number(form.get("markup") ?? 0)));
  await db
    .update(schema.partners)
    .set({
      page: {
        brand: String(form.get("brand") ?? "").slice(0, 80),
        headline: String(form.get("headline") ?? "").slice(0, 160),
        about: String(form.get("about") ?? "").slice(0, 800),
        color: /^#[0-9a-f]{6}$/i.test(color) ? color : "#1D4ED8",
        logo: logo || undefined,
        whatsapp: String(form.get("whatsapp") ?? "").slice(0, 30),
      },
      markupPercent: markup,
    })
    .where(eq(schema.partners.id, p.id));
  revalidatePath("/partners/dashboard");
  revalidatePath(`/p/${p.slug}`);
  return { ok: "Saved. Your page is live." };
}

export async function updateLead(form: FormData) {
  const p = await myPartner();
  const id = String(form.get("id"));
  const status = String(form.get("status"));
  if (!["new", "contacted", "demo", "won", "lost"].includes(status)) return;
  const value = parseMoney(String(form.get("dealValue") ?? "")) ?? null;
  await db
    .update(schema.partnerLeads)
    .set({ status, dealValue: value, commission: value !== null && status === "won" ? Math.round((value * p.commissionPercent) / 100) : null })
    .where(and(eq(schema.partnerLeads.id, id), eq(schema.partnerLeads.partnerId, p.id)));
  revalidatePath("/partners/dashboard");
}

const lead = z.object({ slug: z.string(), name: z.string().trim().min(2).max(120), company: z.string().max(120).optional(), email: z.string().email().optional().or(z.literal("")), phone: z.string().max(30).optional(), message: z.string().max(2000).optional() });

/** The form on a partner's white-label page. */
export async function partnerLead(_: FormState, form: FormData): Promise<FormState> {
  if (String(form.get("website") ?? "")) return { ok: "Thank you!" };
  if (!(await rateLimit(`plead:${await clientKey()}`, 10, 3600_000))) return { error: "Too many requests; try later." };
  const r = lead.safeParse(Object.fromEntries(form.entries()));
  if (!r.success || (!r.data.email && !r.data.phone)) return { error: "Your name and an email or phone number, please." };
  if (r.data.message && looksLikeSpam(r.data.message)) return { error: "Please remove links from your message." };
  const [p] = await db.select().from(schema.partners).where(eq(schema.partners.slug, r.data.slug));
  if (!p || p.status !== "active") return { error: "This page is not active." };
  await db.insert(schema.partnerLeads).values({ partnerId: p.id, name: r.data.name, company: r.data.company ?? null, email: r.data.email || null, phone: r.data.phone ?? null, message: r.data.message ?? null });
  (await cookies()).set("seseo_partner", p.slug, { httpOnly: true, sameSite: "lax", path: "/", maxAge: 60 * 86400 });
  return { ok: "Thank you! We'll be in touch within one working day." };
}
