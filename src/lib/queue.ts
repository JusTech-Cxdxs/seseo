import { sql } from "drizzle-orm";
import { db, schema } from "@/db";

/**
 * A durable work queue in PostgreSQL. No Redis needed to start; it handles thousands of jobs a minute
 * on one database, and any number of workers can run side by side:
 *
 * - claim() takes ready rows with FOR UPDATE SKIP LOCKED, so two workers never take the same job.
 * - Jobs that share a lockKey (one conversation) run one at a time, in order, so replies never cross.
 * - A failed job is retried with exponential backoff and jitter, then marked dead for a person to look at.
 * - A worker that dies mid-job leaves a stale lock; reap() puts those jobs back after the lease runs out.
 */

export type JobKind =
  | "inbound.process"
  | "agent.reply"
  | "message.send"
  | "followup.run"
  | "post.publish"
  | "brief.build"
  | "webhook.deliver"
  | "ads.sync"
  | "conversion.send"
  | "contact.enrich"
  | "contact.summarize"
  | "booking.notify"
  | "post.tiktok"
  | "linkedin.sync"
  | "linkedin.leads"
  | "linkedin.stats"
  | "broadcast.dispatch"
  | "broadcast.batch"
  | "voice.transcribe"
  | "ads.audience"
  | "sweep"
  | "billing.sweep"
  | "push.send"
  | "collections.run"
  | "autodebit.charge";

export type EnqueueOpts = {
  businessId?: string | null;
  lockKey?: string | null;
  dedupeKey?: string | null;
  runAt?: Date;
  maxAttempts?: number;
};

export async function enqueue(kind: JobKind, payload: Record<string, unknown>, opts: EnqueueOpts = {}) {
  const rows = await db
    .insert(schema.jobs)
    .values({
      kind,
      payload,
      businessId: opts.businessId ?? null,
      lockKey: opts.lockKey ?? null,
      dedupeKey: opts.dedupeKey ?? null,
      runAt: opts.runAt ?? new Date(),
      maxAttempts: opts.maxAttempts ?? 5,
    })
    .onConflictDoNothing()
    .returning({ id: schema.jobs.id });
  return rows[0]?.id ?? null;
}

export type ClaimedJob = typeof schema.jobs.$inferSelect;

export const LEASE_SECONDS = 120;

/**
 * Claims up to `limit` ready jobs for this worker. A job is skipped while another job with the same
 * lockKey is running, or while an older queued job with that key is still waiting (keeps order).
 */
export async function claim(workerId: string, limit = 10, kinds?: JobKind[]): Promise<ClaimedJob[]> {
  const kindFilter = kinds?.length ? sql`and j.kind in (${sql.join(kinds.map((k) => sql`${k}`), sql`, `)})` : sql``;
  const r = await db.execute<ClaimedJob & Record<string, unknown>>(sql`
    with ready as (
      select j.id from jobs j
      where j.status = 'queued' and j.run_at <= now() ${kindFilter}
        and (j.lock_key is null or not exists (
          select 1 from jobs r where r.lock_key = j.lock_key and r.id <> j.id
            and (r.status = 'running' or (r.status = 'queued' and r.created_at < j.created_at and r.run_at <= now()))
        ))
      order by j.run_at
      limit ${limit}
      for update skip locked
    )
    update jobs set status = 'running', locked_by = ${workerId}, locked_at = now(), attempts = jobs.attempts + 1
    from ready where jobs.id = ready.id
    returning jobs.*`);
  return r.rows.map(camel) as ClaimedJob[];
}

export async function complete(id: string) {
  await db.execute(sql`update jobs set status = 'done', finished_at = now(), locked_by = null where id = ${id}`);
}

/** Backoff: 15s, 1m, 4m, 16m, ... capped at 6h, with ±20% jitter so retries don't stampede. */
export function backoffSeconds(attempt: number, rand = Math.random()) {
  const base = Math.min(15 * 4 ** Math.max(0, attempt - 1), 6 * 3600);
  return Math.round(base * (0.8 + rand * 0.4));
}

export async function fail(job: Pick<ClaimedJob, "id" | "attempts" | "maxAttempts">, error: unknown, opts: { retry?: boolean } = {}) {
  const message = String(error instanceof Error ? error.message : error).slice(0, 2000);
  const dead = opts.retry === false || job.attempts >= job.maxAttempts;
  const delay = backoffSeconds(job.attempts);
  await db.execute(sql`
    update jobs set
      status = ${dead ? "dead" : "queued"},
      last_error = ${message},
      locked_by = null,
      run_at = case when ${dead} then run_at else now() + make_interval(secs => ${delay}) end,
      finished_at = case when ${dead} then now() else null end
    where id = ${job.id}`);
  return dead ? "dead" : "retry";
}

/** Jobs whose worker vanished go back to the queue. */
export async function reap() {
  const r = await db.execute(sql`
    update jobs set status = 'queued', locked_by = null
    where status = 'running' and locked_at < now() - make_interval(secs => ${LEASE_SECONDS})
    returning id`);
  return r.rows.length;
}

/** Keeps the table small: finished jobs go after 7 days, dead ones after 30. */
export async function prune() {
  await db.execute(sql`delete from jobs where (status = 'done' and finished_at < now() - interval '7 days') or (status = 'dead' and finished_at < now() - interval '30 days')`);
  await db.execute(sql`delete from webhook_events where created_at < now() - interval '14 days'`);
  await db.execute(sql`delete from realtime_events where created_at < now() - interval '1 day'`);
}

export async function queueStats() {
  const r = await db.execute<{ status: string; n: number }>(sql`select status, count(*)::int as n from jobs group by status`);
  return Object.fromEntries(r.rows.map((x) => [x.status, Number(x.n)])) as Record<string, number>;
}

function camel(row: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) out[k.replace(/_([a-z])/g, (_, c) => c.toUpperCase())] = v;
  return out;
}
