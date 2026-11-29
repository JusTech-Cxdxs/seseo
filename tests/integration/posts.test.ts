import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { db, pool, schema } from "@/db";
import { contextOf } from "@/lib/channels";
import { dryRunLog } from "@/lib/channels/http";
import { waitForContainer } from "@/lib/channels/meta";
import { ChannelError } from "@/lib/channels/types";
import { createAccount } from "@/lib/onboarding";
import { markPosted, publishPost } from "@/lib/posts";
import { seal } from "@/lib/secret-box";

let biz: string;
let ig: typeof schema.channels.$inferSelect;
let fb: typeof schema.channels.$inferSelect;
let tt: typeof schema.channels.$inferSelect;

beforeAll(async () => {
  const a = await createAccount({ name: "O", email: `${randomUUID()}@example.com`, passwordHash: "x", businessName: "Post Co", industry: "fashion" });
  biz = a.business.id;
  await db.update(schema.businesses).set({ briefTo: { email: "owner@example.com" } }).where(eq(schema.businesses.id, biz));
  [ig, fb, tt] = await db
    .insert(schema.channels)
    .values([
      { businessId: biz, kind: "instagram", name: "IG", externalId: `IG${randomUUID().slice(0, 6)}`, secrets: seal(JSON.stringify({ accessToken: "t" })) },
      { businessId: biz, kind: "messenger", name: "FB Page", externalId: `FB${randomUUID().slice(0, 6)}`, secrets: seal(JSON.stringify({ accessToken: "t" })) },
      { businessId: biz, kind: "tiktok", name: "TikTok", externalId: `TT${randomUUID().slice(0, 6)}`, config: { publishMode: "remind" } },
    ])
    .returning();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
afterAll(() => pool.end());

async function post(values: Partial<typeof schema.posts.$inferInsert>) {
  const [p] = await db.insert(schema.posts).values({ businessId: biz, caption: "New adire sets are in! 📩 DM to order", status: "scheduled", scheduledAt: new Date(), channelIds: [], ...values }).returning();
  return p;
}
const reread = async (id: string) => (await db.select().from(schema.posts).where(eq(schema.posts.id, id)))[0];

describe("publishing", () => {
  it("posts one picture to Instagram and a Facebook Page", async () => {
    dryRunLog.length = 0;
    const p = await post({ channelIds: [ig.id, fb.id], media: [{ url: "https://cdn.example/a.jpg", type: "image" }] });
    await publishPost(p.id);
    const after = await reread(p.id);
    expect(after.status).toBe("published");
    expect(after.results[ig.id].ok && after.results[fb.id].ok).toBe(true);
    expect(dryRunLog.some((c) => c.url.includes(`${ig.externalId}/media_publish`))).toBe(true);
    expect(dryRunLog.some((c) => c.url.includes(`${fb.externalId}/photos`))).toBe(true);
  });

  it("makes an Instagram carousel for several pictures", async () => {
    dryRunLog.length = 0;
    const p = await post({ channelIds: [ig.id], media: [1, 2, 3].map((i) => ({ url: `https://cdn.example/${i}.jpg`, type: "image" as const })) });
    await publishPost(p.id);
    const creates = dryRunLog.filter((c) => c.url.endsWith(`${ig.externalId}/media`)).map((c) => c.body as Record<string, unknown>);
    expect(creates.filter((b) => b.is_carousel_item)).toHaveLength(3);
    expect(creates.find((b) => b.media_type === "CAROUSEL")).toBeTruthy();
    expect((await reread(p.id)).status).toBe("published");
  });

  it("sends the owner a reminder where the platform won't let apps post (TikTok before audit)", async () => {
    dryRunLog.length = 0;
    const p = await post({ channelIds: [tt.id], media: [{ url: "https://cdn.example/clip.mp4", type: "video" }] });
    await publishPost(p.id);
    expect((await reread(p.id)).status).toBe("reminder_sent");
    const mail = dryRunLog.find((c) => c.url === "smtp://dry-run")?.body as { subject: string; text: string };
    expect(mail.subject).toMatch(/Time to post on TikTok/);
    expect(mail.text).toContain("New adire sets are in!");
    // The owner posts by hand and records it.
    const done = await markPosted(biz, p.id, tt.id, "https://www.tiktok.com/@shop/video/1");
    expect(done?.status).toBe("published");
    expect(done?.results[tt.id]).toMatchObject({ ok: true, externalId: "manual" });
  });

  it("retries only the channels that failed", async () => {
    const p = await post({ channelIds: [ig.id, fb.id], media: [{ url: "https://cdn.example/a.jpg", type: "image" }], results: { [fb.id]: { ok: true, externalId: "already" } } });
    dryRunLog.length = 0;
    await publishPost(p.id);
    expect(dryRunLog.some((c) => c.url.includes(`${fb.externalId}/photos`))).toBe(false);
    expect((await reread(p.id)).results[fb.id].externalId).toBe("already");
  });

  it("stops at the daily posting limit per account", async () => {
    vi.stubEnv("DAILY_POST_LIMIT", "1");
    const p = await post({ channelIds: [fb.id], caption: "one more" });
    await publishPost(p.id);
    const after = await reread(p.id);
    expect(after.results[fb.id]).toMatchObject({ ok: false });
    expect(after.results[fb.id].error).toMatch(/Daily limit/);
  });
});

describe("Instagram video processing", () => {
  const ctx = () => ({ ...contextOf(ig), secrets: { accessToken: "t" } });
  it("waits while Meta processes the video, then continues", async () => {
    vi.stubEnv("SESEO_DELIVERY", "live");
    let n = 0;
    vi.stubGlobal("fetch", async () => Response.json({ status_code: ++n < 3 ? "IN_PROGRESS" : "FINISHED" }));
    await waitForContainer(ctx(), "C1", { delayMs: 1 });
    expect(n).toBe(3);
  });
  it("gives up cleanly on a broken file, and asks the queue to retry a slow one", async () => {
    vi.stubEnv("SESEO_DELIVERY", "live");
    vi.stubGlobal("fetch", async () => Response.json({ status_code: "ERROR", status: "Unsupported format" }));
    await expect(waitForContainer(ctx(), "C2", { delayMs: 1 })).rejects.toMatchObject({ retryable: false });
    vi.stubGlobal("fetch", async () => Response.json({ status_code: "IN_PROGRESS" }));
    const e = await waitForContainer(ctx(), "C3", { tries: 2, delayMs: 1 }).catch((x) => x);
    expect(e).toBeInstanceOf(ChannelError);
    expect(e.retryable).toBe(true);
  });
});
