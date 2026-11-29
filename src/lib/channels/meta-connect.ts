import { and, eq } from "drizzle-orm";
import { db, schema } from "@/db";
import { env } from "@/lib/env";
import { open, seal } from "@/lib/secret-box";
import { platformFetch } from "./http";
import { ChannelError } from "./types";

/**
 * "Continue with Facebook": connects a business's Facebook Pages and the Instagram professional accounts
 * linked to them, with no ids or tokens to copy. Uses Facebook Login for Business:
 *
 *   1. the owner approves the permissions below on Facebook;
 *   2. the short-lived user token is exchanged for a long-lived one;
 *   3. /me/accounts lists the Pages they manage, each with a Page token (Page tokens from a long-lived
 *      user token do not expire) and its linked Instagram account;
 *   4. each Page is subscribed to the app's webhooks, and a Messenger channel (and an Instagram channel,
 *      when linked) is saved with the token sealed.
 *
 * WhatsApp numbers are connected with Embedded Signup, which needs Meta Tech Provider status
 * (DECISIONS.md #14); until then they are added by id and token under Channels.
 */
export const META_SCOPES = [
  "pages_show_list",
  "pages_manage_metadata",
  "pages_messaging",
  "pages_read_engagement",
  "pages_manage_posts",
  "pages_manage_engagement",
  "instagram_basic",
  "instagram_manage_messages",
  "instagram_manage_comments",
  "instagram_content_publish",
  "business_management",
];

const graph = (p: string) => `https://graph.facebook.com/${env.graphVersion}/${p}`;
export const metaRedirectUri = () => `${env.appUrl}/api/oauth/meta/callback`;
export const metaAppId = () => (process.env.META_APP_ID ?? "").trim();

export function metaAuthorizeUrl(state: string) {
  const q = new URLSearchParams({ client_id: metaAppId(), redirect_uri: metaRedirectUri(), state, response_type: "code", scope: META_SCOPES.join(",") });
  return `https://www.facebook.com/${env.graphVersion}/dialog/oauth?${q}`;
}

export async function metaUserToken(code: string) {
  const q = new URLSearchParams({ client_id: metaAppId(), client_secret: env.metaAppSecret, redirect_uri: metaRedirectUri(), code });
  const short = await platformFetch<{ access_token?: string; error?: { message?: string } }>(`${graph("oauth/access_token")}?${q}`, { method: "GET" });
  if (!short.access_token) throw new ChannelError(`Facebook refused the sign-in: ${short.error?.message ?? "no token"}`, false, "oauth");
  const q2 = new URLSearchParams({ grant_type: "fb_exchange_token", client_id: metaAppId(), client_secret: env.metaAppSecret, fb_exchange_token: short.access_token });
  const long = await platformFetch<{ access_token?: string }>(`${graph("oauth/access_token")}?${q2}`, { method: "GET" });
  return long.access_token ?? short.access_token;
}

export type MetaPage = { id: string; name: string; token: string; instagram?: { id: string; username?: string } };

export async function listPages(userToken: string): Promise<MetaPage[]> {
  const fields = "id,name,access_token,instagram_business_account{id,username}";
  const r = await platformFetch<{ data?: Array<{ id: string; name: string; access_token: string; instagram_business_account?: { id: string; username?: string } }> }>(
    `${graph("me/accounts")}?fields=${encodeURIComponent(fields)}&limit=100`,
    { method: "GET", headers: { authorization: `Bearer ${userToken}` } },
  );
  return (r.data ?? []).map((p) => ({ id: p.id, name: p.name, token: p.access_token, instagram: p.instagram_business_account }));
}

/** Tells Meta to send this Page's messages, comments and feed events (and its Instagram's) to our webhook. */
export async function subscribePage(page: MetaPage) {
  await platformFetch(graph(`${page.id}/subscribed_apps`), {
    form: true,
    body: { subscribed_fields: "messages,messaging_postbacks,message_deliveries,message_reads,messaging_referrals,feed", access_token: page.token },
  });
}

async function upsertChannel(businessId: string, kind: "messenger" | "instagram", externalId: string, name: string, token: string, config: Record<string, unknown>) {
  const [existing] = await db.select().from(schema.channels).where(and(eq(schema.channels.kind, kind), eq(schema.channels.externalId, externalId)));
  if (existing && existing.businessId !== businessId) throw new ChannelError(`${name} is already connected to another business.`, false, "taken");
  const prev = existing ? (JSON.parse(open(existing.secrets) || "{}") as Record<string, string>) : {};
  const secrets = seal(JSON.stringify({ ...prev, accessToken: token }));
  if (existing) {
    await db.update(schema.channels).set({ secrets, name, config: { ...(existing.config as object), ...config }, status: "active", lastError: null }).where(eq(schema.channels.id, existing.id));
    return existing.id;
  }
  const [c] = await db.insert(schema.channels).values({ businessId, kind, externalId, name, secrets, config }).returning({ id: schema.channels.id });
  return c.id;
}

/** Saves the chosen Pages (and their Instagram accounts) as channels. Returns what was connected. */
export async function connectPages(businessId: string, pages: MetaPage[]) {
  const done: string[] = [];
  const problems: string[] = [];
  for (const p of pages) {
    try {
      await subscribePage(p);
      await upsertChannel(businessId, "messenger", p.id, `Facebook · ${p.name}`, p.token, { pageName: p.name });
      done.push(`Facebook · ${p.name}`);
      if (p.instagram?.id) {
        // Instagram accounts linked to a Page use the Page token on graph.facebook.com ("facebook" login).
        await upsertChannel(businessId, "instagram", p.instagram.id, `Instagram · @${p.instagram.username ?? p.instagram.id}`, p.token, { login: "facebook", handle: p.instagram.username, pageId: p.id });
        done.push(`Instagram · @${p.instagram.username ?? p.instagram.id}`);
      }
    } catch (e) {
      problems.push(`${p.name}: ${e instanceof Error ? e.message : e}`);
    }
  }
  return { done, problems };
}
