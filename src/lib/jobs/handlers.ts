import { eq, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { runAgent } from "@/lib/agent/engine";
import { sendConversion } from "@/lib/ads";
import { buildBrief, combinedBrief, dueBriefGroups, type BriefFigures } from "@/lib/brief";
import { parseMeta } from "@/lib/channels/meta";
import { parseEmail, parseTelegram } from "@/lib/channels/others";
import { handlePublishWebhook, parseTikTok } from "@/lib/channels/tiktok";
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
      if (ev.source === "tiktok" && (await handlePublishWebhook(ev.body))) {
        await db.update(schema.webhookEvents).set({ processed: true }).where(eq(schema.webhookEvents.id, ev.id));
        return;
      }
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
      // One brief per business, delivered as one message per recipient.
      const ids = Array.isArray(p.businessIds) ? (p.businessIds as string[]) : [String(p.businessId)];
      const parts = [];
      for (const id of ids) {
        const brief = await buildBrief(id);
        const [b] = await db.select({ name: schema.businesses.name }).from(schema.businesses).where(eq(schema.businesses.id, id));
        parts.push({ id: brief.id, name: b.name, figures: brief.figures as BriefFigures, narrative: brief.narrative, day: brief.day });
      }
      const text = combinedBrief(parts);
      const { env } = await import("@/lib/env");
      const sent = await notifyOwner(ids[0], `Your money brief for ${parts[0].day}`, text, { link: `${env.appUrl}/app/brief` });
      for (const part of parts) await db.update(schema.briefs).set({ deliveredTo: sent }).where(eq(schema.briefs.id, part.id));
      const { alertTeam } = await import("@/lib/notify");
      for (const [i, part] of parts.entries()) await alertTeam(ids[i], "brief", { body: part.narrative.split(/\n+/)[0]?.slice(0, 160), dedupe: `brief:${part.id}` });
      return;
    }
    case "webhook.deliver":
      await deliverWebhook(String(p.endpointId), p.event as Record<string, unknown>);
      return;
    case "conversion.send":
      await sendConversion(String(p.orderId));
      return;
    case "ads.sync": {
      const { syncAds } = await import("@/lib/meta-ads/insights");
      await syncAds(String(p.businessId));
      return;
    }
    case "ads.audience": {
      const { refreshAudience } = await import("@/lib/meta-ads/audiences");
      await refreshAudience(String(p.audienceId));
      return;
    }
    case "post.tiktok": {
      // Follow a TikTok post until TikTok has published it (about every 30 s, for up to 30 minutes).
      const { followTikTokPost, applyPublishResult } = await import("@/lib/channels/tiktok");
      const done = await followTikTokPost(String(p.postId), String(p.channelId));
      const tries = Number(p.tries ?? 0);
      if (!done && tries < 60) {
        await enqueue("post.tiktok", { ...p, tries: tries + 1 }, { businessId: job.businessId, runAt: new Date(Date.now() + 30_000) });
      } else if (!done) {
        await applyPublishResult(String(p.postId), String(p.channelId), { ok: false, state: "TIMEOUT", error: "TikTok did not confirm the post within 30 minutes. Check the TikTok app." });
      }
      return;
    }
    case "booking.notify": {
      const { notifyBooking } = await import("@/lib/bookings");
      await notifyBooking(String(p.bookingId), p.event as "created");
      return;
    }
    case "contact.summarize": {
      const { summarizeContact } = await import("@/lib/memory");
      await summarizeContact(String(p.contactId));
      return;
    }
    case "contact.enrich":
      await enrichContact(String(p.contactId), String(p.channelId), String(p.handle));
      return;
    case "push.send": {
      const { deliverAlert, isPushType } = await import("@/lib/push");
      if (!isPushType(String(p.type))) return;
      await deliverAlert({ ...(p as Omit<Parameters<typeof deliverAlert>[0], "businessId" | "type">), businessId: String(p.businessId ?? job.businessId), type: String(p.type) as Parameters<typeof deliverAlert>[0]["type"] });
      return;
    }
    case "collections.run": {
      const { runCollections } = await import("@/lib/payments/collections");
      await runCollections(String(p.businessId));
      return;
    }
    case "autodebit.charge": {
      const { chargeInstalment } = await import("@/lib/payments/collections");
      await chargeInstalment({ orderId: String(p.orderId), idx: Number(p.idx), due: String(p.due), attempt: Number(p.attempt) || 1 });
      return;
    }
    case "sweep":
      await sweep();
      return;
    case "linkedin.sync": {
      const { syncLinkedInComments } = await import("@/lib/channels/linkedin-sync");
      await syncLinkedInComments(String(p.channelId));
      return;
    }
    case "linkedin.leads": {
      const { syncLinkedInLeads } = await import("@/lib/channels/linkedin-sync");
      await syncLinkedInLeads(String(p.channelId), { leadId: p.leadId ? String(p.leadId) : undefined });
      return;
    }
    case "linkedin.stats": {
      const { syncLinkedInStats } = await import("@/lib/channels/linkedin-sync");
      await syncLinkedInStats(String(p.channelId));
      return;
    }
    case "broadcast.dispatch": {
      const { dispatchBroadcast } = await import("@/lib/broadcasts");
      await dispatchBroadcast(String(p.broadcastId));
      return;
    }
    case "broadcast.batch": {
      const { runBatch } = await import("@/lib/broadcasts");
      await runBatch(String(p.broadcastId), Number(p.batch ?? 0));
      return;
    }
    case "voice.transcribe": {
      const { transcribeMessage } = await import("@/lib/voice");
      await transcribeMessage(String(p.messageId));
      return;
    }
    case "billing.sweep": {
      // Platform billing: renewals, saved-card charges, instalment reminders, grace and read-only, usage notices.
      const { billingSweep } = await import("@/lib/billing/core");
      await billingSweep();
      return;
    }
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
  for (const ids of await dueBriefGroups()) {
    await enqueue("brief.build", { businessIds: ids }, { businessId: ids[0], dedupeKey: `brief:${ids.join(",")}:${new Date().toISOString().slice(0, 13)}` });
    for (const id of ids) await planBirthdays(id);
  }
  await escalateWaiting();
  const { dueCollectionRuns } = await import("@/lib/payments/collections");
  for (const r of await dueCollectionRuns()) await enqueue("collections.run", { businessId: r.businessId }, { businessId: r.businessId, dedupeKey: `collect:${r.businessId}:${r.day}` });
  if (Math.random() < 0.02) await prune();
  // LinkedIn: comments every 10 minutes, lead forms every 15, Page analytics daily.
  const { planLinkedInJobs } = await import("@/lib/channels/linkedin-sync");
  await planLinkedInJobs();

  // feat/broadcast: due broadcasts, and fresher figures for recent ones.
  const { sweepBroadcasts } = await import("@/lib/broadcasts");
  await sweepBroadcasts();

  // Ads: results every 3 hours per business; the buyers audience once a week.
  const { businessesToSync } = await import("@/lib/ads");
  for (const b of await businessesToSync()) await enqueue("ads.sync", { businessId: b }, { businessId: b, dedupeKey: `ads.sync:${b}` });
  const { staleBuyerAudiences } = await import("@/lib/meta-ads/audiences");
  for (const a of await staleBuyerAudiences()) await enqueue("ads.audience", { audienceId: a.id }, { businessId: a.businessId, dedupeKey: `ads.audience:${a.id}` });

  // Platform billing every 5 minutes (one job per slot, whichever worker sweeps first).
  const now = new Date();
  if (now.getUTCMinutes() % 5 === 0) await enqueue("billing.sweep", {}, { dedupeKey: `billing:${now.toISOString().slice(0, 16)}` });
}
