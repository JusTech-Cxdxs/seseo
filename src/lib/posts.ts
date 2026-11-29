import { eq, inArray, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { adapter, contextOf } from "@/lib/channels";
import { ChannelError } from "@/lib/channels/types";
import { emit } from "@/lib/events";
import { enqueue } from "@/lib/queue";
import { notifyOwner } from "@/lib/notify";
import { formatLocal } from "@/lib/time";

/**
 * Publishes a scheduled post to each of its channels. A channel in "remind" mode (TikTok before the app
 * is audited, or any platform the owner prefers to post on by hand) gets a reminder to the owner instead,
 * with the caption ready to paste.
 */
export async function publishPost(postId: string) {
  const [post] = await db.select().from(schema.posts).where(eq(schema.posts.id, postId));
  if (!post || !["scheduled", "publishing"].includes(post.status)) return;
  await db.update(schema.posts).set({ status: "publishing" }).where(eq(schema.posts.id, post.id));
  const channels = post.channelIds.length ? await db.select().from(schema.channels).where(inArray(schema.channels.id, post.channelIds)) : [];
  const results = { ...post.results };
  const reminders: string[] = [];
  for (const ch of channels) {
    if (ch.businessId !== post.businessId) continue;
    if (results[ch.id]?.ok) continue; // already done on a previous attempt
    const a = adapter(ch.kind);
    const remind = post.mode === "remind" || (ch.config as { publishMode?: string }).publishMode === "remind" || !a.publish;
    if (remind) {
      reminders.push(a.label);
      results[ch.id] = { ok: true, externalId: "reminder" };
      continue;
    }
    // Platforms cap how often an account may post (Instagram: about 100 API posts a day). Stay well under.
    const cap = Number(process.env.DAILY_POST_LIMIT ?? 25);
    const recent = await db.execute<{ n: number }>(sql`
      select count(*)::int as n from posts
      where business_id = ${post.businessId} and id <> ${post.id} and scheduled_at > now() - interval '24 hours'
        and results->${ch.id}->>'ok' = 'true' and coalesce(results->${ch.id}->>'externalId', '') <> 'reminder'`);
    if (Number(recent.rows[0]?.n ?? 0) >= cap) {
      results[ch.id] = { ok: false, error: `Daily limit of ${cap} posts on this account reached; try again tomorrow.` };
      continue;
    }
    try {
      const r = await a.publish!(contextOf(ch), { caption: post.caption, media: post.media });
      results[ch.id] = { ok: true, externalId: r.externalId, url: r.url, ...(r.pending ? { pending: true, state: "PROCESSING", privacy: r.privacy } : {}) };
      if (r.pending) await enqueue("post.tiktok", { postId: post.id, channelId: ch.id }, { businessId: post.businessId, runAt: new Date(Date.now() + 20_000) });
    } catch (e) {
      results[ch.id] = { ok: false, error: e instanceof Error ? e.message : String(e) };
      if (e instanceof ChannelError && e.retryable) {
        await db.update(schema.posts).set({ results }).where(eq(schema.posts.id, post.id));
        throw e; // the queue retries; done channels are skipped next time
      }
    }
  }
  if (reminders.length) {
    const [biz] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, post.businessId));
    await notifyOwner(
      post.businessId,
      `Time to post on ${reminders.join(", ")}`,
      `⏰ It's time to post on ${reminders.join(", ")} (${formatLocal(new Date(), biz.timezone)}).\n\nCaption:\n${post.caption}\n\n${post.media.map((m) => m.url).join("\n")}`,
    );
  }
  const values = Object.values(results);
  const stillPending = values.some((r) => r.pending);
  const status = stillPending ? "publishing" : values.every((r) => r.ok) ? (reminders.length === values.length ? "reminder_sent" : "published") : values.some((r) => r.ok) ? "partly_published" : "failed";
  await db.update(schema.posts).set({ status, results }).where(eq(schema.posts.id, post.id));
  if (status === "published" || status === "partly_published") await emit(post.businessId, "post.published", { postId: post.id, results });
}

/** After a reminder, the owner posted it by hand: record where, so reports show it as published. */
export async function markPosted(businessId: string, postId: string, channelId: string, link?: string) {
  const [post] = await db.select().from(schema.posts).where(eq(schema.posts.id, postId));
  if (!post || post.businessId !== businessId || !post.channelIds.includes(channelId)) return null;
  const results = { ...post.results, [channelId]: { ok: true, externalId: "manual", url: link && /^https:\/\//.test(link) ? link : undefined } };
  const allDone = post.channelIds.every((id) => results[id]?.ok && results[id]?.externalId !== "reminder");
  const [u] = await db.update(schema.posts).set({ results, status: allDone ? "published" : post.status }).where(eq(schema.posts.id, postId)).returning();
  return u;
}
