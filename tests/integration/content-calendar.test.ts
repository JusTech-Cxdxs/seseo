import { randomUUID } from "node:crypto";
import { and, eq, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db, pool, schema } from "@/db";
import { bestTime, buildPlan, easter, nigerianDates, planCalendar, repurposePost, repurposeText, specialDaysBetween, type PlanInput } from "@/lib/content-calendar";
import { createAccount } from "@/lib/onboarding";

let biz: string;
let ig: typeof schema.channels.$inferSelect;
let fb: typeof schema.channels.$inferSelect;
let li: typeof schema.channels.$inferSelect;

const input = (over: Partial<PlanInput> = {}): PlanInput => ({
  business: { name: "Adire House", industry: "fashion", currency: "NGN" },
  start: "2026-12-21",
  days: 7,
  postsPerWeek: 4,
  products: [
    { id: "p1", name: "Adire Kaftan", category: "Kaftans", description: "Hand-dyed in Abeokuta.", price: 25_000_00, images: ["https://cdn.example/kaftan.jpg"], instalmentMonths: null, stock: 3 },
    { id: "p2", name: "Aso Oke Set", category: "Sets", description: "For weddings and owambe.", price: 80_000_00, images: ["https://cdn.example/aso.jpg", "http://insecure.example/x.jpg"], instalmentMonths: 3, stock: 10 },
  ],
  bestSellers: ["p2"],
  knowledge: [{ title: "Delivery", body: "We deliver anywhere in Lagos in 24 hours and nationwide in 3 days." }],
  orders90: 42,
  ...over,
});

beforeAll(async () => {
  const a = await createAccount({ name: "O", email: `${randomUUID()}@example.com`, passwordHash: "x", businessName: "Adire Plan", industry: "fashion" });
  biz = a.business.id;
  [ig, fb, li] = await db
    .insert(schema.channels)
    .values([
      { businessId: biz, kind: "instagram", name: "IG", externalId: `IG${randomUUID().slice(0, 6)}` },
      { businessId: biz, kind: "messenger", name: "Page", externalId: `FB${randomUUID().slice(0, 6)}` },
      { businessId: biz, kind: "linkedin", name: "LinkedIn", externalId: `LI${randomUUID().slice(0, 6)}` },
      { businessId: biz, kind: "tiktok", name: "TikTok", externalId: `TT${randomUUID().slice(0, 6)}` },
    ])
    .returning();
  await db.insert(schema.products).values([
    { businessId: biz, name: "Adire Kaftan", category: "Kaftans", description: "Hand-dyed.", price: 25_000_00, images: ["https://cdn.example/k.jpg"], stock: 4 },
    { businessId: biz, name: "Ankara Gown", category: "Gowns", description: "Made to measure.", price: 35_000_00, images: [], instalmentMonths: 2 },
  ]);
});
afterAll(() => pool.end());

describe("Nigerian dates", () => {
  it("knows Easter, Mothering Sunday, Sallah, Independence Day, Black Friday, Christmas and salary week", () => {
    expect(easter(2026)).toBe("2026-04-05");
    expect(easter(2027)).toBe("2027-03-28");
    const d = new Map(nigerianDates(2027).filter((x) => x.kind !== "salary").map((x) => [x.key, x.day]));
    expect(d.get("mothers_day")).toBe("2027-03-07");
    expect(d.get("eid_fitr")).toBe("2027-03-10");
    expect(d.get("eid_adha")).toBe("2027-05-16");
    expect(d.get("valentine")).toBe("2027-02-14");
    expect(d.get("independence")).toBe("2027-10-01");
    expect(d.get("black_friday")).toBe("2027-11-26");
    expect(d.get("christmas")).toBe("2027-12-25");
    expect(nigerianDates(2026).find((x) => x.key === "black_friday")?.day).toBe("2026-11-27");
    expect(nigerianDates(2027).filter((x) => x.key === "salary_week")).toHaveLength(12);
  });

  it("Christmas wins over salary week on 25 December", () => {
    const xmas = specialDaysBetween("2026-12-20", 12);
    expect(xmas.find((x) => x.day === "2026-12-25")?.key).toBe("christmas");
    expect(xmas.map((x) => x.key)).toEqual(["christmas", "boxing_day", "new_year_eve"]);
  });
});

describe("planning (no model key)", () => {
  it("is deterministic: same facts, same calendar", () => {
    expect(buildPlan(input())).toEqual(buildPlan(input()));
  });

  it("mixes product, education, social proof and offers at Nigerian posting times, around the season's dates", () => {
    const plan = buildPlan(input());
    const days = plan.map((s) => `${s.day} ${s.time} ${s.kind}${s.occasion ? `:${s.occasion.key}` : ""}`);
    // Week of 21 Dec 2026: Mon, Wed, Fri(Christmas), Sat(Boxing Day) + Christmas and Boxing Day as occasions.
    expect(days).toEqual([
      "2026-12-21 19:00 product",
      "2026-12-23 12:30 education",
      "2026-12-25 09:00 occasion:christmas",
      "2026-12-26 09:00 occasion:boxing_day",
    ]);
    const christmas = plan.find((s) => s.occasion?.key === "christmas")!;
    expect(christmas.caption).toMatch(/Merry Christmas/);
    // Best seller first, only https images.
    expect(plan[0].productId).toBe("p2");
    expect(plan[0].media).toEqual([{ url: "https://cdn.example/aso.jpg", type: "image" }]);
    expect(plan[0].caption).toMatch(/₦80,000/);
    expect(plan[0].caption).toMatch(/pay small small over 3 months/);
    // Education comes from the business's own answers.
    expect(plan[1].caption).toMatch(/We deliver anywhere in Lagos/);
  });

  it("covers every kind over a month, with salary week and real numbers only", () => {
    const plan = buildPlan(input({ start: "2027-01-04", days: 28 }));
    const kinds = new Set(plan.map((s) => s.kind));
    expect([...kinds].sort()).toEqual(["education", "offer", "product", "social_proof"]);
    const salary = plan.find((s) => s.occasion?.key === "salary_week")!;
    expect(salary.day).toBe("2027-01-25");
    expect(salary.kind).toBe("offer");
    expect(salary.caption).toMatch(/Salary don land/);
    expect(plan.find((s) => s.kind === "social_proof")!.caption).toMatch(/42 orders/);
    expect(buildPlan(input({ start: "2027-01-04", days: 28, orders90: 3 })).find((s) => s.kind === "social_proof")!.caption).not.toMatch(/\d+ orders/);
    // Captions never promise a discount.
    expect(plan.some((s) => /% off|discount/i.test(s.caption))).toBe(false);
  });

  it("plans Independence Day and Sallah", () => {
    expect(buildPlan(input({ start: "2027-09-27", days: 7 })).find((s) => s.occasion?.key === "independence")?.caption).toMatch(/Independence Day/);
    expect(buildPlan(input({ start: "2027-03-08", days: 7 })).find((s) => s.occasion?.key === "eid_fitr")?.caption).toMatch(/Barka da Sallah/);
  });

  it("posts at lunch, evenings, Saturday late morning and Sunday afternoon", () => {
    expect(bestTime("2026-12-21", "product")).toBe("19:00");
    expect(bestTime("2026-12-22", "education")).toBe("12:30");
    expect(bestTime("2026-12-26", "product")).toBe("11:00");
    expect(bestTime("2026-12-27", "offer")).toBe("16:00");
  });
});

describe("drafts in the calendar", () => {
  it("creates draft posts with times, product pictures and places to post, and doesn't plan the same days twice", async () => {
    const now = new Date("2026-12-01T00:00:00Z");
    const r = await planCalendar(biz, { start: "2026-12-21", days: 7, now });
    expect(r.created.length).toBe(4);
    for (const p of r.created) {
      expect(p.status).toBe("draft");
      expect(p.createdBy).toBe("ai");
      expect(p.scheduledAt).toBeInstanceOf(Date);
      expect(p.campaign).toBe("plan:2026-12-21");
      // TikTok needs a video: left out. Instagram only when there is a picture.
      expect(p.channelIds).toContain(fb.id);
      expect(p.channelIds).toContain(li.id);
      expect(p.channelIds.includes(ig.id)).toBe(p.media.length > 0);
    }
    const first = r.created.find((p) => p.caption.includes("Adire Kaftan"));
    expect(first?.media[0]?.url).toBe("https://cdn.example/k.jpg");
    // 19:00 Lagos = 18:00 UTC.
    expect(r.created[0].scheduledAt!.toISOString()).toBe("2026-12-21T18:00:00.000Z");
    const again = await planCalendar(biz, { start: "2026-12-21", days: 7, now });
    expect(again.created).toHaveLength(0);
    const all = await db.select().from(schema.posts).where(and(eq(schema.posts.businessId, biz), like(schema.posts.campaign, "plan:%")));
    expect(all).toHaveLength(4);
  });

  it("skips slots that are already in the past", async () => {
    const r = await planCalendar(biz, { start: "2027-02-01", days: 7, now: new Date("2027-02-03T23:00:00Z") });
    expect(r.created.every((p) => p.scheduledAt!.getTime() > new Date("2027-02-03T23:00:00Z").getTime())).toBe(true);
    expect(r.slots.some((s) => s.day === "2027-02-01")).toBe(false);
  });
});

describe("repurpose", () => {
  it("writes an Instagram, TikTok, Facebook and LinkedIn version", () => {
    const v = repurposeText("🔥 New Adire Kaftans are in! Hand-dyed in Abeokuta. 📩 DM to order.", { name: "Adire House", industry: "fashion" }, { name: "Adire Kaftan", category: "Kaftans" });
    expect(v.instagram).toMatch(/#AdireHouse/);
    expect(v.instagram).toMatch(/#Lagos/);
    expect(v.instagram.match(/#\w+/g)!.length).toBeGreaterThanOrEqual(8);
    expect(v.tiktok.length).toBeLessThanOrEqual(150);
    expect(v.tiktok).toMatch(/^New Adire Kaftans are in!/);
    expect(v.facebook).toMatch(/Messenger or WhatsApp/);
    expect(v.linkedin).toMatch(/^At Adire House, new Adire Kaftans/);
    expect(v.linkedin).not.toMatch(/🔥|📩/);
  });

  it("saves each version as a draft for that platform", async () => {
    const [post] = await db.insert(schema.posts).values({ businessId: biz, caption: "New Ankara gowns, made to measure. Send us a message!", status: "draft", channelIds: [ig.id] }).returning();
    const r = await repurposePost(biz, post.id);
    expect(r.created).toHaveLength(4);
    const byKind = new Map(r.created.map((p) => [p.campaign!.split(":")[2], p]));
    expect(byKind.get("instagram")!.channelIds).toEqual([ig.id]);
    expect(byKind.get("facebook")!.channelIds).toEqual([fb.id]);
    expect(byKind.get("linkedin")!.channelIds).toEqual([li.id]);
    expect(byKind.get("tiktok")!.mode).toBe("remind");
    expect(r.created.every((p) => p.status === "draft" && !p.scheduledAt)).toBe(true);
    const other = await createAccount({ name: "X", email: `${randomUUID()}@example.com`, passwordHash: "x", businessName: "Other", industry: "retail" });
    await expect(repurposePost(other.business.id, post.id)).rejects.toThrow(/not found/);
  });
});
