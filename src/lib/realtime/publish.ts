import { sql } from "drizzle-orm";
import { db } from "@/db";
import { compact, REALTIME_CHANNEL, type RealtimeType } from "./events";

/**
 * Announces a change to everyone watching this business: stored in realtime_events (so a reconnecting
 * browser can catch up by Last-Event-ID) and sent with pg_notify in the same statement, so every web
 * replica's listener hears it. Never throws: a live-update hiccup must not stop a message being stored
 * or sent; the dashboard falls back to polling.
 */
export async function publish(businessId: string, type: RealtimeType, data: Record<string, unknown> = {}) {
  try {
    const payload = compact(data);
    const r = await db.execute<{ id: number }>(sql`
      with e as (
        insert into realtime_events (business_id, type, data) values (${businessId}, ${type}, ${JSON.stringify(payload)}::jsonb)
        returning id, business_id, type, data, created_at
      )
      select e.id, pg_notify(${REALTIME_CHANNEL}, json_build_object('id', e.id, 'b', e.business_id, 'type', e.type, 'data', e.data, 'at', e.created_at)::text)
      from e`);
    return Number(r.rows[0]?.id ?? 0) || null;
  } catch (e) {
    console.error("[realtime] publish", type, e instanceof Error ? e.message : e);
    return null;
  }
}

/** Events since `afterId` for one business, oldest first, for a browser that reconnects. */
export async function eventsSince(businessId: string, afterId: number, limit = 500) {
  const r = await db.execute<{ id: string | number; business_id: string; type: string; data: Record<string, unknown>; created_at: Date | string }>(sql`
    select id, business_id, type, data, created_at from realtime_events
    where business_id = ${businessId} and id > ${afterId}
    order by id limit ${limit}`);
  return r.rows.map((x) => ({ id: Number(x.id), b: x.business_id, type: x.type as RealtimeType, data: x.data, at: new Date(x.created_at).toISOString() }));
}

/** Housekeeping: live events are only needed for reconnects, so a day is plenty. */
export async function pruneRealtime() {
  await db.execute(sql`delete from realtime_events where created_at < now() - interval '1 day'`);
}
