import { and, eq, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { env } from "@/lib/env";
import { open, seal } from "@/lib/secret-box";
import { platformFetch } from "./http";
import type { ChannelAdapter, ChannelContext, InboundEvent } from "./types";
import { ChannelError } from "./types";

/**
 * TikTok through its official Content Posting API (Login Kit + video.publish scope).
 *
 * - Accounts connect with "Continue with TikTok" (OAuth). Access tokens last 24 hours and are refreshed
 *   automatically with the refresh token (valid about a year).
 * - Before every post the account's creator info is read: TikTok requires posting with one of the privacy
 *   levels it offers that account. Until TikTok audits the app, only SELF_ONLY (private) is allowed, so
 *   channels default to "remind" mode (DECISIONS.md #12).
 * - Publishing is asynchronous: TikTok downloads the file, then publishes. Seseo follows the status with
 *   the status endpoint and TikTok's webhooks.
 * - Direct messages and comment replies use TikTok's Business Messaging API, which is partner-only and not
 *   available in every country; they are wired but marked beta.
 */

const OPEN = "https://open.tiktokapis.com";
type Obj = Record<string, unknown>;
const o = (v: unknown): Obj => (v && typeof v === "object" ? (v as Obj) : {});
const s = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");

export const TIKTOK_SCOPES = ["user.info.basic", "video.publish", "video.upload"];

export function tiktokApp(e: Record<string, string | undefined> = process.env) {
  return { clientKey: (e.TIKTOK_CLIENT_KEY ?? "").trim(), clientSecret: (e.TIKTOK_CLIENT_SECRET ?? "").trim() };
}

export const tiktokRedirectUri = () => `${env.appUrl}/api/oauth/tiktok/callback`;

export function authorizeUrl(state: string) {
  const q = new URLSearchParams({ client_key: tiktokApp().clientKey, scope: TIKTOK_SCOPES.join(","), response_type: "code", redirect_uri: tiktokRedirectUri(), state });
  return `https://www.tiktok.com/v2/auth/authorize/?${q}`;
}

type TokenResponse = { access_token?: string; refresh_token?: string; expires_in?: number; refresh_expires_in?: number; open_id?: string; scope?: string; error?: string; error_description?: string };

function tokens(r: TokenResponse) {
  if (!r.access_token) throw new ChannelError(`TikTok refused the sign-in: ${r.error_description ?? r.error ?? "no token returned"}`, false, "oauth");
  const now = Date.now();
  return {
    accessToken: r.access_token,
    refreshToken: r.refresh_token ?? "",
    expiresAt: String(now + (r.expires_in ?? 86400) * 1000),
    refreshExpiresAt: String(now + (r.refresh_expires_in ?? 31_536_000) * 1000),
    openId: r.open_id ?? "",
    scope: r.scope ?? "",
  };
}

export async function exchangeCode(code: string) {
  const { clientKey, clientSecret } = tiktokApp();
  const r = await platformFetch<TokenResponse>(`${OPEN}/v2/oauth/token/`, {
    form: true,
    body: { client_key: clientKey, client_secret: clientSecret, code, grant_type: "authorization_code", redirect_uri: tiktokRedirectUri() },
  });
  return tokens(r);
}

/** A valid access token for the channel, refreshed (and saved) when it is about to expire. */
export async function accessToken(ctx: ChannelContext): Promise<string> {
  const exp = Number(ctx.secrets.expiresAt ?? 0);
  if (ctx.secrets.accessToken && (!exp || exp - Date.now() > 5 * 60_000)) return ctx.secrets.accessToken;
  if (!ctx.secrets.refreshToken) {
    if (env.deliveryMode === "dry-run") return ctx.secrets.accessToken ?? "dry";
    throw new ChannelError("TikTok sign-in has expired. Reconnect TikTok under Channels.", false, "expired");
  }
  const { clientKey, clientSecret } = tiktokApp();
  const r = await platformFetch<TokenResponse>(`${OPEN}/v2/oauth/token/`, {
    form: true,
    body: { client_key: clientKey, client_secret: clientSecret, grant_type: "refresh_token", refresh_token: ctx.secrets.refreshToken },
  });
  if (env.deliveryMode === "dry-run" && !r.access_token) return ctx.secrets.accessToken ?? "dry";
  const t = tokens(r);
  const next = { ...ctx.secrets, ...t, openId: t.openId || ctx.secrets.openId || ctx.externalId };
  await db.update(schema.channels).set({ secrets: seal(JSON.stringify(next)), status: "active", lastError: null }).where(eq(schema.channels.id, ctx.id));
  ctx.secrets = next;
  return t.accessToken;
}

const bearer = async (ctx: ChannelContext) => ({ authorization: `Bearer ${await accessToken(ctx)}`, "content-type": "application/json; charset=UTF-8" });

export type CreatorInfo = { username: string; nickname: string; privacyOptions: string[]; commentDisabled: boolean; duetDisabled: boolean; stitchDisabled: boolean; maxVideoSeconds: number };

export async function creatorInfo(ctx: ChannelContext): Promise<CreatorInfo> {
  const r = await platformFetch<{ data?: Obj; error?: { code?: string; message?: string } }>(`${OPEN}/v2/post/publish/creator_info/query/`, { body: {}, headers: await bearer(ctx) });
  if (r.error?.code && r.error.code !== "ok") {
    // spam_risk_too_many_posts, reached_active_user_cap...: TikTok says no for now.
    throw new ChannelError(`TikTok won't accept a post right now: ${r.error.message ?? r.error.code}`, r.error.code.includes("too_many") || r.error.code.includes("cap"), r.error.code);
  }
  const d = o(r.data);
  const options = Array.isArray(d.privacy_level_options) ? (d.privacy_level_options as string[]) : ["SELF_ONLY"];
  return {
    username: s(d.creator_username),
    nickname: s(d.creator_nickname),
    privacyOptions: options.length ? options : ["SELF_ONLY"],
    commentDisabled: d.comment_disabled === true,
    duetDisabled: d.duet_disabled === true,
    stitchDisabled: d.stitch_disabled === true,
    maxVideoSeconds: Number(d.max_video_post_duration_sec ?? 600),
  };
}

/** The most public privacy level this account allows, unless the business chose a stricter one. */
export function choosePrivacy(options: string[], wanted?: string) {
  if (wanted && options.includes(wanted)) return wanted;
  for (const p of ["PUBLIC_TO_EVERYONE", "MUTUAL_FOLLOW_FRIENDS", "FOLLOWER_OF_CREATOR", "SELF_ONLY"]) if (options.includes(p)) return p;
  return options[0] ?? "SELF_ONLY";
}

export const tiktok: ChannelAdapter = {
  kind: "tiktok",
  label: "TikTok",
  windowHours: 48,
  capabilities: { dm: true, comments: true, publish: true, templates: false, buttons: false },
  /** Beta: TikTok Business Messaging (partner access). */
  async send(ctx, to, msg) {
    const r = await platformFetch<{ data?: { message_id?: string } }>("https://business-api.tiktok.com/open_api/v1.3/business/message/send/", {
      body: { business_id: ctx.config.businessId ?? ctx.externalId, recipient_type: "CONVERSATION", recipient: to, message_type: "TEXT", text: { body: msg.text.slice(0, 1000) } },
      headers: { "Access-Token": ctx.secrets.businessToken ?? ctx.secrets.accessToken ?? "" },
    });
    return { externalId: r.data?.message_id ?? "" };
  },
  /** Beta: TikTok Business API comment replies. */
  async replyToComment(ctx, commentId, text) {
    const r = await platformFetch<{ data?: { comment_id?: string } }>("https://business-api.tiktok.com/open_api/v1.3/business/comment/reply/create/", {
      body: { business_id: ctx.config.businessId ?? ctx.externalId, comment_id: commentId, text: text.slice(0, 150) },
      headers: { "Access-Token": ctx.secrets.businessToken ?? ctx.secrets.accessToken ?? "" },
    });
    return { externalId: r.data?.comment_id ?? "" };
  },
  async publish(ctx, post) {
    const info = await creatorInfo(ctx);
    const privacy = choosePrivacy(info.privacyOptions, typeof ctx.config.privacyLevel === "string" ? ctx.config.privacyLevel : undefined);
    const video = post.media.find((m) => m.type === "video");
    const photos = post.media.filter((m) => m.type === "image").slice(0, 35);
    let publishId = "";
    if (video) {
      const r = await platformFetch<{ data?: { publish_id?: string }; error?: { code?: string; message?: string } }>(`${OPEN}/v2/post/publish/video/init/`, {
        body: {
          post_info: { title: post.caption.slice(0, 2200), privacy_level: privacy, disable_comment: info.commentDisabled, disable_duet: info.duetDisabled, disable_stitch: info.stitchDisabled },
          source_info: { source: "PULL_FROM_URL", video_url: video.url },
        },
        headers: await bearer(ctx),
      });
      if (r.error?.code && r.error.code !== "ok") throw new ChannelError(`TikTok refused the video: ${r.error.message ?? r.error.code}`, false, r.error.code);
      publishId = r.data?.publish_id ?? "";
    } else if (photos.length) {
      const r = await platformFetch<{ data?: { publish_id?: string }; error?: { code?: string; message?: string } }>(`${OPEN}/v2/post/publish/content/init/`, {
        body: {
          post_info: { title: post.caption.split("\n")[0].slice(0, 90), description: post.caption.slice(0, 4000), privacy_level: privacy, disable_comment: info.commentDisabled, auto_add_music: true },
          source_info: { source: "PULL_FROM_URL", photo_cover_index: 0, photo_images: photos.map((p) => p.url) },
          post_mode: "DIRECT_POST",
          media_type: "PHOTO",
        },
        headers: await bearer(ctx),
      });
      if (r.error?.code && r.error.code !== "ok") throw new ChannelError(`TikTok refused the photos: ${r.error.message ?? r.error.code}`, false, r.error.code);
      publishId = r.data?.publish_id ?? "";
    } else {
      throw new ChannelError("TikTok posts need a video or pictures.", false, "no_media");
    }
    return { externalId: publishId, url: undefined, pending: true, privacy, username: info.username } as { externalId: string; url?: string };
  },
};

export type PublishState = { done: boolean; ok: boolean; url?: string; error?: string; state: string };

/** Where a TikTok post is: still downloading/processing, published, or failed. */
export async function publishStatus(ctx: ChannelContext, publishId: string): Promise<PublishState> {
  const r = await platformFetch<{ data?: Obj }>(`${OPEN}/v2/post/publish/status/fetch/`, { body: { publish_id: publishId }, headers: await bearer(ctx) });
  const d = o(r.data);
  const status = s(d.status) || (env.deliveryMode === "dry-run" ? "PUBLISH_COMPLETE" : "UNKNOWN");
  const ids = Array.isArray(d.publicaly_available_post_id) ? (d.publicaly_available_post_id as unknown[]).map(String) : [];
  const username = s(ctx.config.username);
  if (status === "PUBLISH_COMPLETE") return { done: true, ok: true, state: status, url: ids[0] && username ? `https://www.tiktok.com/@${username}/video/${ids[0]}` : undefined };
  if (status === "FAILED") return { done: true, ok: false, state: status, error: s(d.fail_reason) || "TikTok could not publish the post" };
  return { done: false, ok: true, state: status };
}

/**
 * The post.tiktok job: follow one channel's pending TikTok post until TikTok says it is out or failed.
 * Returns true when finished (the caller re-queues otherwise).
 */
export async function followTikTokPost(postId: string, channelId: string): Promise<boolean> {
  const [[post], [ch]] = await Promise.all([db.select().from(schema.posts).where(eq(schema.posts.id, postId)), db.select().from(schema.channels).where(eq(schema.channels.id, channelId))]);
  const r = post?.results[channelId];
  if (!post || !ch || !r?.externalId || !(r as { pending?: boolean }).pending) return true;
  const { contextOf } = await import("./index");
  const st = await publishStatus(contextOf(ch), r.externalId);
  if (!st.done) return false;
  await applyPublishResult(postId, channelId, st);
  return true;
}

export async function applyPublishResult(postId: string, channelId: string, st: { ok: boolean; url?: string; error?: string; state: string }) {
  await db.execute(sql`
    update posts set results = jsonb_set(results, ${`{${channelId}}`}::text[],
      (results->${channelId}) - 'pending' || ${JSON.stringify({ ok: st.ok, state: st.state, ...(st.url ? { url: st.url } : {}), ...(st.error ? { error: st.error } : {}) })}::jsonb)
    where id = ${postId}`);
  const [p] = await db.select().from(schema.posts).where(eq(schema.posts.id, postId));
  if (!p) return;
  const vals = p.channelIds.map((id) => p.results[id]).filter(Boolean);
  const pending = vals.some((v) => (v as { pending?: boolean }).pending);
  if (pending) return;
  const status = vals.every((v) => v.ok) ? "published" : vals.some((v) => v.ok) ? "partly_published" : "failed";
  await db.update(schema.posts).set({ status }).where(eq(schema.posts.id, postId));
}

/** TikTok webhooks: publish results (and the beta messaging events). */
export function parseTikTok(body: unknown): InboundEvent[] {
  const b = o(body);
  const event = s(b.event);
  const content = o(typeof b.content === "string" ? safeJson(b.content) : b.content);
  const account = s(b.user_openid || b.business_id || content.business_id);
  if (event.includes("message")) {
    return [
      {
        type: "message",
        channelKind: "tiktok",
        channelExternalId: account,
        from: { handle: s(content.conversation_id || content.sender_id), name: s(content.sender_name) || undefined },
        externalId: s(content.message_id),
        text: s(o(content.text).body || content.text),
        attachments: [],
        at: new Date((Number(b.create_time) || Date.now() / 1000) * 1000),
      },
    ];
  }
  if (event.includes("comment")) {
    return [
      {
        type: "comment",
        channelKind: "tiktok",
        channelExternalId: account,
        from: { handle: s(content.user_id || content.from_user_id), username: s(content.username) || undefined },
        externalId: s(content.comment_id),
        postId: s(content.video_id),
        text: s(content.text),
        at: new Date(),
      },
    ];
  }
  return [];
}

/** post.publish.* webhook: find the post by its publish_id and record the outcome. */
export async function handlePublishWebhook(body: unknown) {
  const b = o(body);
  const event = s(b.event);
  if (!event.startsWith("post.publish") && !event.startsWith("video.")) return false;
  const content = o(typeof b.content === "string" ? safeJson(b.content) : b.content);
  const publishId = s(content.publish_id);
  if (!publishId) return false;
  const rows = await db.execute<{ id: string; channel_id: string }>(sql`
    select p.id, r.key as channel_id from posts p, jsonb_each(p.results) r where r.value->>'externalId' = ${publishId} limit 1`);
  const row = rows.rows[0];
  if (!row) return false;
  if (event === "post.publish.complete" || event === "post.publish.publicly_available" || event === "video.publish.completed") {
    const [ch] = await db.select().from(schema.channels).where(and(eq(schema.channels.id, row.channel_id), eq(schema.channels.kind, "tiktok")));
    const postId = s(content.post_id);
    const username = s(o(ch?.config).username);
    await applyPublishResult(row.id, row.channel_id, { ok: true, state: "PUBLISH_COMPLETE", url: postId && username ? `https://www.tiktok.com/@${username}/video/${postId}` : undefined });
  } else if (event.includes("failed")) {
    await applyPublishResult(row.id, row.channel_id, { ok: false, state: "FAILED", error: s(content.reason) || "TikTok could not publish the post" });
  }
  return true;
}

/** Save (or update) a TikTok channel after "Continue with TikTok". */
export async function saveTikTokChannel(businessId: string, t: ReturnType<typeof tokens>, info: { username?: string; nickname?: string }) {
  const [existing] = await db.select().from(schema.channels).where(and(eq(schema.channels.kind, "tiktok"), eq(schema.channels.externalId, t.openId)));
  if (existing && existing.businessId !== businessId) throw new ChannelError("That TikTok account is already connected to another business.", false, "taken");
  const prev = existing ? (JSON.parse(open(existing.secrets) || "{}") as Record<string, string>) : {};
  const secrets = seal(JSON.stringify({ ...prev, ...t }));
  const config = { ...((existing?.config as Obj) ?? {}), username: info.username ?? "", publishMode: (existing?.config as Obj | undefined)?.publishMode ?? "remind" };
  const name = `TikTok · @${info.username || info.nickname || t.openId.slice(0, 8)}`;
  if (existing) {
    await db.update(schema.channels).set({ secrets, config, name, status: "active", lastError: null }).where(eq(schema.channels.id, existing.id));
    return existing.id;
  }
  const { assertChannelAllowed } = await import("@/lib/billing/core");
  await assertChannelAllowed(businessId, "tiktok").catch((e: Error) => {
    throw new ChannelError(e.message, false, "plan");
  });
  const [c] = await db.insert(schema.channels).values({ businessId, kind: "tiktok", name, externalId: t.openId, secrets, config }).returning({ id: schema.channels.id });
  return c.id;
}

export { tokens as tiktokTokens };

function safeJson(v: string) {
  try {
    return JSON.parse(v);
  } catch {
    return {};
  }
}
