/**
 * The background worker. Run as many copies as you like (docker compose --scale worker=4): each claims
 * jobs with SKIP LOCKED, so work spreads across them. Stops cleanly on SIGTERM: finishes the jobs it holds.
 *
 *   npm run worker
 */
import "./load-env";
import { hostname } from "node:os";
import { runJob, sweep } from "@/lib/jobs/handlers";
import { claim, complete, fail } from "@/lib/queue";
import { pool } from "@/db";

const id = `${hostname()}:${process.pid}`;
const CONCURRENCY = Number(process.env.WORKER_CONCURRENCY ?? 8);
const IDLE_MS = Number(process.env.WORKER_IDLE_MS ?? 500);
let stopping = false;
let running = 0;

async function loop() {
  while (!stopping) {
    const free = CONCURRENCY - running;
    if (free <= 0) {
      await sleep(50);
      continue;
    }
    let jobs: Awaited<ReturnType<typeof claim>> = [];
    try {
      jobs = await claim(id, free);
    } catch (e) {
      console.error("[worker] claim failed", e instanceof Error ? e.message : e);
      await sleep(2000);
      continue;
    }
    if (!jobs.length) {
      await sleep(IDLE_MS);
      continue;
    }
    for (const job of jobs) {
      running++;
      const t = Date.now();
      runJob(job)
        .then(() => complete(job.id))
        .then(() => console.log(`[worker] ${job.kind} ok ${Date.now() - t}ms`))
        .catch(async (e) => {
          const r = await fail(job, e).catch(() => "unknown");
          console.error(`[worker] ${job.kind} ${r}: ${e instanceof Error ? e.message : e}`);
        })
        .finally(() => running--);
    }
  }
}

async function sweeper() {
  while (!stopping) {
    try {
      await sweep();
    } catch (e) {
      console.error("[worker] sweep", e instanceof Error ? e.message : e);
    }
    await sleep(Number(process.env.SWEEP_INTERVAL_MS ?? 30_000));
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, async () => {
    if (stopping) return;
    stopping = true;
    console.log(`[worker] ${sig}: finishing ${running} job(s)`);
    const until = Date.now() + 25_000;
    while (running > 0 && Date.now() < until) await sleep(100);
    await pool.end().catch(() => {});
    process.exit(0);
  });
}

console.log(`[worker] ${id} started, concurrency ${CONCURRENCY}`);
loop();
sweeper();
