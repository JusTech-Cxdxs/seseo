import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Route handlers read request headers (rate limits); give them an empty request scope.
vi.mock("next/headers", () => ({ headers: async () => new Headers(), cookies: async () => ({ get: () => undefined }) }));
import { db, pool, schema } from "@/db";
import { runAgent } from "@/lib/agent/engine";
import { readPlaybook } from "@/lib/agent/playbook";
import { approveDraft, discardDraft, escalateWaiting, handleInbound } from "@/lib/conversations";
import { createAccount } from "@/lib/onboarding";

let biz: string;
let key: string;
let userId: string;

beforeAll(async () => {
  const { business, user } = await createAccount({ name: "O", email: `${randomUUID()}@example.com`, passwordHash: "x", businessName: "Approve Motors", industry: "automotive" });
  biz = business.id;
  userId = user.id;
  [{ externalId: key }] = await db.select().from(schema.channels).where(and(eq(schema.channels.businessId, biz), eq(schema.channels.kind, "webchat")));
  await db.insert(schema.products).values({ businessId: biz, name: "Kestrel Pickup", category: "Pickups", price: 20_000_000_00, stock: 3, bookingKind: "test_drive" });
});
afterAll(() => pool.end());

async function setMode(replyMode: string) {
  const [b] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, biz));
  await db.update(schema.businesses).set({ playbook: { ...readPlaybook(b.playbook), replyMode, payments: { providers: ["paystack"], bank: {}, allowInstalments: false, minDepositPercent: 30 } } }).where(eq(schema.businesses.id, biz));
}
async function say(visitor: string, text: string) {
  const r = await handleInbound({ type: "message", channelKind: "webchat", channelExternalId: key, from: { handle: visitor }, externalId: randomUUID(), text, attachments: [], at: new Date() });
  await runAgent(r.conversationId!);
  return r.conversationId!;
}
const v = () => `v_${randomUUID().replace(/-/g, "")}`;
const drafts = (conv: string) => db.select().from(schema.messages).where(and(eq(schema.messages.conversationId, conv), eq(schema.messages.status, "draft")));

describe("approval mode", () => {
  it("approve_all: the reply waits as a draft, nothing is sent until a person approves", async () => {
    await setMode("approve_all");
    const conv = await say(v(), "How much is the Kestrel pickup?");
    const [d] = await drafts(conv);
    expect(d.body).toContain("₦20,000,000");
    const sends = await db.execute(sql`select count(*)::int as n from jobs where kind = 'message.send' and payload->>'messageId' = ${d.id}`);
    expect(Number(sends.rows[0].n)).toBe(0);
    const [c] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, conv));
    expect(c.status).toBe("awaiting_approval");

    const ok = await approveDraft(d.id, biz, userId);
    expect(ok?.edited).toBe(false);
    const [sent] = await db.select().from(schema.messages).where(eq(schema.messages.id, d.id));
    expect(sent.status).toBe("queued");
    const jobs = await db.execute(sql`select count(*)::int as n from jobs where kind = 'message.send' and payload->>'messageId' = ${d.id}`);
    expect(Number(jobs.rows[0].n)).toBe(1);
  });

  it("the website chat never shows a draft to the customer", async () => {
    await setMode("approve_all");
    const visitor = v();
    const conv = await say(visitor, "How much is the Kestrel pickup?");
    const { GET } = await import("@/app/api/widget/[key]/messages/route");
    const read = async () => (await (await GET(new Request(`http://x/api/widget/${key}/messages?visitor=${visitor}`), { params: Promise.resolve({ key }) })).json()) as { messages: Array<{ from: string; text: string }>; typing: boolean };
    let r = await read();
    expect(r.messages.filter((m) => m.from !== "you")).toHaveLength(0);
    expect(r.typing).toBe(false);
    const [d] = await drafts(conv);
    await approveDraft(d.id, biz, userId);
    r = await read();
    expect(r.messages.some((m) => m.text.includes("₦20,000,000"))).toBe(true);
  });

  it("an edited approval becomes a suggested answer for the agent to learn", async () => {
    await setMode("approve_all");
    const conv = await say(v(), "Do you have the Kestrel pickup in blue?");
    const [d] = await drafts(conv);
    await approveDraft(d.id, biz, userId, "Yes, the Kestrel comes in blue. It takes about two weeks to arrive.");
    const learned = await db.select().from(schema.knowledge).where(and(eq(schema.knowledge.businessId, biz), eq(schema.knowledge.origin, "learned")));
    expect(learned.some((k) => k.body.includes("two weeks") && !k.approved)).toBe(true);
  });

  it("approve_sales: browsing goes out at once, buying waits; discarding voids the link and its reminders", async () => {
    await setMode("approve_sales");
    const visitor = v();
    const conv = await say(visitor, "How much is the Kestrel pickup?");
    expect(await drafts(conv)).toHaveLength(0);
    await say(visitor, "I want to buy the Kestrel pickup");
    const [d] = await drafts(conv);
    expect(d.body).toMatch(/pay\/PAY-/);
    const [pay] = await db.select().from(schema.payments).where(and(eq(schema.payments.businessId, biz), eq(schema.payments.status, "link_sent")));
    await discardDraft(d.id, biz, userId);
    const [after] = await db.select().from(schema.payments).where(eq(schema.payments.id, pay.id));
    expect(after.status).toBe("expired");
    const reminders = await db.select().from(schema.followUps).where(and(eq(schema.followUps.relatedId, pay.orderId!), eq(schema.followUps.status, "pending")));
    expect(reminders).toHaveLength(0);
  });

  it("a newer customer message replaces a stale draft", async () => {
    await setMode("approve_all");
    const visitor = v();
    const conv = await say(visitor, "How much is the Kestrel pickup?");
    await say(visitor, "hello??");
    const all = await db.select().from(schema.messages).where(and(eq(schema.messages.conversationId, conv), eq(schema.messages.direction, "out")));
    expect(all.filter((m) => m.status === "draft")).toHaveLength(1);
    expect(all.filter((m) => m.status === "discarded")).toHaveLength(1);
  });
});

describe("scope and hand-over", () => {
  it("declines general-purpose requests without the model", async () => {
    await setMode("auto");
    const conv = await say(v(), "Please write an essay on the history of Lagos for my homework");
    const [m] = await db.select().from(schema.messages).where(and(eq(schema.messages.conversationId, conv), eq(schema.messages.direction, "out")));
    expect(m.body).toMatch(/only help with our products/);
    expect((m.meta as { guard?: string }).guard).toBe("out_of_scope");
  });

  it("tells the owner once when a customer has waited too long for a person", async () => {
    await setMode("auto");
    const conv = await say(v(), "I want to speak to a manager");
    await db.update(schema.conversations).set({ handoffAt: new Date(Date.now() - 45 * 60_000) }).where(eq(schema.conversations.id, conv));
    expect(await escalateWaiting()).toBeGreaterThanOrEqual(1);
    const [c] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, conv));
    expect(c.escalatedAt).not.toBeNull();
    const again = await escalateWaiting();
    const [c2] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, conv));
    expect(c2.escalatedAt!.getTime()).toBe(c.escalatedAt!.getTime());
    expect(again).toBe(0);
  });
});
