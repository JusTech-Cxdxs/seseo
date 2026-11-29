import { and, eq, gte, isNull, sql, type SQL } from "drizzle-orm";
import { db, schema } from "@/db";

export type SegmentRule = { stage?: string[]; tags?: string[]; minValue?: number; lastSeenDays?: number; factLabel?: string; consentOnly?: boolean; birthdayMonth?: number };

export function segmentWhere(businessId: string, rule: SegmentRule) {
  const c = schema.contacts;
  const parts: SQL[] = [eq(c.businessId, businessId), isNull(c.deletedAt), isNull(c.mergedInto)];
  if (rule.stage?.length) parts.push(sql`${c.stage} in (${sql.join(rule.stage.map((s) => sql`${s}`), sql`, `)})`);
  if (rule.tags?.length) parts.push(sql`${c.tags} ?| array[${sql.join(rule.tags.map((t) => sql`${t}`), sql`, `)}]`);
  if (rule.minValue) parts.push(gte(c.lifetimeValue, rule.minValue));
  if (rule.lastSeenDays) parts.push(sql`${c.lastSeenAt} >= now() - make_interval(days => ${rule.lastSeenDays})`);
  if (rule.consentOnly) parts.push(eq(c.marketingConsent, true));
  if (rule.birthdayMonth) parts.push(sql`extract(month from ${c.birthday}) = ${rule.birthdayMonth}`);
  if (rule.factLabel) parts.push(sql`exists (select 1 from contact_facts f where f.contact_id = ${c.id} and f.label ilike ${`%${rule.factLabel}%`})`);
  return and(...parts);
}

export async function segmentContacts(businessId: string, segmentId: string) {
  const [s] = await db.select().from(schema.segments).where(and(eq(schema.segments.id, segmentId), eq(schema.segments.businessId, businessId)));
  if (!s) return [];
  return db.select().from(schema.contacts).where(segmentWhere(businessId, s.rule as SegmentRule)).limit(50_000);
}
