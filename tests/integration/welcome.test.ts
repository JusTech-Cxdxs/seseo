import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db, pool, schema } from "@/db";
import { handleInbound } from "@/lib/conversations";
import { createAccount } from "@/lib/onboarding";
import { detectSteps, dismissOnboarding, markStep, onboardingStatus, STEPS } from "@/lib/welcome";

let biz: string;
let account: string;
let key: string;

beforeAll(async () => {
  const { business, account: a } = await createAccount({ name: "Owner", email: `${randomUUID()}@example.com`, passwordHash: "x", businessName: "Welcome Wears", industry: "fashion" });
  biz = business.id;
  account = a.id;
  [{ externalId: key }] = await db.select().from(schema.channels).where(eq(schema.channels.businessId, biz));
});
afterAll(() => pool.end());

describe("guided setup progress", () => {
  it("starts with nothing done for a new business (its own starter answers don't count)", async () => {
    const s = await onboardingStatus(biz);
    expect(s.total).toBe(STEPS.length);
    expect(s.done).toBe(0);
    expect(s.active).toBe(true);
    expect(s.next?.key).toBe("channels");
  });

  it("ticks steps from what the business actually did", async () => {
    await db.insert(schema.products).values({ businessId: biz, name: "Ankara dress", price: 25_000_00 });
    await db.update(schema.businesses).set({ briefTo: { whatsapp: "+2348030000000" } }).where(eq(schema.businesses.id, biz));
    // The playground does not count as the website chat being live on a site.
    await handleInbound({ type: "message", channelKind: "webchat", channelExternalId: key, from: { handle: "playground-u1" }, externalId: randomUUID(), text: "hi", attachments: [], at: new Date() });
    let d = await detectSteps(biz);
    expect(d).toMatchObject({ products: true, brief: true, playground: true, widget: false, channels: false, teammate: false });
    await handleInbound({ type: "message", channelKind: "webchat", channelExternalId: key, from: { handle: `v_${randomUUID().replace(/-/g, "")}` }, externalId: randomUUID(), text: "do you deliver?", attachments: [], at: new Date() });
    await db.insert(schema.invites).values({ accountId: account, email: "staff@example.com", tokenHash: randomUUID(), expiresAt: new Date(Date.now() + 86400_000) });
    d = await detectSteps(biz);
    expect(d).toMatchObject({ widget: true, teammate: true });
  });

  it("saves steps ticked by hand per business, and can untick them", async () => {
    await markStep(biz, "rules");
    expect((await onboardingStatus(biz)).steps.find((s) => s.key === "rules")?.done).toBe(true);
    await markStep(biz, "rules", false);
    expect((await onboardingStatus(biz)).steps.find((s) => s.key === "rules")?.done).toBe(false);
  });

  it("can be closed and reopened, and records when everything is done", async () => {
    await dismissOnboarding(biz);
    expect((await onboardingStatus(biz)).active).toBe(false);
    await dismissOnboarding(biz, false);
    expect((await onboardingStatus(biz)).active).toBe(true);
    for (const s of STEPS) await markStep(biz, s.key);
    const s = await onboardingStatus(biz);
    expect(s).toMatchObject({ complete: true, percent: 100, active: false, next: null });
    const [row] = await db.select().from(schema.onboardingProgress).where(eq(schema.onboardingProgress.businessId, biz));
    expect(row.completedAt).toBeInstanceOf(Date);
  });
});
