import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { db, pool, schema } from "@/db";
import { connectPages, listPages, metaAuthorizeUrl, metaUserToken } from "@/lib/channels/meta-connect";
import { createAccount } from "@/lib/onboarding";
import { open } from "@/lib/secret-box";

let biz: string;
let other: string;
const PAGE = `PG${randomUUID().slice(0, 6)}`;
const IG = `IGB${randomUUID().slice(0, 6)}`;

beforeAll(async () => {
  biz = (await createAccount({ name: "O", email: `${randomUUID()}@example.com`, passwordHash: "x", businessName: "FB Co", industry: "retail" })).business.id;
  other = (await createAccount({ name: "O", email: `${randomUUID()}@example.com`, passwordHash: "x", businessName: "Other", industry: "retail" })).business.id;
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
afterAll(() => pool.end());

function facebook() {
  const calls: string[] = [];
  vi.stubEnv("SESEO_DELIVERY", "live");
  vi.stubEnv("META_APP_ID", "app123");
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push(`${init.method ?? "GET"} ${url}`);
    if (url.includes("oauth/access_token") && url.includes("fb_exchange_token")) return Response.json({ access_token: "LONG_USER" });
    if (url.includes("oauth/access_token")) return Response.json({ access_token: "SHORT_USER" });
    if (url.includes("me/accounts")) return Response.json({ data: [{ id: PAGE, name: "FB Co Lagos", access_token: "PAGE_TOKEN", instagram_business_account: { id: IG, username: "fbco.ng" } }] });
    if (url.includes("subscribed_apps")) return Response.json({ success: true });
    return new Response("{}", { status: 404 });
  });
  return calls;
}

describe("Continue with Facebook", () => {
  it("asks for the messaging, comments and publishing permissions", () => {
    vi.stubEnv("META_APP_ID", "app123");
    const u = new URL(metaAuthorizeUrl("STATE"));
    expect(u.searchParams.get("client_id")).toBe("app123");
    expect(u.searchParams.get("scope")).toContain("instagram_manage_messages");
    expect(u.searchParams.get("scope")).toContain("pages_messaging");
    expect(u.searchParams.get("state")).toBe("STATE");
  });

  it("swaps the code for a long-lived token, lists Pages, subscribes them and saves both channels", async () => {
    const calls = facebook();
    const token = await metaUserToken("CODE");
    expect(token).toBe("LONG_USER");
    const pages = await listPages(token);
    const r = await connectPages(biz, pages);
    expect(r.done).toEqual(["Facebook · FB Co Lagos", "Instagram · @fbco.ng"]);
    expect(calls.some((c) => c.startsWith("POST") && c.includes(`${PAGE}/subscribed_apps`))).toBe(true);
    const chans = await db.select().from(schema.channels).where(eq(schema.channels.businessId, biz));
    const fb = chans.find((c) => c.kind === "messenger")!;
    const ig = chans.find((c) => c.kind === "instagram")!;
    expect(fb.externalId).toBe(PAGE);
    expect(ig).toMatchObject({ externalId: IG, config: { login: "facebook", handle: "fbco.ng" } });
    expect(fb.secrets).not.toContain("PAGE_TOKEN");
    expect(JSON.parse(open(fb.secrets)!).accessToken).toBe("PAGE_TOKEN");
    // Reconnecting updates the same channels rather than duplicating them.
    await connectPages(biz, pages);
    expect((await db.select().from(schema.channels).where(and(eq(schema.channels.businessId, biz), eq(schema.channels.kind, "messenger"))))).toHaveLength(1);
  });

  it("won't take over a Page another business already connected", async () => {
    facebook();
    const r = await connectPages(other, await listPages("LONG_USER"));
    expect(r.done).toEqual([]);
    expect(r.problems[0]).toMatch(/already connected to another business/);
  });
});
