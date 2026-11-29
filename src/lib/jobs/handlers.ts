import { eq, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { runAgent } from "@/lib/agent/engine";
import { sendConversion } from "@/lib/ads";
import { buildBrief, businessesDueForBrief } from "@/lib/brief";
import { parseMeta } from "@/lib/channels/meta";
import { parseEmail, parseTelegram, parseTikTok } from "@/lib/channels/others";
import type { InboundEvent } from "@/lib/channels/types";
import { deliver, enrichContact, escalateWaiting, handleInbound } from "@/lib/conversations";
import { dueFollowUps, planBirthdays, runFollowUp } from "@/lib/followups";
import { notifyOwner } from "@/lib/notify";
import { publishPost } from "@/lib/posts";
import { enqueue, prune, reap, type ClaimedJob } from "@/lib/queue";
import { deliverWebhook } from "@/lib/webhooks-out";

/** What each job kind does. Handlers must be safe to run twice (a job can be retried after a crash). */
export async function runJob(job: ClaimedJob) {
  const p = job.payload as Record<string, unknown>;
  switch (job.kind) {
    case "inbound.process": {
      // Raw webhook stored by the web server; parsed and stored here.
      const [ev] = await db.select().from(schema.webhookEvents).where(eq(schema.webhookEvents.id, String(p.webhookEventId)));
      if (!ev || ev.processed) return;
      const events = parse(ev.source, ev.body, p);
      for (const e of events) await handleInbound(e);
      await db.update(schema.webhookEvents).set({ processed: true }).where(eq(schema.webhookEvents.id, ev.id));
      return;
    }
    case "agent.reply":
      await runAgent(String(p.conversationId), { commentId: p.commentId ? String(p.commentId) : undefined });
      return;
    case "message.send":
      await deliver(String(p.messageId));
      return;
    case "followup.run":
      await runFollowUp(String(p.followUpId));
      return;
    case "post.publish":
      await publishPost(String(p.postId));
      return;
    case "brief.build": {
      const brief = await buildBrief(String(p.businessId));
      const sent = await notifyOwner(String(p.businessId), `Your money brief for ${brief.day}`, brief.narrative);
      await db.update(schema.briefs).set({ deliveredTo: sent }).where(eq(schema.briefs.id, brief.id));
      return;
    }
    case "webhook.deliver":
      await deliverWebhook(String(p.endpointId), p.event as Record<string, unknown>);
      return;
    case "conversion.send":
      await sendConversion(String(p.orderId));
      return;
    case "contact.summarize": {
      const { summarizeContact } = await import("@/lib/memory");
      await summarizeContact(String(p.contactId));
      return;
    }
    case "contact.enrich":
      await enrichContact(String(p.contactId), String(p.channelId), String(p.handle));
      return;
    case "sweep":
      await sweep();
      return;
    default:
      throw new Error(`No handler for ${job.kind}`);
  }
}

export function parse(source: string, body: unknown, p: Record<string, unknown> = {}): InboundEvent[] {
  if (source === "meta") return parseMeta(body);
  if (source === "tiktok") return parseTikTok(body);
  if (source === "email") return parseEmail(body);
  if (source === "telegram") return parseTelegram(body, String(p.channelExternalId ?? ""));
  return [];
}

/**
 * The minute-by-minute housekeeping: due follow-ups, due posts, morning briefs, birthdays, stale locks.
 * Runs from the worker's timer, or from /api/cron on serverless hosting.
 */
export async function sweep() {
  await reap();
  for (const f of await dueFollowUps()) await enqueue("followup.run", { followUpId: f.id }, { businessId: f.businessId, dedupeKey: `fu:${f.id}` });
  const posts = await db.execute<{ id: string; business_id: string }>(sql`select id, business_id from posts where status = 'scheduled' and scheduled_at <= now() limit 100`);
  for (const r of posts.rows) await enqueue("post.publish", { postId: r.id }, { businessId: r.business_id, dedupeKey: `post:${r.id}` });
  for (const id of await businessesDueForBrief()) {
    await enqueue("brief.build", { businessId: id }, { businessId: id, dedupeKey: `brief:${id}:${new Date().toISOString().slice(0, 13)}` });
    await planBirthdays(id);
  }
  await escalateWaiting();
  if (Math.random() < 0.02) await prune();
}
