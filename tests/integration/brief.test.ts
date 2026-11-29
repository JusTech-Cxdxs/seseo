import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db, pool, schema } from "@/db";
import { briefFigures, briefText, combinedBrief, dueBriefGroups } from "@/lib/brief";
import { dryRunLog } from "@/lib/channels/http";
import { handleInbound } from "@/lib/conversations";
import { runJob } from "@/lib/jobs/handlers";
import { templateParam } from "@/lib/notify";
import { createAccount } from "@/lib/onboarding";
import { createBusiness } from "@/lib/onboarding";

let a: string;
let b: string;
let waId: string;
const OWNER = "+2348039990001";

beforeAll(async () => {
  const acc = await createAccount({ name: "Owner", email: `${randomUUID()}@example.com`, passwordHash: "x", businessName: "First Biz", industry: "retail" });
  a = acc.business.id;
  b = (await createBusiness({ accountId: acc.account.id, name: "Second Biz", industry: "fashion" })).id;
  const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: "Africa/Lagos", hour: "numeric", hourCycle: "h23" }).format(new Date()));
  for (const id of [a, b]) await db.update(schema.businesses).set({ briefHour: hour, briefTo: { whatsapp: OWNER, email: "owner@example.com" } }).where(eq(schema.businesses.id, id));
  waId = `PN${randomUUID().slice(0, 8)}`;
  await db.insert(schema.channels).values({ businessId: a, kind: "whatsapp", name: "WA", externalId: waId });
});
afterAll(() => pool.end());

describe("template-safe text", () => {
  it("flattens line breaks and long runs of spaces, and caps the length", () => {
    expect(templateParam("Line one\n\nLine two\tthree      four")).toBe("Line one | Line two three   four");
    expect(templateParam("word ".repeat(400), 100).length).toBeLessThanOrEqual(100);
  });
});

describe("one brief for an owner with several businesses", () => {
  it("groups businesses that share a recipient", async () => {
    const groups = await dueBriefGroups();
    const mine = groups.find((g) => g.includes(a));
    expect(mine?.sort()).toEqual([a, b].sort());
  });

  it("combines the businesses into one message with a total", async () => {
    const fa = await briefFigures(a);
    const fb = await briefFigures(b);
    const text = combinedBrief([
      { name: "First Biz", figures: { ...fa, collected: 100_000_00 }, narrative: briefText({ ...fa, collected: 100_000_00 }, "First Biz") },
      { name: "Second Biz", figures: { ...fb, collected: 50_000_00 }, narrative: briefText({ ...fb, collected: 50_000_00 }, "Second Biz") },
    ]);
    expect(text).toMatch(/for 2 businesses/);
    expect(text).toContain("Collected ₦150,000 in total");
    expect(text).toContain("— First Biz —");
    expect(text.match(/Good morning/g)).toHaveLength(1);
  });

  it("sends one WhatsApp template (flattened) to the owner, or a free message inside the 24-hour window", async () => {
    dryRunLog.length = 0;
    await runJob({ kind: "brief.build", payload: { businessIds: [a, b] } } as never);
    const wa = dryRunLog.filter((c) => c.url.includes(`${waId}/messages`));
    expect(wa).toHaveLength(1);
    const body = wa[0].body as { type: string; template?: { components: Array<{ parameters: Array<{ text: string }> }> } };
    expect(body.type).toBe("template");
    expect(body.template!.components[0].parameters[0].text).not.toMatch(/\n/);
    const briefs = await db.select().from(schema.briefs).where(eq(schema.briefs.businessId, b));
    expect(briefs[0].deliveredTo).toContain(`whatsapp:${OWNER}`);

    // The owner chats with the business number: tomorrow's brief goes as a normal (free) message.
    await handleInbound({ type: "message", channelKind: "whatsapp", channelExternalId: waId, from: { handle: OWNER.slice(1), phone: OWNER }, externalId: randomUUID(), text: "hi", attachments: [], at: new Date() });
    dryRunLog.length = 0;
    await runJob({ kind: "brief.build", payload: { businessIds: [a] } } as never);
    const again = dryRunLog.filter((c) => c.url.includes(`${waId}/messages`));
    expect((again[0].body as { type: string }).type).toBe("text");
  });
});
