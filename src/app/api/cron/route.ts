import { safeEqual } from "@/lib/channels/signature";
import { env } from "@/lib/env";
import { runJob, sweep } from "@/lib/jobs/handlers";
import { claim, complete, fail } from "@/lib/queue";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * For serverless hosting with no long-running worker (Vercel Cron every minute): housekeeping, then as
 * many queued jobs as fit in ~45 seconds. On servers, run `npm run worker` instead.
 */
export async function GET(req: Request) {
  const auth = req.headers.get("authorization") ?? "";
  if (!env.cronSecret || !safeEqual(auth, `Bearer ${env.cronSecret}`)) return new Response("Unauthorized", { status: 401 });
  await sweep();
  const until = Date.now() + 45_000;
  let done = 0;
  while (Date.now() < until) {
    const jobs = await claim(`cron:${process.pid}`, 5);
    if (!jobs.length) break;
    await Promise.all(
      jobs.map((j) =>
        runJob(j)
          .then(() => complete(j.id))
          .then(() => done++)
          .catch((e) => fail(j, e)),
      ),
    );
  }
  return Response.json({ ok: true, done });
}
