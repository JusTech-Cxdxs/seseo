import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { db, pool, schema } from "@/db";
import { contextOf } from "@/lib/channels";
import { accessToken, choosePrivacy, handlePublishWebhook, tiktok } from "@/lib/channels/tiktok";
import { runJob } from "@/lib/jobs/handlers";
import { makeState, readState } from "@/lib/oauth-state";
import { createAccount } from "@/lib/onboarding";
import { publishPost } from "@/lib/posts";
import { open, seal } from "@/lib/secret-box";

let biz: string;
let ch: typeof schema.channels.$inferSelect;

beforeAll(async () => {
  const a = await createAccount({ name: "O", email: `${randomUUID()}@example.com`, passwordHash: "x", businessName: "Tok Co", industry: "fashion" });
  biz = a.business.id;
  [ch] = await db
    .insert(schema.channels)
    .values({ businessId: biz, kind: "tiktok", name: "TikTok", externalId: `open_${randomUUID().slice(0, 8)}`, config: { username: "tokco", publishMode: "auto" }, secrets: seal(JSON.stringify({ accessToken: "old", refreshToken: "rt", expiresAt: String(Date.now() - 1000) })) })
    .returning();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
afterAll(() => pool.end());

function tiktokApi(opts: { privacy?: string[]; initError?: string } = {}) {
  const calls: Array<{ url: string; body: unknown; auth?: string }> = [];
  vi.stubEnv("SESEO_DELIVERY", "live");
  vi.stubEnv("TIKTOK_CLIENT_KEY", "ck");
  vi.stubEnv("TIKTOK_CLIENT_SECRET", "cs");
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const raw = init.body instanceof URLSearchParams ? init.body.toString() : init.body;
    const body = typeof raw === "string" ? (raw.startsWith("{") ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw))) : raw;
    calls.push({ url: String(url), body, auth: (init.headers as Record<string, string>)?.authorization });
    if (url.includes("/v2/oauth/token/")) return Response.json({ access_token: "fresh", refresh_token: "rt2", expires_in: 86400, refresh_expires_in: 31536000, open_id: ch.externalId });
    if (url.includes("creator_info")) return Response.json({ data: { creator_username: "tokco", privacy_level_options: opts.privacy ?? ["SELF_ONLY"], comment_disabled: false, duet_disabled: true, stitch_disabled: false }, error: { code: "ok" } });
    if (url.includes("/video/init/") || url.includes("/content/init/")) return opts.initError ? Response.json({ error: { code: opts.initError, message: "nope" } }) : Response.json({ data: { publish_id: "v_pub_1" }, error: { code: "ok" } });
    if (url.includes("status/fetch")) return Response.json({ data: { status: "PUBLISH_COMPLETE", publicaly_available_post_id: [7123] } });
    return new Response("{}", { status: 404 });
  });
  return calls;
}

describe("TikTok", () => {
  it("picks the most public privacy level the account allows", () => {
    expect(choosePrivacy(["SELF_ONLY"])).toBe("SELF_ONLY");
    expect(choosePrivacy(["SELF_ONLY", "PUBLIC_TO_EVERYONE", "MUTUAL_FOLLOW_FRIENDS"])).toBe("PUBLIC_TO_EVERYONE");
    expect(choosePrivacy(["SELF_ONLY", "PUBLIC_TO_EVERYONE"], "SELF_ONLY")).toBe("SELF_ONLY");
  });

  it("refreshes an expired token and keeps the new one locked in the database", async () => {
    const calls = tiktokApi();
    const [row] = await db.select().from(schema.channels).where(eq(schema.channels.id, ch.id));
    const token = await accessToken(contextOf(row));
    expect(token).toBe("fresh");
    expect(calls[0].body).toMatchObject({ grant_type: "refresh_token", refresh_token: "rt", client_key: "ck" });
    const [saved] = await db.select().from(schema.channels).where(eq(schema.channels.id, ch.id));
    expect(saved.secrets).not.toContain("fresh");
    expect(JSON.parse(open(saved.secrets)!)).toMatchObject({ accessToken: "fresh", refreshToken: "rt2" });
  });

  it("asks for creator info first and posts with an allowed privacy level", async () => {
    const calls = tiktokApi({ privacy: ["SELF_ONLY"] });
    const [row] = await db.select().from(schema.channels).where(eq(schema.channels.id, ch.id));
    const r = await tiktok.publish!(contextOf(row), { caption: "New drop", media: [{ url: "https://cdn.example/v.mp4", type: "video" }] });
    expect(r).toMatchObject({ externalId: "v_pub_1", pending: true });
    const order = calls.map((c) => c.url.split("/v2/")[1]);
    expect(order.indexOf("post/publish/creator_info/query/")).toBeLessThan(order.indexOf("post/publish/video/init/"));
    const init = calls.find((c) => c.url.includes("/video/init/"))!.body as { post_info: { privacy_level: string; disable_duet: boolean }; source_info: { source: string } };
    expect(init.post_info).toMatchObject({ privacy_level: "SELF_ONLY", disable_duet: true });
    expect(init.source_info.source).toBe("PULL_FROM_URL");
  });

  it("posts pictures as a TikTok photo post", async () => {
    const calls = tiktokApi({ privacy: ["PUBLIC_TO_EVERYONE", "SELF_ONLY"] });
    const [row] = await db.select().from(schema.channels).where(eq(schema.channels.id, ch.id));
    await tiktok.publish!(contextOf(row), { caption: "Lookbook\nSwipe →", media: [{ url: "https://cdn.example/1.jpg", type: "image" }, { url: "https://cdn.example/2.jpg", type: "image" }] });
    const init = calls.find((c) => c.url.includes("/content/init/"))!.body as { media_type: string; post_info: { privacy_level: string; title: string }; source_info: { photo_images: string[] } };
    expect(init).toMatchObject({ media_type: "PHOTO", post_info: { privacy_level: "PUBLIC_TO_EVERYONE", title: "Lookbook" } });
    expect(init.source_info.photo_images).toHaveLength(2);
  });

  it("reports TikTok's refusal clearly", async () => {
    tiktokApi({ initError: "spam_risk_too_many_posts" });
    const [row] = await db.select().from(schema.channels).where(eq(schema.channels.id, ch.id));
    await expect(tiktok.publish!(contextOf(row), { caption: "x", media: [{ url: "https://cdn.example/v.mp4", type: "video" }] })).rejects.toThrow(/TikTok refused/);
  });

  it("follows a scheduled post until TikTok confirms it, then links to it", async () => {
    const [post] = await db.insert(schema.posts).values({ businessId: biz, caption: "Out now", media: [{ url: "https://cdn.example/v.mp4", type: "video" }], channelIds: [ch.id], status: "scheduled", scheduledAt: new Date() }).returning();
    tiktokApi({ privacy: ["SELF_ONLY"] });
    await publishPost(post.id);
    let [p] = await db.select().from(schema.posts).where(eq(schema.posts.id, post.id));
    expect(p.status).toBe("publishing");
    expect(p.results[ch.id]).toMatchObject({ pending: true, externalId: "v_pub_1" });
    await runJob({ kind: "post.tiktok", payload: { postId: post.id, channelId: ch.id }, businessId: biz } as never);
    [p] = await db.select().from(schema.posts).where(eq(schema.posts.id, post.id));
    expect(p.status).toBe("published");
    expect(p.results[ch.id]).toMatchObject({ ok: true, url: "https://www.tiktok.com/@tokco/video/7123" });
    expect(p.results[ch.id].pending).toBeUndefined();
  });

  it("records a failure that arrives by webhook", async () => {
    const [post] = await db.insert(schema.posts).values({ businessId: biz, caption: "x", channelIds: [ch.id], status: "publishing", results: { [ch.id]: { ok: true, externalId: "v_pub_fail", pending: true } } }).returning();
    const handled = await handlePublishWebhook({ event: "post.publish.failed", user_openid: ch.externalId, content: JSON.stringify({ publish_id: "v_pub_fail", reason: "file_format_check_failed" }) });
    expect(handled).toBe(true);
    const [p] = await db.select().from(schema.posts).where(eq(schema.posts.id, post.id));
    expect(p.status).toBe("failed");
    expect(p.results[ch.id]).toMatchObject({ ok: false, error: "file_format_check_failed" });
  });
});

describe("sign-in state", () => {
  it("only accepts the state with the same browser's nonce, for the same provider", async () => {
    const { state, nonce } = await makeState({ businessId: biz, userId: "u1", provider: "tiktok" });
    expect(await readState(state, nonce, "tiktok")).toEqual({ businessId: biz, userId: "u1" });
    expect(await readState(state, "other", "tiktok")).toBeNull();
    expect(await readState(state, nonce, "meta")).toBeNull();
    expect(await readState(state + "x", nonce, "tiktok")).toBeNull();
  });
});
