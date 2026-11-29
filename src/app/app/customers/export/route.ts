import { and, desc, eq, isNull, sql, type SQL } from "drizzle-orm";
import { db, schema } from "@/db";
import { audit } from "@/lib/audit";
import { currentWorkspace } from "@/lib/auth";
import { can } from "@/lib/permissions";

export const dynamic = "force-dynamic";

const STAGES = ["lead", "prospect", "customer", "vip", "lost"];

/** Spreadsheet cells starting with = + - @ run as formulas in Excel; prefix them so they stay text. */
function cell(v: unknown) {
  let s = v === null || v === undefined ? "" : String(v);
  if (/^[=+\-@\t\r]/.test(s) && !/^\+\d{8,15}$/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export async function GET(req: Request) {
  const ws = await currentWorkspace();
  if (!ws?.business || !ws.account) return new Response("Please sign in.", { status: 401 });
  if (!can(ws.role, "customers.export")) return new Response("Your role does not allow exporting customers.", { status: 403 });

  const sp = new URL(req.url).searchParams;
  const c = schema.contacts;
  const where: SQL[] = [eq(c.businessId, ws.business.id), isNull(c.deletedAt), isNull(c.mergedInto)];
  const q = sp.get("q")?.trim().slice(0, 100);
  if (q) {
    const like = `%${q.replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
    const digits = q.replace(/\D/g, "");
    where.push(sql`(${c.name} ilike ${like} or ${c.email} ilike ${like}${digits.length >= 4 ? sql` or ${c.phone} like ${`%${digits.replace(/^0/, "")}%`}` : sql``})`);
  }
  const stage = sp.get("stage");
  if (stage && STAGES.includes(stage)) where.push(eq(c.stage, stage));
  const tag = sp.get("tag");
  if (tag) where.push(sql`${c.tags} ? ${tag.toLowerCase()}`);
  const channel = sp.get("channel");
  if (channel) {
    where.push(sql`(exists (select 1 from contact_identities ci where ci.contact_id = ${c.id} and ci.channel_kind = ${channel})
      or exists (select 1 from conversations cv join channels ch on ch.id = cv.channel_id where cv.contact_id = ${c.id} and ch.kind = ${channel}))`);
  }
  const consent = sp.get("consent");
  if (consent === "yes") where.push(eq(c.marketingConsent, true));
  if (consent === "no") where.push(eq(c.marketingConsent, false));
  if (consent === "unknown") where.push(isNull(c.marketingConsent));

  const rows = await db.select().from(c).where(and(...where)).orderBy(desc(c.createdAt)).limit(50_000);
  const header = ["name", "phone", "email", "city", "birthday", "stage", "tags", "lifetime_value", "currency", "marketing_consent", "last_seen", "created"];
  const lines = [header.join(",")];
  for (const r of rows) {
    lines.push(
      [
        r.name,
        r.phone,
        r.email,
        r.city,
        r.birthday?.replace(/^1900-/, ""),
        r.stage,
        r.tags.join("; "),
        (r.lifetimeValue / 100).toFixed(2),
        ws.business.currency,
        r.marketingConsent === null ? "not asked" : r.marketingConsent ? "yes" : "no",
        r.lastSeenAt?.toISOString(),
        r.createdAt.toISOString(),
      ]
        .map(cell)
        .join(","),
    );
  }
  await audit({ accountId: ws.account.id, businessId: ws.business.id, actor: ws.user.id, action: "customers.export", detail: { rows: rows.length, filters: Object.fromEntries(sp) } });
  const name = `${ws.business.slug}-customers-${new Date().toISOString().slice(0, 10)}.csv`;
  return new Response("﻿" + lines.join("\r\n") + "\r\n", {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${name}"`,
      "cache-control": "no-store",
    },
  });
}
