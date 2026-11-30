import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db, schema } from "@/db";
import { env } from "@/lib/env";
import { open, seal } from "@/lib/secret-box";
import { dryRunLog } from "./http";
import { hmacHex, safeEqual } from "./signature";
import type { ChannelAdapter, ChannelContext, PublishInput, PublishResult } from "./types";
import { ChannelError } from "./types";

/**
 * LinkedIn company Pages through LinkedIn's Community Management API, honestly scoped to what LinkedIn
 * allows third-party apps to do:
 *
 * - "Continue with LinkedIn" (3-legged OAuth). The member picks which of the Pages they administer to
 *   connect; each Page is one `linkedin` channel (externalId = organization id). Access tokens last
 *   60 days; with a refresh token (LinkedIn grants them to approved apps) Seseo renews them a week early.
 * - Posting as the Page: text, an article link, one picture, several pictures, or a video (Posts, Images
 *   and Videos APIs).
 * - Comments on the Page's posts are polled (lib/channels/linkedin-sync.ts) and answered in public as the
 *   Page. LinkedIn does not allow apps to send member messages, so there are no DMs: the public reply
 *   invites the person to WhatsApp, email or the website instead.
 * - Lead Gen Form responses become customers with a follow-up (Lead Sync API, needs its own approval).
 * - Daily Page analytics: followers, impressions and clicks.
 */

type Obj = Record<string, unknown>;
const o = (v: unknown): Obj => (v && typeof v === "object" ? (v as Obj) : {});
const s = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");

export const API = "https://api.linkedin.com";
export const LINKEDIN_SCOPES = ["openid", "profile", "email", "w_organization_social", "r_organization_social", "rw_organization_admin", "r_organization_admin"];

export function linkedinApp(e: Record<string, string | undefined> = process.env) {
  return { clientId: (e.LINKEDIN_CLIENT_ID ?? "").trim(), clientSecret: (e.LINKEDIN_CLIENT_SECRET ?? "").trim() };
}

/** Extra scopes from approved LinkedIn products, e.g. r_marketing_leadgen_automation for Lead Sync. */
export function linkedinScopes(e: Record<string, string | undefined> = process.env) {
  const extra = (e.LINKEDIN_EXTRA_SCOPES ?? "").split(/[\s,]+/).filter((x) => /^[a-z_]{3,60}$/.test(x));
  return [...new Set([...LINKEDIN_SCOPES, ...extra])];
}

/** LinkedIn's monthly API version (YYYYMM). Each version is supported for about a year. */
export const apiVersion = (ctx?: ChannelContext) => (s(ctx?.config.apiVersion) || (process.env.LINKEDIN_API_VERSION ?? "").trim() || "202610").replace(/\D/g, "").slice(0, 6);

export const linkedinRedirectUri = () => `${env.appUrl}/api/oauth/linkedin/callback`;

export function linkedinAuthorizeUrl(state: string) {
  const q = new URLSearchParams({ response_type: "code", client_id: linkedinApp().clientId, redirect_uri: linkedinRedirectUri(), state, scope: linkedinScopes().join(" ") });
  return `https://www.linkedin.com/oauth/v2/authorization?${q}`;
}

export const orgUrn = (id: string) => `urn:li:organization:${id}`;
export const enc = encodeURIComponent;
export const feedUrl = (urn: string) => `https://www.linkedin.com/feed/update/${urn}/`;

// ------------------------------------------------------------------ HTTP

export type LiResponse<T> = { status: number; json: T; headers: Headers };

/**
 * One call to LinkedIn. Unlike platformFetch it hands back the response headers (LinkedIn returns the id
 * of a new post in `x-restli-id`, and upload part ETags) and can send raw bytes. 429 and 5xx are
 * retryable; 401 means the sign-in is gone.
 */
export async function liFetch<T = Obj>(
  url: string,
  init: { method?: string; token?: string; body?: unknown; bytes?: ArrayBuffer | Uint8Array; form?: Record<string, string>; ctx?: ChannelContext; headers?: Record<string, string>; timeoutMs?: number } = {},
): Promise<LiResponse<T>> {
  if (env.deliveryMode === "dry-run") {
    dryRunLog.push({ url, body: init.body ?? init.form ?? (init.bytes ? `[${init.bytes.byteLength} bytes]` : undefined), at: Date.now() });
    if (dryRunLog.length > 500) dryRunLog.shift();
    return { status: 201, json: {} as T, headers: new Headers({ "x-restli-id": `urn:li:share:dry_${randomUUID().slice(0, 12)}` }) };
  }
  const rest = url.startsWith(API);
  const headers: Record<string, string> = {
    ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
    ...(rest && url.includes("/rest/") ? { "LinkedIn-Version": apiVersion(init.ctx), "X-Restli-Protocol-Version": "2.0.0" } : {}),
    ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
    ...(init.form ? { "content-type": "application/x-www-form-urlencoded" } : {}),
    ...(init.bytes ? { "content-type": "application/octet-stream" } : {}),
    ...init.headers,
  };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), init.timeoutMs ?? 30_000);
  try {
    const res = await fetch(url, {
      method: init.method ?? (init.body !== undefined || init.form ? "POST" : "GET"),
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : init.form ? new URLSearchParams(init.form) : init.bytes ? (init.bytes as BodyInit) : undefined,
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json: unknown = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text.slice(0, 300) };
    }
    if (!res.ok) {
      const j = o(json);
      const message = s(j.message) || s(j.error_description) || s(j.error) || `HTTP ${res.status}`;
      const code = res.status === 401 ? "expired" : res.status === 403 ? "forbidden" : res.status === 429 ? "rate_limited" : s(j.serviceErrorCode) || String(res.status);
      throw new ChannelError(`LinkedIn: ${message}`, res.status === 429 || res.status >= 500, code);
    }
    return { status: res.status, json: json as T, headers: res.headers };
  } catch (e) {
    if (e instanceof ChannelError) throw e;
    throw new ChannelError(`LinkedIn: ${e instanceof Error ? e.message : String(e)}`, true, "network");
  } finally {
    clearTimeout(timer);
  }
}

// ------------------------------------------------------------------ OAuth and tokens

type TokenResponse = { access_token?: string; expires_in?: number; refresh_token?: string; refresh_token_expires_in?: number; scope?: string; error?: string; error_description?: string };

export type LinkedInTokens = { accessToken: string; expiresAt: string; refreshToken: string; refreshExpiresAt: string; scope: string; memberId?: string; memberName?: string };

function tokens(r: TokenResponse, prev: Partial<LinkedInTokens> = {}): LinkedInTokens {
  if (!r.access_token) throw new ChannelError(`LinkedIn refused the sign-in: ${r.error_description ?? r.error ?? "no token returned"}`, false, "oauth");
  const now = Date.now();
  return {
    accessToken: r.access_token,
    expiresAt: String(now + (r.expires_in ?? 60 * 86400) * 1000),
    // LinkedIn keeps the refresh token's original lifetime when refreshing; it may not send it again.
    refreshToken: r.refresh_token ?? prev.refreshToken ?? "",
    refreshExpiresAt: r.refresh_token_expires_in ? String(now + r.refresh_token_expires_in * 1000) : (prev.refreshExpiresAt ?? ""),
    scope: r.scope ?? prev.scope ?? "",
    ...(prev.memberId ? { memberId: prev.memberId } : {}),
    ...(prev.memberName ? { memberName: prev.memberName } : {}),
  };
}

export async function exchangeLinkedInCode(code: string) {
  const { clientId, clientSecret } = linkedinApp();
  const r = await liFetch<TokenResponse>("https://www.linkedin.com/oauth/v2/accessToken", {
    form: { grant_type: "authorization_code", code, client_id: clientId, client_secret: clientSecret, redirect_uri: linkedinRedirectUri() },
  });
  const t = tokens(r.json);
  // OpenID Connect: who signed in (for the audit log), when LinkedIn allows it.
  const me = await liFetch<{ sub?: string; name?: string }>(`${API}/v2/userinfo`, { token: t.accessToken }).catch(() => null);
  return { ...t, memberId: me?.json.sub ?? "", memberName: me?.json.name ?? "" };
}

/** Renew a week before the 60 days run out, so posts and syncs never meet an expired token. */
const RENEW_BEFORE_MS = 7 * 86400_000;

/** A valid access token for the channel, refreshed (and saved) when it is close to expiring. */
export async function linkedinToken(ctx: ChannelContext): Promise<string> {
  const exp = Number(ctx.secrets.expiresAt ?? 0);
  const fresh = !exp || exp - Date.now() > RENEW_BEFORE_MS;
  if (ctx.secrets.accessToken && fresh) return ctx.secrets.accessToken;
  if (env.deliveryMode === "dry-run") return ctx.secrets.accessToken ?? "dry";
  if (!ctx.secrets.refreshToken) {
    if (ctx.secrets.accessToken && exp > Date.now()) return ctx.secrets.accessToken; // still valid, no way to renew
    throw new ChannelError("LinkedIn sign-in has expired. Press Continue with LinkedIn under Channels to reconnect.", false, "expired");
  }
  const { clientId, clientSecret } = linkedinApp();
  try {
    const r = await liFetch<TokenResponse>("https://www.linkedin.com/oauth/v2/accessToken", {
      form: { grant_type: "refresh_token", refresh_token: ctx.secrets.refreshToken, client_id: clientId, client_secret: clientSecret },
    });
    const t = tokens(r.json, ctx.secrets as Partial<LinkedInTokens>);
    const next = { ...ctx.secrets, ...t };
    if (ctx.id) await db.update(schema.channels).set({ secrets: seal(JSON.stringify(next)), status: "active", lastError: null }).where(eq(schema.channels.id, ctx.id));
    ctx.secrets = next;
    return t.accessToken;
  } catch (e) {
    if (ctx.secrets.accessToken && exp > Date.now()) return ctx.secrets.accessToken; // renew again next time
    if (e instanceof ChannelError && !e.retryable) throw new ChannelError("LinkedIn sign-in has expired. Press Continue with LinkedIn under Channels to reconnect.", false, "expired");
    throw e;
  }
}

export type LinkedInOrg = { id: string; name: string; vanityName?: string; logo?: string };

/** The Pages the signed-in member administers (approved ADMINISTRATOR role), with name, vanity name and logo. */
export async function listAdminOrgs(token: string): Promise<LinkedInOrg[]> {
  const acl = await liFetch<{ elements?: Array<{ organization?: string; organizationTarget?: string; role?: string; state?: string }> }>(
    `${API}/rest/organizationAcls?q=roleAssignee&role=ADMINISTRATOR&state=APPROVED&count=100`,
    { token },
  );
  const ids = [...new Set((acl.json.elements ?? []).filter((e) => !e.state || e.state === "APPROVED").map((e) => s(e.organization || e.organizationTarget).split(":").pop() ?? "").filter((x) => /^\d+$/.test(x)))];
  const orgs: LinkedInOrg[] = [];
  for (const id of ids.slice(0, 50)) {
    try {
      const r = await liFetch<{ localizedName?: string; vanityName?: string; logoV2?: { original?: string; cropped?: string } }>(`${API}/rest/organizations/${id}`, { token });
      const logoUrn = r.json.logoV2?.cropped ?? r.json.logoV2?.original;
      let logo = "";
      if (logoUrn?.startsWith("urn:li:image:")) {
        const img = await liFetch<{ downloadUrl?: string }>(`${API}/rest/images/${enc(logoUrn)}`, { token }).catch(() => null);
        logo = img?.json.downloadUrl ?? "";
      }
      orgs.push({ id, name: r.json.localizedName ?? `Page ${id}`, vanityName: r.json.vanityName, logo: logo || undefined });
    } catch {
      orgs.push({ id, name: `Page ${id}` });
    }
  }
  return orgs;
}

/** Save (or refresh) one LinkedIn Page as a channel of the business. */
export async function saveLinkedInChannel(businessId: string, t: LinkedInTokens, org: LinkedInOrg) {
  const [existing] = await db.select().from(schema.channels).where(and(eq(schema.channels.kind, "linkedin"), eq(schema.channels.externalId, org.id)));
  if (existing && existing.businessId !== businessId) throw new ChannelError(`${org.name} is already connected to another business.`, false, "taken");
  const prev = existing ? (JSON.parse(open(existing.secrets) || "{}") as Record<string, string>) : {};
  const secrets = seal(JSON.stringify({ ...prev, ...t }));
  const config = { ...((existing?.config as Obj) ?? {}), vanityName: org.vanityName ?? "", logo: org.logo ?? "", login: "oauth" };
  const name = `LinkedIn · ${org.name}`;
  if (existing) {
    await db.update(schema.channels).set({ secrets, config, name, status: "active", lastError: null }).where(eq(schema.channels.id, existing.id));
    return existing.id;
  }
  const [c] = await db.insert(schema.channels).values({ businessId, kind: "linkedin", name, externalId: org.id, secrets, config }).returning({ id: schema.channels.id });
  return c.id;
}

export async function saveLinkedInChannels(businessId: string, t: LinkedInTokens, orgs: LinkedInOrg[]) {
  const done: string[] = [];
  const problems: string[] = [];
  for (const org of orgs) {
    try {
      await saveLinkedInChannel(businessId, t, org);
      done.push(`LinkedIn · ${org.name}`);
    } catch (e) {
      problems.push(`${org.name}: ${e instanceof Error ? e.message : e}`);
    }
  }
  return { done, problems };
}

// ------------------------------------------------------------------ webhooks

/** LinkedIn webhooks: X-LI-Signature = hex HMAC-SHA256 of the raw body with the app's client secret. */
export function verifyLinkedIn(raw: string, header: string | null, clientSecret: string) {
  if (!header || !clientSecret) return false;
  const sig = header.trim().replace(/^hmacsha256=/i, "");
  return safeEqual(sig.toLowerCase(), hmacHex("sha256", clientSecret, raw));
}

/** LinkedIn's endpoint validation: answer the challenge code signed with the client secret. */
export const challengeResponse = (challengeCode: string, clientSecret: string) => hmacHex("sha256", clientSecret, challengeCode);

// ------------------------------------------------------------------ posting

const MAX_IMAGES = 20;

async function download(url: string) {
  if (!/^https:\/\//.test(url) && !url.startsWith(env.appUrl)) throw new ChannelError("LinkedIn media must be a public https link.", false, "bad_media");
  const res = await fetch(url).catch((e) => {
    throw new ChannelError(`Could not fetch ${url}: ${e instanceof Error ? e.message : e}`, true, "media_fetch");
  });
  if (!res.ok) throw new ChannelError(`Could not fetch ${url} (HTTP ${res.status})`, res.status >= 500, "media_fetch");
  return new Uint8Array(await res.arrayBuffer());
}

/** Images API: initializeUpload → PUT the bytes → the image URN to use in a post. */
export async function uploadImage(ctx: ChannelContext, url: string) {
  const token = await linkedinToken(ctx);
  const init = await liFetch<{ value?: { uploadUrl?: string; image?: string } }>(`${API}/rest/images?action=initializeUpload`, {
    token,
    ctx,
    body: { initializeUploadRequest: { owner: orgUrn(ctx.externalId) } },
  });
  const up = init.json.value;
  if (!up?.uploadUrl || !up.image) throw new ChannelError("LinkedIn did not return an image upload address.", true, "upload");
  const bytes = await download(url);
  await liFetch(up.uploadUrl, { method: "PUT", token, bytes });
  return up.image;
}

/** Videos API: initializeUpload (with the file size) → PUT each part → finalizeUpload with the part ETags. */
export async function uploadVideo(ctx: ChannelContext, url: string) {
  const token = await linkedinToken(ctx);
  const bytes = await download(url);
  const init = await liFetch<{ value?: { video?: string; uploadToken?: string; uploadInstructions?: Array<{ uploadUrl: string; firstByte: number; lastByte: number }> } }>(
    `${API}/rest/videos?action=initializeUpload`,
    { token, ctx, body: { initializeUploadRequest: { owner: orgUrn(ctx.externalId), fileSizeBytes: bytes.byteLength, uploadCaptions: false, uploadThumbnail: false } } },
  );
  const v = init.json.value;
  if (!v?.video || !v.uploadInstructions?.length) throw new ChannelError("LinkedIn did not return video upload addresses.", true, "upload");
  const etags: string[] = [];
  for (const part of v.uploadInstructions) {
    const r = await liFetch(part.uploadUrl, { method: "PUT", token, bytes: bytes.slice(part.firstByte, part.lastByte + 1) });
    etags.push((r.headers.get("etag") ?? "").replace(/"/g, ""));
  }
  await liFetch(`${API}/rest/videos?action=finalizeUpload`, { token, ctx, body: { finalizeUploadRequest: { video: v.video, uploadToken: v.uploadToken ?? "", uploadedPartIds: etags } } });
  // LinkedIn processes the video for a while; a post can be created once it is uploaded.
  const waits = Number(process.env.LINKEDIN_VIDEO_WAIT_TRIES ?? 6);
  for (let i = 0; i < waits; i++) {
    const st = await liFetch<{ status?: string }>(`${API}/rest/videos/${enc(v.video)}`, { token, ctx }).catch(() => null);
    const status = st?.json.status ?? "";
    if (status === "AVAILABLE" || !status) break;
    if (status === "PROCESSING_FAILED") throw new ChannelError("LinkedIn could not process the video.", false, "video_failed");
    await new Promise((r) => setTimeout(r, 5000));
  }
  return v.video;
}

/** The first https link in a caption, for an article (link preview) post. */
export function firstLink(text: string) {
  const m = text.match(/https:\/\/[^\s<>"')]+/);
  return m ? m[0].replace(/[.,!?;:]+$/, "") : null;
}

/** LinkedIn's "little text" format reserves these characters; unescaped they cut the caption short. */
export const escapeCommentary = (text: string) =>
  text.replace(/[\\|{}@[\]()<>#*_~]/g, (c) => `\\${c}`).replace(/\\#([\p{L}\p{N}]+)/gu, (_, tag: string) => `{hashtag|\\#|${tag.replace(/\\_/g, "_")}}`);

export async function publishToLinkedIn(ctx: ChannelContext, post: PublishInput): Promise<PublishResult> {
  if (env.deliveryMode === "dry-run") {
    const r = await liFetch(`${API}/rest/posts`, { body: { author: orgUrn(ctx.externalId), commentary: post.caption.slice(0, 3000), media: post.media } });
    const urn = r.headers.get("x-restli-id") ?? "";
    return { externalId: urn, url: feedUrl(urn) };
  }
  const token = await linkedinToken(ctx);
  const video = post.media.find((m) => m.type === "video");
  const images = post.media.filter((m) => m.type === "image").slice(0, MAX_IMAGES);
  let content: Obj | undefined;
  if (video) {
    content = { media: { id: await uploadVideo(ctx, video.url), title: post.caption.split("\n")[0].slice(0, 200) } };
  } else if (images.length === 1) {
    content = { media: { id: await uploadImage(ctx, images[0].url) } };
  } else if (images.length > 1) {
    const ids: string[] = [];
    for (const img of images) ids.push(await uploadImage(ctx, img.url));
    content = { multiImage: { images: ids.map((id) => ({ id })) } };
  } else {
    const link = firstLink(post.caption);
    if (link) {
      let title = post.caption.split("\n")[0].replace(link, "").trim().slice(0, 200);
      if (!title) title = new URL(link).hostname;
      content = { article: { source: link, title } };
    }
  }
  const r = await liFetch(`${API}/rest/posts`, {
    token,
    ctx,
    body: {
      author: orgUrn(ctx.externalId),
      commentary: escapeCommentary(post.caption.slice(0, 3000)),
      visibility: "PUBLIC",
      distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
      ...(content ? { content } : {}),
      lifecycleState: "PUBLISHED",
      isReshareDisabledByAuthor: false,
    },
  });
  const urn = r.headers.get("x-restli-id") ?? s(o(r.json).id);
  if (!urn) throw new ChannelError("LinkedIn accepted the post but did not return its id.", false, "no_id");
  return { externalId: urn, url: feedUrl(urn) };
}

// ------------------------------------------------------------------ comments

/** The post a comment belongs to, from its URN: urn:li:comment:(urn:li:activity:123,456) → urn:li:activity:123. */
export function commentObject(commentUrn: string) {
  const m = commentUrn.match(/^urn:li:comment:\((urn:li:[a-zA-Z]+:[^,]+),[^)]+\)$/);
  return m ? m[1] : null;
}

/** LinkedIn comments are at most 1,250 characters. */
export const COMMENT_MAX = 1250;

/** A public reply under the comment, as the Page (nested comment on the same post). */
export async function replyAsPage(ctx: ChannelContext, commentUrn: string, text: string) {
  const object = commentObject(commentUrn);
  if (!object) throw new ChannelError("That LinkedIn comment can't be replied to (unknown comment id).", false, "bad_comment");
  const token = await linkedinToken(ctx);
  const r = await liFetch<{ id?: string; commentUrn?: string; $URN?: string }>(`${API}/rest/socialActions/${enc(commentUrn)}/comments`, {
    token,
    ctx,
    body: { actor: orgUrn(ctx.externalId), object, parentComment: commentUrn, message: { text: text.slice(0, COMMENT_MAX) } },
  });
  return { externalId: r.json.commentUrn ?? r.json.$URN ?? r.headers.get("x-restli-id") ?? s(r.json.id) };
}

export const linkedin: ChannelAdapter = {
  kind: "linkedin",
  label: "LinkedIn",
  windowHours: null,
  capabilities: { dm: false, comments: true, publish: true, templates: false, buttons: false },
  async send() {
    throw new ChannelError("LinkedIn does not allow third-party apps to send direct messages. Reply on LinkedIn, or move the chat to WhatsApp or email.", false, "unsupported");
  },
  replyToComment: (ctx, commentId, text) => replyAsPage(ctx, commentId, text),
  publish: (ctx, post) => publishToLinkedIn(ctx, post),
};

/**
 * LinkedIn has no private replies: the agent answers in public and invites the person to carry on where
 * a private chat is possible (the business's WhatsApp, email or website).
 */
export async function contactInvite(businessId: string, website?: string) {
  const chans = await db.select({ kind: schema.channels.kind, externalId: schema.channels.externalId, config: schema.channels.config, status: schema.channels.status }).from(schema.channels).where(eq(schema.channels.businessId, businessId));
  const live = chans.filter((c) => c.status !== "paused");
  const wa = live.find((c) => c.kind === "whatsapp" && s(o(c.config).displayNumber));
  const mail = live.find((c) => c.kind === "email");
  const parts: string[] = [];
  if (wa) parts.push(`WhatsApp us on https://wa.me/${s(o(wa.config).displayNumber).replace(/\D/g, "")}`);
  if (mail) parts.push(`email ${mail.externalId}`);
  if (website) parts.push(`chat with us on ${website.replace(/^https?:\/\//, "").replace(/\/$/, "")}`);
  if (!parts.length) return "Send us a message and we'll take it from there.";
  const list = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} or ${parts.at(-1)}` : parts[0];
  return `For details or to order, ${list}.`;
}

/** The public reply on LinkedIn: the answer (kept short) and the invitation to a private channel. */
export function withInvite(text: string, invite: string) {
  const room = COMMENT_MAX - invite.length - 2;
  const body = text.length > room ? `${text.slice(0, room - 1).replace(/\s+\S*$/, "")}…` : text;
  return body ? `${body}\n\n${invite}` : invite;
}
