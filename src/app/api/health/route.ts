import { sql } from "drizzle-orm";
import { db } from "@/db";
import { queueStats } from "@/lib/queue";

export const dynamic = "force-dynamic";

/** For load balancers and uptime checks: 200 when the database answers. */
export async function GET(req: Request) {
  try {
    await db.execute(sql`select 1`);
    const detail = new URL(req.url).searchParams.get("detail") === "1" && req.headers.get("authorization") === `Bearer ${process.env.CRON_SECRET}`;
    return Response.json({ ok: true, ...(detail ? { queue: await queueStats() } : {}) }, { headers: { "cache-control": "no-store" } });
  } catch {
    return Response.json({ ok: false }, { status: 503 });
  }
}
