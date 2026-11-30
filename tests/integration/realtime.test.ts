import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// The SSE route reads the session cookie through next/headers: give each request its own cookie jar.
const jar = vi.hoisted(() => ({ cookies: new Map<string, string>() }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: (n: string) => (jar.cookies.has(n) ? { name: n, value: jar.cookies.get(n)! } : undefined) }),
}));

import { db, pool, schema } from "@/db";
import { GET as realtimeGET } from "@/app/api/realtime/route";
import { GET as widgetStreamGET } from "@/app/api/widget/[key]/stream/route";
import { handleInbound, handoff, sendMessage } from "@/lib/conversations";
import { createAccount } from "@/lib/onboarding";
import { compact, parseEvent, type RealtimeEvent } from "@/lib/realtime/events";
import { hub, RealtimeHub } from "@/lib/realtime/hub";
import { eventsSince, publish } from "@/lib/realtime/publish";
import { visitorFilter } from "@/lib/realtime/widget";

let A: { business: string; user: string; key: string };
let B: { business: string; user: string; key: string };

async function makeBusiness(name: string) {
  const { business, user } = await createAccount({ name: "Owner", email: `${randomUUID()}@example.com`, passwordHash: "x", businessName: name, industry: "retail" });
  const [ch] = await db.select().from(schema.channels).where(and(eq(schema.channels.businessId, business.id), eq(schema.channels.kind, "webchat")));
  return { business: business.id, user: user.id, key: ch.externalId };
}

async function signedIn(userId: string) {
  const token = await new SignJWT({ sub: userId, v: 1 }).setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("1h").sign(new TextEncoder().encode(process.env.AUTH_SECRET));
  jar.cookies = new Map([["seseo", token]]);
}

/** Reads an SSE response until `done(text)` is true (or times out), then aborts it. */
async function readStream(res: Response, ctrl: AbortController, done: (text: string) => boolean, ms = 5000) {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let text = "";
  const deadline = Date.now() + ms;
  while (!done(text) && Date.now() < deadline) {
    const r = await Promise.race([reader.read(), new Promise<{ done: true; value: undefined }>((ok) => setTimeout(() => ok({ done: true, value: undefined }), deadline - Date.now()))]);
    if (r.done) break;
    text += dec.decode(r.value);
  }
  ctrl.abort();
  await reader.cancel().catch(() => {});
  return text;
}
const frames = (text: string): Array<{ id?: number; type: string; [k: string]: unknown }> =>
  text
    .split("\n\n")
    .map((f) => ({ id: /^id: (\d+)$/m.exec(f)?.[1], data: /^data: (.*)$/m.exec(f)?.[1] }))
    .filter((f) => f.data)
    .map((f) => ({ id: f.id ? Number(f.id) : undefined, ...(JSON.parse(f.data!) as { type: string; [k: string]: unknown }) }));
const until = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
};

beforeAll(async () => {
  A = await makeBusiness("Live Shop A");
  B = await makeBusiness("Live Shop B");
});
afterAll(async () => {
  await hub().close();
  await pool.end();
});

describe("NOTIFY payloads", () => {
  it("are small and flat: long text cut, objects and nulls dropped", () => {
    const c = compact({ c: "conv", name: "x".repeat(500), nested: { secret: 1 }, n: 3, on: false, gone: null });
    expect(c).toEqual({ c: "conv", name: expect.stringMatching(/^x{119}…$/), n: 3, on: false });
    expect(parseEvent("not json")).toBeNull();
    expect(parseEvent(JSON.stringify({ id: 1, b: "x", type: "typing", data: {} }))?.type).toBe("typing");
  });

  it("reach only the subscribers of their own business (no cross-business leaks)", async () => {
    const h = new RealtimeHub(process.env.DATABASE_URL);
    await h.ready();
    const gotA: RealtimeEvent[] = [];
    const gotB: RealtimeEvent[] = [];
    const offA = h.subscribe(A.business, (e) => gotA.push(e));
    const offB = h.subscribe(B.business, (e) => gotB.push(e));
    await publish(B.business, "message.created", { c: "conv-of-B", m: "msg-of-B" });
    await publish(A.business, "conversation.handoff", { c: "conv-of-A", reason: "Asked for a person" });
    await until(() => gotA.length >= 1 && gotB.length >= 1);
    expect(gotA.map((e) => e.data.c)).toEqual(["conv-of-A"]);
    expect(gotB.map((e) => e.data.c)).toEqual(["conv-of-B"]);
    expect(gotA.every((e) => e.b === A.business)).toBe(true);
    offA();
    offB();
    await h.close();
  });

  it("replay by Last-Event-ID returns only that business's events", async () => {
    const before = (await publish(A.business, "typing", { c: "x", on: true }))!;
    await publish(B.business, "message.created", { c: "b-only" });
    await publish(A.business, "message.created", { c: "a-only" });
    const missed = await eventsSince(A.business, before);
    expect(missed.map((e) => e.data.c)).toEqual(["a-only"]);
  });

  it("conversations.ts announces new chats, messages, drafts and hand-overs for the right business", async () => {
    const since = (await publish(A.business, "typing", { c: "-", on: false }))!;
    const r = await handleInbound({ type: "message", channelKind: "webchat", channelExternalId: A.key, from: { handle: `v_${randomUUID().replace(/-/g, "")}`, name: "Ngozi" }, externalId: randomUUID(), text: "hello", attachments: [], at: new Date() });
    await sendMessage(r.conversationId!, { text: "Draft for approval" }, { author: "ai", draft: true });
    await handoff(r.conversationId!, "Asked for a manager");
    const events = await eventsSince(A.business, since);
    const types = events.map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(["conversation.created", "message.created", "approval.waiting", "conversation.handoff"]));
    expect(events.find((e) => e.type === "conversation.created")?.data).toMatchObject({ c: r.conversationId, name: "Ngozi", channel: "webchat", pg: false });
    expect(events.every((e) => e.b === A.business)).toBe(true);
    // Nothing about A's chat landed in B's stream.
    expect((await eventsSince(B.business, since)).some((e) => e.data.c === r.conversationId)).toBe(false);
  });

  it("marks the agent playground's test chat so it raises no toast or alert", async () => {
    const since = (await publish(A.business, "typing", { c: "-", on: false }))!;
    const r = await handleInbound({ type: "message", channelKind: "webchat", channelExternalId: A.key, from: { handle: `playground-${A.user}`, name: "Test customer" }, externalId: randomUUID(), text: "hi", attachments: [], at: new Date() });
    await handoff(r.conversationId!, "testing");
    const events = await eventsSince(A.business, since);
    expect(events.find((e) => e.type === "conversation.created")?.data.pg).toBe(true);
    expect(events.find((e) => e.type === "conversation.handoff")?.data.pg).toBe(true);
  });
});

describe("GET /api/realtime (dashboard stream)", () => {
  it("refuses without a valid session", async () => {
    jar.cookies = new Map();
    expect((await realtimeGET(new Request("http://localhost/api/realtime"))).status).toBe(401);
    jar.cookies = new Map([["seseo", "forged.token.value"]]);
    expect((await realtimeGET(new Request("http://localhost/api/realtime"))).status).toBe(401);
  });

  it("streams the signed-in person's business only, with a heartbeat-ready event stream", async () => {
    await signedIn(A.user);
    const ctrl = new AbortController();
    const res = await realtimeGET(new Request("http://localhost/api/realtime", { signal: ctrl.signal }));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("cache-control")).toContain("no-transform");
    const reading = readStream(res, ctrl, (t) => t.includes('"c":"mine"'));
    await until(() => hub().subscriberCount > 0);
    await new Promise((r) => setTimeout(r, 100));
    await publish(B.business, "message.created", { c: "theirs" });
    await publish(A.business, "message.created", { c: "mine" });
    const text = await reading;
    expect(text).toMatch(/^retry: 3000/);
    const got = frames(text);
    expect(got.map((f) => f.type)).toContain("ready");
    expect(got.some((f) => f.c === "mine" && typeof f.id === "number")).toBe(true);
    expect(text).not.toContain("theirs");
  });

  it("replays what was missed after Last-Event-ID, for this business only", async () => {
    await signedIn(A.user);
    const last = (await publish(A.business, "typing", { c: "-", on: false }))!;
    await publish(A.business, "message.created", { c: "missed-a" });
    await publish(B.business, "message.created", { c: "missed-b" });
    const ctrl = new AbortController();
    const res = await realtimeGET(new Request("http://localhost/api/realtime", { signal: ctrl.signal, headers: { "last-event-id": String(last) } }));
    const text = await readStream(res, ctrl, (t) => t.includes('"type":"ready"'));
    const got = frames(text);
    expect(got.filter((f) => f.type !== "ready").map((f) => f.c)).toEqual(["missed-a"]);
  });

  it("follows the business the person switched to, and only one they belong to", async () => {
    // A's owner asks for B's business through the business cookie: ignored, stays on A.
    await signedIn(A.user);
    jar.cookies.set("seseo_biz", B.business);
    const ctrl = new AbortController();
    const res = await realtimeGET(new Request("http://localhost/api/realtime", { signal: ctrl.signal }));
    const reading = readStream(res, ctrl, (t) => t.includes('"c":"a-again"'));
    await new Promise((r) => setTimeout(r, 150));
    await publish(B.business, "message.created", { c: "b-secret" });
    await publish(A.business, "message.created", { c: "a-again" });
    const text = await reading;
    expect(text).toContain("a-again");
    expect(text).not.toContain("b-secret");
  });
});

describe("website chat stream", () => {
  it("tells a visitor about their own chat only, never other chats, drafts or text", async () => {
    const f = visitorFilter(async () => "conv-1");
    const ev = (type: RealtimeEvent["type"], data: Record<string, unknown>): RealtimeEvent => ({ id: 1, b: "b", type, data, at: "" });
    expect(await f(ev("message.created", { c: "conv-2", m: "x" }))).toBeNull();
    expect(await f(ev("message.created", { c: "conv-1", m: "x" }))).toEqual({ type: "update" });
    expect(await f(ev("approval.waiting", { c: "conv-1", draft: true }))).toBeNull();
    expect(await f(ev("message.updated", { c: "conv-1", draft: true }))).toBeNull();
    expect(await f(ev("typing", { c: "conv-1", on: true }))).toEqual({ type: "typing", on: true });
    expect(await f(ev("typing", { c: "conv-2", on: true }))).toBeNull();
    expect(await f(ev("conversation.handoff", { c: "conv-1", reason: "internal note" }))).toBeNull();
  });

  it("rejects unknown chats and malformed visitors, and streams a known visitor's updates", async () => {
    const ps = (key: string) => ({ params: Promise.resolve({ key }) });
    expect((await widgetStreamGET(new Request("http://localhost/api/widget/nope/stream?visitor=" + "a".repeat(30)), ps("nope"))).status).toBe(404);
    expect((await widgetStreamGET(new Request(`http://localhost/api/widget/${A.key}/stream?visitor=bad`), ps(A.key))).status).toBe(422);
    const visitor = `v_${randomUUID().replace(/-/g, "")}`;
    const r = await handleInbound({ type: "message", channelKind: "webchat", channelExternalId: A.key, from: { handle: visitor }, externalId: randomUUID(), text: "price?", attachments: [], at: new Date() });
    const ctrl = new AbortController();
    const res = await widgetStreamGET(new Request(`http://localhost/api/widget/${A.key}/stream?visitor=${visitor}`, { signal: ctrl.signal, headers: { origin: "https://shop.example" } }), ps(A.key));
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://shop.example");
    const reading = readStream(res, ctrl, (t) => t.includes('"type":"update"'));
    await new Promise((x) => setTimeout(x, 150));
    await publish(A.business, "typing", { c: r.conversationId!, on: true });
    await sendMessage(r.conversationId!, { text: "It is ₦5,000" }, { author: "ai" });
    const text = await reading;
    const got = frames(text);
    expect(got).toContainEqual(expect.objectContaining({ type: "typing", on: true }));
    expect(got).toContainEqual(expect.objectContaining({ type: "update" }));
    expect(text).not.toContain("₦5,000");
    expect(text).not.toContain(r.conversationId!);
  });
});
