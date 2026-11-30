import { audit } from "@/lib/audit";
import { resolvePeriod, resolveScope, SECTIONS, sectionTables, tablesToCsv, type SectionKey } from "@/lib/analytics";
import { currentWorkspace } from "@/lib/auth";
import { can } from "@/lib/permissions";

export const dynamic = "force-dynamic";

/** CSV of every table in one Performance section: /app/performance/export?section=money&period=30[&scope=all]. */
export async function GET(req: Request) {
  const ws = await currentWorkspace();
  if (!ws?.business || !ws.account) return new Response("Please sign in.", { status: 401 });
  if (!can(ws.role, "brief.read")) return new Response("Your role does not allow this.", { status: 403 });
  const sp = new URL(req.url).searchParams;
  const section = sp.get("section") ?? "";
  if (!(SECTIONS as readonly string[]).includes(section)) return new Response(`Unknown section. Use one of: ${SECTIONS.join(", ")}.`, { status: 400 });
  const period = resolvePeriod({ period: sp.get("period") ?? undefined, from: sp.get("from") ?? undefined, to: sp.get("to") ?? undefined }, ws.business.timezone);
  const { scope, all } = await resolveScope(ws as Parameters<typeof resolveScope>[0], sp.get("scope") === "all");
  const tables = await sectionTables(section as SectionKey, scope, period);
  await audit({ accountId: ws.account.id, businessId: ws.business.id, actor: ws.user.id, action: "performance.export", detail: { section, from: period.from, to: period.to, businesses: scope.businessIds.length } });
  const name = `${all ? "all-businesses" : ws.business.slug}-performance-${section}-${period.from}-to-${period.to}.csv`;
  return new Response(tablesToCsv(tables, scope.currency), {
    headers: { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${name}"`, "cache-control": "no-store" },
  });
}
