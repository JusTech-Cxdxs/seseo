"use server";

import { eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { db, schema } from "@/db";
import { audit } from "@/lib/audit";
import { adminActor } from "@/lib/billing/admin";
import { decidePayout, PartnerError } from "@/lib/billing/partners";
import { parseMoney } from "@/lib/money";

/** Platform admin decisions. Each one checks users.is_platform_admin on the server and is audited. */

export async function setPartnerStatus(form: FormData) {
  const admin = await adminActor();
  const id = String(form.get("partnerId"));
  const status = String(form.get("status"));
  if (!["active", "suspended", "pending"].includes(status)) return;
  await db.update(schema.partners).set({ status }).where(eq(schema.partners.id, id));
  await audit({ actor: admin.id, action: `admin.partner.${status}`, target: id });
  revalidatePath("/admin/partners");
}

export async function setPartnerTerms(form: FormData) {
  const admin = await adminActor();
  const id = String(form.get("partnerId"));
  const pct = Math.round(Number(form.get("commissionPercent")));
  if (!Number.isFinite(pct) || pct < 0 || pct > 50) return;
  const capText = String(form.get("commissionCap") ?? "").trim();
  const cap = capText ? parseMoney(capText) : null;
  await db.update(schema.partners).set({ commissionPercent: pct, commissionCap: cap }).where(eq(schema.partners.id, id));
  await audit({ actor: admin.id, action: "admin.partner.terms", target: id, detail: { commissionPercent: pct, commissionCap: cap } });
  revalidatePath("/admin/partners");
}

export async function decidePartnerPayout(form: FormData) {
  const admin = await adminActor();
  const id = String(form.get("payoutId"));
  const decision = String(form.get("decision"));
  if (decision !== "approve" && decision !== "paid" && decision !== "reject") return;
  try {
    await decidePayout(id, decision, admin.id, { reference: String(form.get("reference") ?? ""), note: String(form.get("note") ?? "") || undefined });
    await audit({ actor: admin.id, action: `admin.payout.${decision}`, target: id });
  } catch (e) {
    if (!(e instanceof PartnerError)) throw e;
    console.error("[admin] payout", e.message);
  }
  revalidatePath("/admin/payouts");
}
