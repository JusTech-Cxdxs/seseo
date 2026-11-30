import { createECDH, randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { db, pool, schema } from "@/db";
import { alertTeam } from "@/lib/notify";
import { createAccount } from "@/lib/onboarding";
import { deliverAlert, getPrefs, listSubscriptions, recipients, removeSubscription, saveSubscription, setPrefs, validSubscription } from "@/lib/push";
import { b64u, decryptPayload, generateVapidKeys, type PushTransport } from "@/lib/push/webpush";

let biz: string;
let other: string;
let owner: string;
let agent: string;
let viewer: string;
let account: string;

function device() {
  const ua = createECDH("prime256v1");
  ua.generateKeys();
  const auth = Buffer.from(randomUUID().replace(/-/g, "").slice(0, 32), "hex");
  return { ua, auth, sub: { endpoint: `https://fcm.googleapis.com/fcm/send/${randomUUID()}`, keys: { p256dh: b64u.encode(ua.getPublicKey()), auth: b64u.encode(auth) } } };
}

beforeAll(async () => {
  const keys = generateVapidKeys();
  process.env.VAPID_PUBLIC_KEY = keys.publicKey;
  process.env.VAPID_PRIVATE_KEY = keys.privateKey;
  process.env.VAPID_SUBJECT = "mailto:ops@example.com";
  const { business, user, account: acc } = await createAccount({ name: "Owner", email: `${randomUUID()}@example.com`, passwordHash: "x", businessName: "Push Co", industry: "retail" });
  biz = business.id;
  owner = user.id;
  account = acc.id;
  const [b2] = await db.insert(schema.businesses).values({ accountId: account, name: "Second shop", slug: `second-${randomUUID().slice(0, 6)}` }).returning();
  other = b2.id;
  const mk = async (role: string, businessIds: string[] = []) => {
    const [u] = await db.insert(schema.users).values({ email: `${randomUUID()}@example.com`, name: role, passwordHash: "x" }).returning();
    await db.insert(schema.memberships).values({ userId: u.id, accountId: account, role, businessIds });
    return u.id;
  };
  agent = await mk("agent", [other]); // works in the second shop only
  viewer = await mk("viewer");
});
afterEach(() => {
  delete process.env.SESEO_DELIVERY;
});
afterAll(async () => {
  delete process.env.VAPID_PUBLIC_KEY;
  delete process.env.VAPID_PRIVATE_KEY;
  await pool.end();
});

describe("push subscriptions", () => {
  it("validates what the browser sends", () => {
    const { sub } = device();
    expect(validSubscription(sub)).toBe(true);
    expect(validSubscription({ ...sub, endpoint: "http://insecure.example/x" })).toBe(false);
    expect(validSubscription({ ...sub, keys: { ...sub.keys, auth: "<script>" } })).toBe(false);
    expect(validSubscription(null)).toBe(false);
  });

  it("saves one row per device, moves a device to whoever signs in on it, and removes it", async () => {
    const { sub } = device();
    await saveSubscription(owner, sub, "Chrome on Android");
    await saveSubscription(owner, sub, "Chrome on Android");
    expect((await listSubscriptions(owner)).filter((s) => s.endpoint === sub.endpoint)).toHaveLength(1);
    await saveSubscription(viewer, sub, "Shared tablet");
    expect((await listSubscriptions(owner)).some((s) => s.endpoint === sub.endpoint)).toBe(false);
    expect((await listSubscriptions(viewer)).find((s) => s.endpoint === sub.endpoint)?.label).toBe("Shared tablet");
    expect(await removeSubscription(owner, sub.endpoint)).toBe(0); // not theirs any more
    expect(await removeSubscription(viewer, sub.endpoint)).toBe(1);
    await expect(saveSubscription(owner, { endpoint: "nope", keys: { p256dh: "", auth: "" } })).rejects.toThrow();
  });

  it("keeps each person's alert choices, with sensible defaults", async () => {
    expect(await getPrefs(owner)).toMatchObject({ handover: true, approval: true, transfer: true, brief: true, new_chat: false });
    await setPrefs(owner, { brief: false, new_chat: true, bogus: true } as Record<string, boolean>);
    const p = await getPrefs(owner);
    expect(p).toMatchObject({ brief: false, new_chat: true });
    expect("bogus" in p).toBe(false);
    await setPrefs(owner, { brief: true, new_chat: false });
  });
});

describe("who gets an alert", () => {
  it("only people who can open the business and act on it, and who want it", async () => {
    expect(await recipients(biz, "handover")).toEqual([owner]); // the agent only works in the other shop; viewers cannot reply
    expect((await recipients(other, "handover")).sort()).toEqual([owner, agent].sort());
    expect((await recipients(biz, "brief")).sort()).toEqual([owner, viewer].sort());
    expect(await recipients(other, "transfer")).toEqual([owner]); // confirming money needs payments.confirm
    await setPrefs(viewer, { brief: false });
    expect(await recipients(biz, "brief")).toEqual([owner]);
    await setPrefs(viewer, { brief: true });
  });
});

describe("sending", () => {
  it("encrypts each alert for each device, and drops devices that unsubscribed", async () => {
    await db.delete(schema.pushSubscriptions).where(eq(schema.pushSubscriptions.userId, owner));
    const phone = device();
    const laptop = device();
    await saveSubscription(owner, phone.sub, "phone");
    await saveSubscription(owner, laptop.sub, "laptop");
    const [contact] = await db.insert(schema.contacts).values({ businessId: biz, name: "Chioma" }).returning();
    const [ch] = await db.select().from(schema.channels).where(eq(schema.channels.businessId, biz));
    const [conv] = await db.insert(schema.conversations).values({ businessId: biz, channelId: ch.id, contactId: contact.id }).returning();
    const bodies = new Map<string, Uint8Array>();
    const transport: PushTransport = async (url, init) => {
      bodies.set(url, init.body);
      return { status: url === laptop.sub.endpoint ? 410 : 201, text: async () => "" };
    };
    const r = await deliverAlert({ businessId: biz, type: "handover", conversationId: conv.id, reason: "Asked for a refund" }, { transport });
    expect(r).toEqual({ sent: 1, failed: 0, removed: 1 });
    const msg = JSON.parse(decryptPayload(Buffer.from(bodies.get(phone.sub.endpoint)!), phone.ua.getPrivateKey(), phone.auth).toString());
    expect(msg).toMatchObject({ title: "Chioma needs a person", url: `/app/c/${conv.id}`, type: "handover" });
    expect(msg.body).toContain("Asked for a refund");
    expect((await listSubscriptions(owner)).map((s) => s.label)).toEqual(["phone"]);
  });

  it("records instead of sending in dry-run, and skips without VAPID keys", async () => {
    const { dryRunLog } = await import("@/lib/channels/http");
    dryRunLog.length = 0;
    const r = await deliverAlert({ businessId: biz, type: "brief", body: "Yesterday: ₦1,200,000 in sales" });
    expect(r.sent).toBeGreaterThan(0);
    expect(dryRunLog.some((c) => (c.body as { push?: { title: string } }).push?.title.startsWith("Your money brief"))).toBe(true);
    const saved = process.env.VAPID_PRIVATE_KEY;
    delete process.env.VAPID_PRIVATE_KEY;
    expect(await deliverAlert({ businessId: biz, type: "brief" })).toMatchObject({ skipped: expect.any(String) });
    expect(await alertTeam(biz, "brief")).toBeNull();
    process.env.VAPID_PRIVATE_KEY = saved;
  });

  it("queues alerts from the escalation paths once per event", async () => {
    await alertTeam(biz, "handover", { conversationId: "c1", dedupe: "handover:c1:1" });
    await alertTeam(biz, "handover", { conversationId: "c1", dedupe: "handover:c1:1" });
    const jobs = await db.execute(sql`select payload from jobs where kind = 'push.send' and dedupe_key = 'push:handover:c1:1'`);
    expect(jobs.rows).toHaveLength(1);
    expect(jobs.rows[0].payload).toMatchObject({ businessId: biz, type: "handover", conversationId: "c1" });
  });
});
