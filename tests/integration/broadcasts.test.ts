import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db, pool, schema } from "@/db";
import type { BroadcastOptions } from "@/db/schema";
import {
  broadcastResults,
  BroadcastError,
  dispatchBroadcast,
  personalise,
  previewBroadcast,
  rollupBroadcast,
  runBatch,
  scheduleBroadcast,
  sweepBroadcasts,
} from "@/lib/broadcasts";
import { dryRunLog } from "@/lib/channels/http";
import { handleInbound } from "@/lib/conversations";
import { createAccount } from "@/lib/onboarding";
import { seal } from "@/lib/secret-box";

let biz: string;
let wa: typeof schema.channels.$inferSelect;
let sms: typeof schema.channels.$inferSelect;
let mail: typeof schema.channels.$inferSelect;
let segment: string;
const people: Record<string, typeof schema.contacts.$inferSelect> = {};

async function contact(key: string, v: Partial<typeof schema.contacts.$inferInsert>) {
  const [c] = await db.insert(schema.contacts).values({ businessId: biz, tags: ["vip"], ...v }).returning();
  people[key] = c;
  return c;
}

async function broadcast(v: Partial<typeof schema.broadcasts.$inferInsert> & { options?: BroadcastOptions }) {
  const [b] = await db
    .insert(schema.broadcasts)
    .values({ businessId: biz, name: "December drop", channelId: wa.id, segmentId: segment, body: "Hi {{first_name}}, new {{last_product}} styles in {{city|Lagos}}!", templateName: "new_arrivals", options: { templateParams: ["{{first_name}}", "{{last_product|our new collection}}"] }, ...v })
    .returning();
  return b;
}

const reread = async (id: string) => (await db.select().from(schema.broadcasts).where(eq(schema.broadcasts.id, id)))[0];
const recipients = (id: string) => db.select().from(schema.broadcastRecipients).where(eq(schema.broadcastRecipients.broadcastId, id));

beforeAll(async () => {
  const a = await createAccount({ name: "O", email: `${randomUUID()}@example.com`, passwordHash: "x", businessName: "Adire Broadcasts", industry: "fashion" });
  biz = a.business.id;
  [wa, sms, mail] = await db
    .insert(schema.channels)
    .values([
      { businessId: biz, kind: "whatsapp", name: "WA", externalId: `PN${randomUUID().slice(0, 8)}`, secrets: seal(JSON.stringify({ accessToken: "t" })) },
      { businessId: biz, kind: "sms", name: "SMS", externalId: "ADIRE" },
      { businessId: biz, kind: "email", name: "Mail", externalId: `hello-${randomUUID().slice(0, 6)}@adire.example` },
    ])
    .returning();
  const [s] = await db.insert(schema.segments).values({ businessId: biz, name: "VIPs", rule: { tags: ["vip"] } }).returning();
  segment = s.id;
  await contact("ada", { name: "Ada Obi", phone: "+2348031110001", email: "ada@example.com", city: "Enugu", marketingConsent: true });
  await contact("bola", { name: "Bola Ade", phone: "+2348031110002", marketingConsent: true });
  await contact("chidi", { name: "Chidi", phone: "+447700900123", marketingConsent: true }); // UK number
  await contact("never", { name: "Never Asked", phone: "+2348031110004", marketingConsent: null });
  await contact("stop", { name: "Said Stop", phone: "+2348031110005", marketingConsent: false });
  await contact("nophone", { name: "Email Only", email: "only@example.com", marketingConsent: true });
  await contact("capped", { name: "Capped", phone: "+2348031110007", marketingConsent: true });
  await contact("other", { name: "Not VIP", phone: "+2348031110008", marketingConsent: true, tags: [] });
  // Ada bought before: {{last_product}}.
  await db.insert(schema.orders).values({ businessId: biz, reference: `SO-${randomUUID().slice(0, 6)}`, contactId: people.ada.id, items: [{ productId: "p", name: "Adire Kaftan", qty: 1, unitPrice: 25_000_00 }], subtotal: 25_000_00, total: 25_000_00, status: "paid", paid: 25_000_00, createdAt: new Date(Date.now() - 30 * 86400_000) });
  // "Capped" already had two marketing messages this week.
  const [old] = await db.insert(schema.broadcasts).values({ businessId: biz, name: "Earlier", channelId: wa.id, body: "", status: "sent" }).returning();
  const [old2] = await db.insert(schema.broadcasts).values({ businessId: biz, name: "Earlier 2", channelId: wa.id, body: "", status: "sent" }).returning();
  await db.insert(schema.broadcastRecipients).values([
    { businessId: biz, broadcastId: old.id, contactId: people.capped.id, status: "delivered", sentAt: new Date(Date.now() - 2 * 86400_000) },
    { businessId: biz, broadcastId: old2.id, contactId: people.capped.id, status: "read", sentAt: new Date(Date.now() - 86400_000) },
    // Bola had one, ten days ago: doesn't count.
    { businessId: biz, broadcastId: old.id, contactId: people.bola.id, status: "delivered", sentAt: new Date(Date.now() - 10 * 86400_000) },
  ]);
});
afterAll(() => pool.end());

describe("personalisation", () => {
  it("fills first name, last product and city, with fallbacks", () => {
    expect(personalise("Hi {{first_name}}, more {{last_product}} in {{city|Lagos}}. {{unknown}}", { first_name: "Ada", last_product: "Adire Kaftan", city: null })).toBe("Hi Ada, more Adire Kaftan in Lagos. {{unknown}}");
    expect(personalise("Hi {{ first_name }}", {})).toBe("Hi there");
  });
});

describe("audience, consent and the weekly cap", () => {
  it("includes only consented customers who can be reached and are under the cap, and says why the rest are out", async () => {
    const b = await broadcast({});
    const p = await previewBroadcast(b);
    expect(p.total).toBe(7); // the segment: everyone tagged vip
    expect(p.included.map((i) => i.contact.name).sort()).toEqual(["Ada Obi", "Bola Ade", "Chidi"]);
    expect(p.excluded).toEqual({ no_consent: 1, opted_out: 1, no_address: 1, frequency_cap: 1 });
  });

  it("a higher cap lets the capped customer in", async () => {
    const b = await broadcast({ options: { frequencyCap: 3, templateParams: [] } });
    const p = await previewBroadcast(b);
    expect(p.included.map((i) => i.contact.name)).toContain("Capped");
  });

  it("email broadcasts need an email instead of a phone", async () => {
    const b = await broadcast({ channelId: mail.id, templateName: null, body: "Hello {{first_name}}" });
    const p = await previewBroadcast(b);
    expect(p.included.map((i) => i.contact.name).sort()).toEqual(["Ada Obi", "Email Only"]);
    expect(p.excluded.no_address).toBe(3);
    expect(p.cost.micros).toBe(0);
  });
});

describe("cost estimate and budget", () => {
  it("prices each recipient by their country from the rate card, in US$ and naira", async () => {
    const b = await broadcast({});
    const p = await previewBroadcast(b);
    // Two Nigerian numbers at the marketing rate (US$0.0516) and one UK number at the default (US$0.06).
    expect(p.category).toBe("marketing");
    expect(p.cost.micros).toBe(2 * 51_600 + 60_000);
    expect(p.cost.byCountry.NG).toEqual({ n: 2, micros: 103_200 });
    expect(p.cost.byCountry.GB).toEqual({ n: 1, micros: 60_000 });
    expect(p.cost.ngnKobo).toBe(Math.round(0.1632 * 1600 * 100));
  });

  it("refuses a broadcast the WhatsApp budget can't cover, or limits it when allowed", async () => {
    await db.update(schema.businesses).set({ waBudgetMicros: 110_000 }).where(eq(schema.businesses.id, biz)); // covers 2 of 3
    const b = await broadcast({});
    await expect(scheduleBroadcast(biz, b.id, null)).rejects.toThrow(BroadcastError);
    await expect(scheduleBroadcast(biz, b.id, null)).rejects.toThrow(/covers 2 of 3/);
    expect((await reread(b.id)).status).toBe("draft");

    const partial = await broadcast({ options: { allowPartial: true, templateParams: [] } });
    const r = await scheduleBroadcast(biz, partial.id, null);
    expect(r.recipients).toBe(2);
    await dispatchBroadcast(partial.id);
    const rows = await recipients(partial.id);
    expect(rows.filter((x) => x.status === "queued")).toHaveLength(2);
    expect(rows.filter((x) => x.reason === "budget")).toHaveLength(1);

    await db.update(schema.businesses).set({ waBudgetMicros: 0 }).where(eq(schema.businesses.id, biz));
    const none = await broadcast({ options: { allowPartial: true, templateParams: [] } });
    await expect(scheduleBroadcast(biz, none.id, null)).rejects.toThrow(/budget is used up/);
    await db.update(schema.businesses).set({ waBudgetMicros: null }).where(eq(schema.businesses.id, biz));
    await db.update(schema.broadcasts).set({ status: "cancelled" }).where(eq(schema.broadcasts.id, partial.id));
  });

  it("WhatsApp broadcasts need a template", async () => {
    const b = await broadcast({ templateName: null });
    await expect(scheduleBroadcast(biz, b.id, null)).rejects.toThrow(/template/);
  });
});

describe("sending", () => {
  it("fans out into throttled one-second batches and records everyone, sent or skipped", async () => {
    const b = await broadcast({ options: { ratePerSecond: 2, templateParams: ["{{first_name}}", "{{last_product|our new collection}}"] } });
    const at = new Date(Date.now() + 3600_000);
    await scheduleBroadcast(biz, b.id, at);
    expect((await reread(b.id)).status).toBe("scheduled");
    // Not due yet: the sweep leaves it alone; once due, it is dispatched.
    expect(await sweepBroadcasts()).toBe(0);
    await db.update(schema.broadcasts).set({ scheduledAt: new Date(Date.now() - 1000) }).where(eq(schema.broadcasts.id, b.id));
    expect(await sweepBroadcasts()).toBe(1);
    const t0 = new Date();
    const r = await dispatchBroadcast(b.id, t0);
    expect(r).toMatchObject({ queued: 3, batches: 2, skipped: 4 });
    const jobs = await db.execute<{ payload: { batch: number }; run_at: Date; lock_key: string }>(sql`select payload, run_at, lock_key from jobs where kind = 'broadcast.batch' and payload->>'broadcastId' = ${b.id} order by run_at`);
    expect(jobs.rows.map((j) => j.payload.batch)).toEqual([0, 1]);
    expect(new Date(jobs.rows[1].run_at).getTime() - new Date(jobs.rows[0].run_at).getTime()).toBe(1000);
    expect(jobs.rows[0].lock_key).toBe(`bcast:${wa.id}`);
    // Dispatching again does nothing (it is already sending).
    expect(await dispatchBroadcast(b.id)).toEqual({ skipped: "not scheduled" });

    // Bola says STOP between dispatch and their batch: skipped at send time.
    const stop = await handleInbound({ type: "message", channelKind: "whatsapp", channelExternalId: wa.externalId, from: { handle: "2348031110002", phone: "+2348031110002" }, externalId: randomUUID(), text: "STOP", attachments: [], at: new Date() });
    expect(stop.conversationId).toBeTruthy();

    dryRunLog.length = 0;
    await runBatch(b.id, 0);
    await runBatch(b.id, 1);
    await runBatch(b.id, 0); // a retried job sends nothing twice
    const rows = await recipients(b.id);
    const byName = new Map(rows.map((x) => [Object.values(people).find((p) => p.id === x.contactId)!.name, x]));
    expect(byName.get("Bola Ade")).toMatchObject({ status: "skipped", reason: "opted_out" });
    expect(byName.get("Ada Obi")?.status).toBe("sent");
    expect(byName.get("Chidi")?.status).toBe("sent");
    expect(byName.get("Never Asked")).toMatchObject({ status: "skipped", reason: "no_consent" });
    expect(byName.get("Said Stop")).toMatchObject({ status: "skipped", reason: "opted_out" });
    expect(byName.get("Capped")).toMatchObject({ status: "skipped", reason: "frequency_cap" });

    const sends = dryRunLog.filter((c) => c.url.includes(`${wa.externalId}/messages`)).map((c) => c.body as { to: string; template: { name: string; components: Array<{ parameters: Array<{ text: string }> }> } });
    expect(sends).toHaveLength(2);
    const ada = sends.find((x) => x.to === "2348031110001")!;
    expect(ada.template.name).toBe("new_arrivals");
    expect(ada.template.components[0].parameters.map((p) => p.text)).toEqual(["Ada", "Adire Kaftan"]);
    const chidi = sends.find((x) => x.to === "447700900123")!;
    expect(chidi.template.components[0].parameters.map((p) => p.text)).toEqual(["Chidi", "our new collection"]);

    // The message sits in the customer's chat, linked to the broadcast.
    const adaRow = byName.get("Ada Obi")!;
    const [msg] = await db.select().from(schema.messages).where(eq(schema.messages.id, adaRow.messageId!));
    expect(msg.conversationId).toBe(adaRow.conversationId);
    expect(msg.meta).toMatchObject({ broadcastId: b.id, marketing: true });
    expect(msg.body).toBe("Hi Ada, new Adire Kaftan styles in Enugu!");
    expect((await reread(b.id)).status).toBe("sent");

    // ---- delivery status rollup and replies
    const chidiRow = byName.get("Chidi")!;
    const [chidiMsg] = await db.select().from(schema.messages).where(eq(schema.messages.id, chidiRow.messageId!));
    await handleInbound({ type: "status", channelKind: "whatsapp", channelExternalId: wa.externalId, externalId: msg.externalId!, status: "delivered", pricing: { billable: true, category: "marketing" }, recipient: "2348031110001" });
    await handleInbound({ type: "status", channelKind: "whatsapp", channelExternalId: wa.externalId, externalId: msg.externalId!, status: "read" });
    await handleInbound({ type: "status", channelKind: "whatsapp", channelExternalId: wa.externalId, externalId: chidiMsg.externalId!, status: "failed", error: "Number not on WhatsApp" });
    await handleInbound({ type: "message", channelKind: "whatsapp", channelExternalId: wa.externalId, from: { handle: "2348031110001", phone: "+2348031110001" }, externalId: randomUUID(), text: "I want the new kaftan!", attachments: [], at: new Date(Date.now() + 1000) });
    const counts = await rollupBroadcast(b.id);
    expect(counts).toMatchObject({ replied: 1, failed: 1, skipped: 5 });

    // ---- attribution: Ada orders within 7 days; an older order and someone who didn't get it don't count.
    await db.insert(schema.orders).values([
      { businessId: biz, reference: `SO-${randomUUID().slice(0, 6)}`, contactId: people.ada.id, items: [{ productId: "p", name: "Adire Kaftan", qty: 2, unitPrice: 25_000_00 }], subtotal: 50_000_00, total: 50_000_00, paid: 50_000_00, status: "paid", createdAt: new Date(Date.now() + 2000) },
      { businessId: biz, reference: `SO-${randomUUID().slice(0, 6)}`, contactId: people.other.id, items: [{ productId: "p", name: "Wrapper", qty: 1, unitPrice: 9_000_00 }], subtotal: 9_000_00, total: 9_000_00, paid: 9_000_00, status: "paid" },
    ]);
    const res = (await broadcastResults(biz, b.id))!;
    expect(res.attempted).toBe(2);
    expect(res.rates).toEqual({ delivered: 50, read: 50, replied: 50, failed: 50 });
    expect(res.attribution).toMatchObject({ orders: 1, buyers: 1, revenue: 50_000_00 });
    expect(res.costMicros).toBe(51_600);
    // Another business can't read it.
    const other = await createAccount({ name: "X", email: `${randomUUID()}@example.com`, passwordHash: "x", businessName: "Other", industry: "retail" });
    expect(await broadcastResults(other.business.id, b.id)).toBeNull();
  });

  it("counts this week's broadcast toward the cap for the next one", async () => {
    // Ada and Chidi got one this week (Chidi's failed, which doesn't count): with a cap of 1, Ada is out.
    const b = await broadcast({ options: { frequencyCap: 1, templateParams: [] } });
    const p = await previewBroadcast(b);
    expect(p.included.map((i) => i.contact.name)).toEqual(["Chidi"]);
    expect(p.excluded.frequency_cap).toBeGreaterThanOrEqual(2);
    // Bola said STOP: now opted out for every later broadcast.
    expect(p.excluded.opted_out).toBe(2);
  });

  it("sends SMS with a STOP line, creating the SMS address from the phone number", async () => {
    await db.update(schema.contacts).set({ marketingConsent: true }).where(eq(schema.contacts.id, people.capped.id));
    const b = await broadcast({ channelId: sms.id, templateName: null, body: "{{first_name}}, our December sale starts Friday at Adire House.", options: { frequencyCap: 5 } });
    await scheduleBroadcast(biz, b.id, null);
    const job = await db.execute(sql`select 1 from jobs where kind = 'broadcast.dispatch' and payload->>'broadcastId' = ${b.id}`);
    expect(job.rows).toHaveLength(1);
    await dispatchBroadcast(b.id);
    dryRunLog.length = 0;
    await runBatch(b.id, 0);
    const texts = dryRunLog.filter((c) => c.url.includes("termii")).map((c) => (c.body as { sms: string; to: string }));
    expect(texts.length).toBeGreaterThanOrEqual(2);
    const ada = texts.find((t) => t.to === "2348031110001")!;
    expect(ada.sms).toMatch(/^Ada, our December sale starts Friday at Adire House\.\n\nReply STOP/);
    const ident = await db.select().from(schema.contactIdentities).where(and(eq(schema.contactIdentities.contactId, people.ada.id), eq(schema.contactIdentities.channelKind, "sms")));
    expect(ident).toHaveLength(1);
  });
});
