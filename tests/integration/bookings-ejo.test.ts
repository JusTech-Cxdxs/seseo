import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db, pool, schema } from "@/db";
import { PATCH } from "@/app/api/v1/bookings/[reference]/route";
import { runAgent } from "@/lib/agent/engine";
import { readPlaybook } from "@/lib/agent/playbook";
import { issueKey } from "@/lib/api-auth";
import { availability, icsFor, notifyBooking } from "@/lib/bookings";
import { dryRunLog } from "@/lib/channels/http";
import { approveDraft, handleInbound } from "@/lib/conversations";
import { createAccount } from "@/lib/onboarding";

let biz: string;
let user: string;
let key: string;

beforeAll(async () => {
  const a = await createAccount({ name: "O", email: `${randomUUID()}@example.com`, passwordHash: "x", businessName: "Service Motors", industry: "automotive" });
  biz = a.business.id;
  user = a.user.id;
  [{ externalId: key }] = await db.select().from(schema.channels).where(and(eq(schema.channels.businessId, biz), eq(schema.channels.kind, "webchat")));
  await db.update(schema.bookingTypes).set({ notifyEmail: "service@workshop.example", location: "Workshop, Ikeja" }).where(eq(schema.bookingTypes.businessId, biz));
});
afterAll(() => pool.end());

async function mode(replyMode: string) {
  const [b] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, biz));
  await db.update(schema.businesses).set({ playbook: { ...readPlaybook(b.playbook), replyMode } }).where(eq(schema.businesses.id, biz));
}
async function say(visitor: string, text: string, buttonId?: string) {
  const r = await handleInbound({ type: "message", channelKind: "webchat", channelExternalId: key, from: { handle: visitor }, externalId: randomUUID(), text, buttonId, attachments: [], at: new Date() });
  await runAgent(r.conversationId!);
  return r.conversationId!;
}
async function last(conv: string) {
  const r = await db.execute<{ body: string; meta: { buttons?: Array<{ id: string }> }; status: string; id: string }>(sql`select id, body, meta, status from messages where conversation_id = ${conv} and direction = 'out' order by created_at desc limit 1`);
  return r.rows[0];
}
const v = () => `v_${randomUUID().replace(/-/g, "")}`;

async function bookService(visitor: string) {
  const conv = await say(visitor, "My name is Emeka Obi, 08036660001. I want to book a vehicle service");
  const slot = (await last(conv)).meta.buttons!.find((b) => b.id.startsWith("slot:"))!;
  await say(visitor, "ok", slot.id);
  return conv;
}

describe("bookings made by the agent reach the workshop", () => {
  it("in approval mode the slot is held, then confirmed and emailed when a person approves", async () => {
    await mode("approve_sales");
    const conv = await bookService(v());
    const draft = await last(conv);
    expect(draft.status).toBe("draft");
    const [held] = await db.select().from(schema.bookings).where(eq(schema.bookings.conversationId, conv));
    expect(held.status).toBe("requested");
    let jobs = await db.execute(sql`select count(*)::int as n from jobs where kind = 'booking.notify' and payload->>'bookingId' = ${held.id}`);
    expect(Number(jobs.rows[0].n)).toBe(0);
    await approveDraft(draft.id, biz, user);
    const [ok] = await db.select().from(schema.bookings).where(eq(schema.bookings.id, held.id));
    expect(ok.status).toBe("confirmed");
    jobs = await db.execute(sql`select count(*)::int as n from jobs where kind = 'booking.notify' and payload->>'bookingId' = ${held.id}`);
    expect(Number(jobs.rows[0].n)).toBe(1);
  });

  it("emails the booking with a calendar invite whose subject keeps one thread per booking", async () => {
    await mode("auto");
    const conv = await bookService(v());
    const [b] = await db.select().from(schema.bookings).where(eq(schema.bookings.conversationId, conv));
    dryRunLog.length = 0;
    await notifyBooking(b.id, "created");
    const mail = dryRunLog.find((c) => c.url === "smtp://dry-run")!.body as { to: string; subject: string; text: string; icalEvent: { method: string; content: string } };
    expect(mail.to).toBe("service@workshop.example");
    expect(mail.subject).toMatch(new RegExp(`^\\[${b.reference}\\] New vehicle service: Emeka Obi`));
    expect(mail.text).toContain("+2348036660001");
    expect(mail.icalEvent.content).toContain("BEGIN:VEVENT");
    expect(mail.icalEvent.content).toContain(`UID:${b.reference}@seseo`);
    expect(mail.icalEvent.method).toBe("REQUEST");
  });

  it("calendar text is escaped", () => {
    const ics = icsFor({ reference: "BK-1", startsAt: new Date("2026-12-01T09:00:00Z"), endsAt: new Date("2026-12-01T10:00:00Z"), status: "cancelled" }, "Service; urgent, today", "line1\nline2");
    expect(ics).toContain("SUMMARY:Service\\; urgent\\, today");
    expect(ics).toContain("DESCRIPTION:line1\\nline2");
    expect(ics).toContain("METHOD:CANCEL");
  });
});

describe("customers move or cancel by chatting", () => {
  it("reschedules from the offered times, and the reminder moves too", async () => {
    await mode("auto");
    const visitor = v();
    const conv = await bookService(visitor);
    const [before] = await db.select().from(schema.bookings).where(eq(schema.bookings.conversationId, conv));
    await say(visitor, "I can't make it, please reschedule my service");
    const move = (await last(conv)).meta.buttons!.find((b) => b.id.startsWith("move:") && !b.id.endsWith(before.startsAt.toISOString()))!;
    await say(visitor, "that one", move.id);
    expect((await last(conv)).body).toMatch(/is now/);
    const [after] = await db.select().from(schema.bookings).where(eq(schema.bookings.id, before.id));
    expect(after.startsAt.toISOString()).toBe(move.id.split("@")[1]);
    const [rem] = await db.select().from(schema.followUps).where(and(eq(schema.followUps.relatedId, before.id), eq(schema.followUps.kind, "booking_reminder")));
    if (rem) expect(rem.dueAt.getTime()).toBeLessThan(after.startsAt.getTime());
  });

  it("cancels when they confirm", async () => {
    const visitor = v();
    const conv = await bookService(visitor);
    await say(visitor, "please cancel my service booking");
    const cancel = (await last(conv)).meta.buttons!.find((b) => b.id.startsWith("cancelbk:"))!;
    await say(visitor, "Cancel it", cancel.id);
    const [b] = await db.select().from(schema.bookings).where(eq(schema.bookings.conversationId, conv));
    expect(b.status).toBe("cancelled");
  });
});

describe("EJO (or any system) changes a booking through the API", () => {
  it("moves and cancels, and tells the customer in their chat", async () => {
    const visitor = v();
    const conv = await bookService(visitor);
    const [b] = await db.select().from(schema.bookings).where(eq(schema.bookings.conversationId, conv));
    const { key: apiKey } = await issueKey(biz, "EJO", ["bookings:write"]);
    const call = (data: unknown, ref = b.reference) =>
      PATCH(new Request("http://x", { method: "PATCH", body: JSON.stringify(data), headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" } }), { params: Promise.resolve({ reference: ref }) });

    const { days } = await availability(biz, "service", undefined, 5);
    const newTime = days.flatMap((d) => d.slots).find((s) => s.startsAt !== b.startsAt.toISOString())!.startsAt;
    const moved = await call({ starts_at: newTime, reason: "The technician is on leave." });
    expect(moved.status).toBe(200);
    expect(await moved.json()).toMatchObject({ status: "confirmed", customer_notified: "message" });
    expect((await last(conv)).body).toMatch(/has been moved to .*technician is on leave/);

    const cancelled = await call({ status: "cancelled", reason: "Workshop closed for stock-taking" });
    expect(await cancelled.json()).toMatchObject({ status: "cancelled" });
    expect((await last(conv)).body).toMatch(/has been cancelled: Workshop closed/);
    expect((await call({ status: "confirmed" }, "BK-NOPE")).status).toBe(404);
  });
});
