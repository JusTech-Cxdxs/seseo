import { createHash } from "node:crypto";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { open, seal } from "@/lib/secret-box";
import { billingConfig } from "./config";

/**
 * The partner (reseller) programme: commission on every paid invoice of an account a partner referred,
 * capped per deal (one referred account) at ₦1,000,000 by default; the partner's own markup on top of
 * list price is theirs in full and not capped. Balances are paid out on request after a platform admin
 * approves.
 */

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Q = typeof db | Tx;
type Invoice = typeof schema.platformInvoices.$inferSelect;

export class PartnerError extends Error {}

export function commissionFor(base: number, percent: number, cap: number, earnedSoFar: number) {
  const raw = Math.round((base * percent) / 100);
  const room = Math.max(0, cap - earnedSoFar);
  const commission = Math.min(raw, room);
  return { raw, commission, capped: commission < raw };
}

/** Called inside the transaction that marks an invoice paid. Idempotent (one record per invoice). */
export async function recordCommission(q: Q, inv: Invoice, now = new Date()) {
  const [a] = await q.select({ partnerId: schema.accounts.partnerId }).from(schema.accounts).where(eq(schema.accounts.id, inv.accountId));
  if (!a?.partnerId) return null;
  const [p] = await q.select().from(schema.partners).where(eq(schema.partners.id, a.partnerId));
  if (!p || p.status === "suspended") return null;
  const [so] = await q
    .select({ n: sql<number>`coalesce(sum(${schema.partnerCommissions.commission}), 0)::bigint` })
    .from(schema.partnerCommissions)
    .where(and(eq(schema.partnerCommissions.partnerId, p.id), eq(schema.partnerCommissions.accountId, inv.accountId), eq(schema.partnerCommissions.status, "earned")));
  const cap = p.commissionCap ?? billingConfig.commissionCap;
  const c = commissionFor(inv.listAmount, p.commissionPercent, cap, Number(so?.n ?? 0));
  const [row] = await q
    .insert(schema.partnerCommissions)
    .values({ partnerId: p.id, accountId: inv.accountId, invoiceId: inv.id, base: inv.listAmount, percent: p.commissionPercent, commission: c.commission, capped: c.capped, markup: inv.markup, amount: c.commission + inv.markup, month: now.toISOString().slice(0, 7) })
    .onConflictDoNothing()
    .returning();
  // A lead on the partner's page that became this account is now won, with the running deal value.
  if (row) {
    await q.execute(sql`
      update partner_leads set status = 'won',
        deal_value = coalesce(deal_value, 0) + ${inv.subtotal},
        commission = coalesce(commission, 0) + ${row.amount}
      where partner_id = ${p.id} and account_id = ${inv.accountId}`);
  }
  return row ?? null;
}

export async function partnerBalance(partnerId: string) {
  const [r] = await db
    .select({
      earned: sql<number>`coalesce(sum(${schema.partnerCommissions.amount}) filter (where ${schema.partnerCommissions.status} = 'earned'), 0)::bigint`,
      available: sql<number>`coalesce(sum(${schema.partnerCommissions.amount}) filter (where ${schema.partnerCommissions.status} = 'earned' and ${schema.partnerCommissions.payoutId} is null), 0)::bigint`,
    })
    .from(schema.partnerCommissions)
    .where(eq(schema.partnerCommissions.partnerId, partnerId));
  const [p] = await db
    .select({
      requested: sql<number>`coalesce(sum(${schema.partnerPayouts.amount}) filter (where ${schema.partnerPayouts.status} in ('requested','approved')), 0)::bigint`,
      paid: sql<number>`coalesce(sum(${schema.partnerPayouts.amount}) filter (where ${schema.partnerPayouts.status} = 'paid'), 0)::bigint`,
    })
    .from(schema.partnerPayouts)
    .where(eq(schema.partnerPayouts.partnerId, partnerId));
  return { earned: Number(r?.earned ?? 0), available: Number(r?.available ?? 0), inPayout: Number(p?.requested ?? 0), paid: Number(p?.paid ?? 0) };
}

export async function earningsByMonth(partnerId: string) {
  return db
    .select({
      month: schema.partnerCommissions.month,
      commission: sql<number>`sum(${schema.partnerCommissions.commission})::bigint`,
      markup: sql<number>`sum(${schema.partnerCommissions.markup})::bigint`,
      amount: sql<number>`sum(${schema.partnerCommissions.amount})::bigint`,
      invoices: sql<number>`count(*)::int`,
    })
    .from(schema.partnerCommissions)
    .where(and(eq(schema.partnerCommissions.partnerId, partnerId), eq(schema.partnerCommissions.status, "earned")))
    .groupBy(schema.partnerCommissions.month)
    .orderBy(desc(schema.partnerCommissions.month));
}

const bankSchema = (b: { bank: string; accountNumber: string; accountName: string }) => {
  const bank = b.bank.trim().slice(0, 80);
  const accountNumber = b.accountNumber.replace(/\s/g, "");
  const accountName = b.accountName.trim().slice(0, 120);
  if (bank.length < 2 || accountName.length < 2) throw new PartnerError("Bank name and account name, please.");
  if (!/^\d{10}$/.test(accountNumber)) throw new PartnerError("A 10-digit NUBAN account number, please.");
  return { bank, accountNumber, accountName };
};

/** The partner asks to be paid everything available now. Bank details are sealed; only the last 4 digits show. */
export async function requestPayout(partnerId: string, bankInput: { bank: string; accountNumber: string; accountName: string }) {
  const bank = bankSchema(bankInput);
  return db.transaction(async (tx) => {
    const [p] = await tx.select().from(schema.partners).where(eq(schema.partners.id, partnerId)).for("update");
    if (!p || p.status !== "active") throw new PartnerError("Your partner account is not active.");
    const [pending] = await tx.select({ id: schema.partnerPayouts.id }).from(schema.partnerPayouts).where(and(eq(schema.partnerPayouts.partnerId, partnerId), sql`${schema.partnerPayouts.status} in ('requested','approved')`));
    if (pending) throw new PartnerError("You already have a payout waiting. We'll pay it before you ask again.");
    const [sum] = await tx
      .select({ n: sql<number>`coalesce(sum(${schema.partnerCommissions.amount}), 0)::bigint` })
      .from(schema.partnerCommissions)
      .where(and(eq(schema.partnerCommissions.partnerId, partnerId), eq(schema.partnerCommissions.status, "earned"), isNull(schema.partnerCommissions.payoutId)));
    const amount = Number(sum?.n ?? 0);
    if (amount < billingConfig.minPayout) throw new PartnerError(`The smallest payout is ₦${(billingConfig.minPayout / 100).toLocaleString("en-NG")}.`);
    const label = `${bank.bank} ••${bank.accountNumber.slice(-4)} (${bank.accountName})`;
    const [payout] = await tx.insert(schema.partnerPayouts).values({ partnerId, amount, bank: seal(JSON.stringify(bank)), bankLabel: label }).returning();
    await tx
      .update(schema.partnerCommissions)
      .set({ payoutId: payout.id })
      .where(and(eq(schema.partnerCommissions.partnerId, partnerId), eq(schema.partnerCommissions.status, "earned"), isNull(schema.partnerCommissions.payoutId)));
    // Remember the bank (sealed) for next time.
    await tx.update(schema.partners).set({ payout: { bank: bank.bank, accountName: bank.accountName, last4: bank.accountNumber.slice(-4), sealed: seal(bank.accountNumber) } }).where(eq(schema.partners.id, partnerId));
    return payout;
  });
}

/** Platform admin: approve, mark paid (with the bank transfer reference) or reject (the money goes back to the balance). */
export async function decidePayout(payoutId: string, decision: "approve" | "paid" | "reject", by: string, opts: { reference?: string; note?: string } = {}) {
  return db.transaction(async (tx) => {
    const [p] = await tx.select().from(schema.partnerPayouts).where(eq(schema.partnerPayouts.id, payoutId)).for("update");
    if (!p) throw new PartnerError("Payout not found");
    const now = new Date();
    if (decision === "approve") {
      if (p.status !== "requested") throw new PartnerError("Only a requested payout can be approved.");
      return (await tx.update(schema.partnerPayouts).set({ status: "approved", approvedAt: now, decidedBy: by, note: opts.note ?? p.note }).where(eq(schema.partnerPayouts.id, p.id)).returning())[0];
    }
    if (decision === "paid") {
      if (p.status !== "approved") throw new PartnerError("Approve the payout before marking it paid.");
      if (!opts.reference?.trim()) throw new PartnerError("Add the bank transfer reference.");
      return (await tx.update(schema.partnerPayouts).set({ status: "paid", paidAt: now, paidReference: opts.reference.trim().slice(0, 80), decidedBy: by }).where(eq(schema.partnerPayouts.id, p.id)).returning())[0];
    }
    if (p.status === "paid" || p.status === "rejected") throw new PartnerError("This payout is already closed.");
    await tx.update(schema.partnerCommissions).set({ payoutId: null }).where(eq(schema.partnerCommissions.payoutId, p.id));
    return (await tx.update(schema.partnerPayouts).set({ status: "rejected", decidedBy: by, note: opts.note ?? p.note }).where(eq(schema.partnerPayouts.id, p.id)).returning())[0];
  });
}

/** For the admin who pays: the full account number. */
export function payoutBank(p: { bank: string }) {
  try {
    return JSON.parse(open(p.bank) ?? "null") as { bank: string; accountNumber: string; accountName: string } | null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------- page images

export const ASSET_LIMITS = { logo: 512 * 1024, hero: 900 * 1024 } as const;
export type AssetKind = keyof typeof ASSET_LIMITS;

/**
 * Accepts PNG, JPEG, WebP by their magic bytes (never by the file name or the browser's claim) and SVG
 * only when it holds nothing active: no scripts, event handlers, external references, embedded HTML or
 * entities. Anything else is refused. Returns the content type to serve it with.
 */
export function checkImage(bytes: Buffer, kind: AssetKind): { ok: true; contentType: string } | { ok: false; error: string } {
  if (!bytes.length) return { ok: false, error: "Choose an image file." };
  if (bytes.length > ASSET_LIMITS[kind]) return { ok: false, error: `The image must be ${Math.round(ASSET_LIMITS[kind] / 1024)} KB or smaller.` };
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { ok: true, contentType: "image/png" };
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { ok: true, contentType: "image/jpeg" };
  if (bytes.subarray(0, 4).toString("latin1") === "RIFF" && bytes.subarray(8, 12).toString("latin1") === "WEBP") return { ok: true, contentType: "image/webp" };
  const text = bytes.toString("utf8").replace(/^﻿/, "").trimStart();
  if (/^(<\?xml[^>]*\?>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(text)) {
    const bad = svgProblem(text);
    return bad ? { ok: false, error: `That SVG can't be used (${bad}). Export it as PNG, or as a plain SVG.` } : { ok: true, contentType: "image/svg+xml" };
  }
  return { ok: false, error: "Use a PNG, JPEG, WebP or SVG image." };
}

export function svgProblem(svg: string) {
  const s = svg.toLowerCase();
  if (/<!doctype|<!entity/.test(s)) return "it declares entities";
  if (/<script/.test(s)) return "it contains a script";
  if (/<(foreignobject|iframe|embed|object|audio|video|use|image|a|animate|set|handler|listener)[\s/>]/.test(s)) return "it embeds other content";
  if (/\son[a-z]+\s*=/.test(s)) return "it has event handlers";
  if (/(javascript|vbscript|data)\s*:/.test(s)) return "it has active links";
  if (/(xlink:)?href\s*=/.test(s)) return "it links to other files";
  if (/@import|url\s*\(/.test(s)) return "it loads other files";
  if (/<\?(?!xml)/.test(s)) return "it has processing instructions";
  return null;
}

export async function saveAsset(partnerId: string, kind: AssetKind, bytes: Buffer) {
  const r = checkImage(bytes, kind);
  if (!r.ok) throw new PartnerError(r.error);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  await db
    .insert(schema.partnerAssets)
    .values({ partnerId, kind, contentType: r.contentType, bytes, size: bytes.length, sha256 })
    .onConflictDoUpdate({ target: [schema.partnerAssets.partnerId, schema.partnerAssets.kind], set: { contentType: r.contentType, bytes, size: bytes.length, sha256, createdAt: new Date() } });
  return { contentType: r.contentType, sha256 };
}

export async function removeAsset(partnerId: string, kind: AssetKind) {
  await db.delete(schema.partnerAssets).where(and(eq(schema.partnerAssets.partnerId, partnerId), eq(schema.partnerAssets.kind, kind)));
}

/** Which images a partner has, with a short hash for cache-busting the public URL. */
export async function assetVersions(partnerId: string) {
  const rows = await db.select({ kind: schema.partnerAssets.kind, sha256: schema.partnerAssets.sha256 }).from(schema.partnerAssets).where(eq(schema.partnerAssets.partnerId, partnerId));
  return Object.fromEntries(rows.map((r) => [r.kind, r.sha256.slice(0, 12)])) as Partial<Record<AssetKind, string>>;
}

/** Public route: the bytes for /p/<slug>/<kind>, served with headers that stop anything in them from running. */
export async function serveAsset(slug: string, kind: string) {
  if (kind !== "logo" && kind !== "hero") return new Response("Not found", { status: 404 });
  const [row] = await db
    .select({ contentType: schema.partnerAssets.contentType, bytes: schema.partnerAssets.bytes, sha256: schema.partnerAssets.sha256, status: schema.partners.status })
    .from(schema.partnerAssets)
    .innerJoin(schema.partners, eq(schema.partners.id, schema.partnerAssets.partnerId))
    .where(and(eq(schema.partners.slug, slug), eq(schema.partnerAssets.kind, kind)));
  if (!row || row.status !== "active") return new Response("Not found", { status: 404 });
  return new Response(new Uint8Array(row.bytes), {
    headers: {
      "content-type": row.contentType,
      "content-length": String(row.bytes.length),
      "cache-control": "public, max-age=300",
      etag: `"${row.sha256.slice(0, 32)}"`,
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      "content-disposition": "inline",
    },
  });
}
