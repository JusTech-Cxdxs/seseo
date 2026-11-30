import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { specialCategories } from "@/lib/ads";
import { audienceRow, normCity, normEmail, normName, normPhone, sha256 } from "@/lib/meta-ads/audiences";
import { fallbackVariants, inventedPrices, priceMentions, variantProblem } from "@/lib/meta-ads/creative";
import { explainMetaError } from "@/lib/meta-ads/graph";
import { kpis, parseInsight } from "@/lib/meta-ads/insights";

const hex = (s: string) => createHash("sha256").update(s).digest("hex");

describe("audience hashing (Meta customer-list rules)", () => {
  it("normalises Nigerian phones to digits with the country code", () => {
    expect(normPhone("+234 803 123 4567")).toBe("2348031234567");
    expect(normPhone("0803-123-4567")).toBe("2348031234567");
    expect(normPhone("+234 (0) 803 123 4567")).toBe("2348031234567");
    expect(normPhone("002348031234567")).toBe("2348031234567");
    expect(normPhone(null)).toBe("");
  });

  it("normalises emails, names and cities", () => {
    expect(normEmail("  Ada.Obi@Example.COM ")).toBe("ada.obi@example.com");
    expect(normName("Chidi  O'Kafor-Eze")).toEqual({ fn: "chidi", ln: "okaforeze" });
    expect(normName("Ngozi")).toEqual({ fn: "ngozi", ln: "" });
    expect(normCity("Port Harcourt")).toBe("portharcourt");
  });

  it("hashes each value with SHA-256 and leaves missing values empty", () => {
    expect(sha256("test@example.com")).toBe("973dfe463ec85785f5f95af5ba3906eedb2d931c24e69824a89ea65dba4e813b");
    const row = audienceRow({ phone: "+2348031234567", email: null, name: "Chidi Okafor", city: "Lagos" });
    expect(row).toEqual([hex("2348031234567"), "", hex("chidi"), hex("okafor"), hex("lagos"), hex("ng")]);
    expect(row!.every((v) => v === "" || /^[0-9a-f]{64}$/.test(v))).toBe(true);
    expect(JSON.stringify(row)).not.toContain("803");
  });

  it("skips people with neither phone nor email", () => {
    expect(audienceRow({ phone: null, email: null, name: "Someone", city: "Abuja" })).toBeNull();
  });
});

describe("ad copy never invents prices", () => {
  it("finds amounts written the Nigerian ways, not model names", () => {
    expect(priceMentions("Nissan N55 now ₦38,500,000")).toEqual([3_850_000_000]);
    expect(priceMentions("Only N25,000 or 25k naira, or NGN 2.5m")).toEqual([2_500_000, 2_500_000, 250_000_000]);
    expect(priceMentions("Order the N55 today")).toEqual([]);
  });

  it("flags amounts that are not catalogue prices", () => {
    expect(inventedPrices("Now ₦20,000!", [2_500_000])).toEqual([2_000_000]);
    expect(inventedPrices("Now ₦25,000!", [2_500_000])).toEqual([]);
    const v = { headline: "Adire set", primaryText: "Grab it for ₦9,999 today", description: "", cta: "WHATSAPP_MESSAGE" };
    expect(variantProblem(v, "whatsapp", [2_500_000])).toMatch(/not a price in your catalogue/);
    expect(variantProblem({ ...v, primaryText: "Grab it for ₦25,000 today" }, "whatsapp", [2_500_000])).toBeNull();
  });

  it("checks lengths, the button and media links", () => {
    const ok = { headline: "Adire set", primaryText: "Chat to order", description: "", cta: "WHATSAPP_MESSAGE" };
    expect(variantProblem({ ...ok, headline: "x".repeat(41) }, "whatsapp", [])).toMatch(/40 characters/);
    expect(variantProblem({ ...ok, cta: "SHOP_NOW" }, "whatsapp", [])).toMatch(/button/);
    expect(variantProblem({ ...ok, mediaUrl: "http://insecure.example/a.jpg" }, "whatsapp", [])).toMatch(/https/);
  });

  it("writes three plain versions in English or Pidgin that pass the checks", () => {
    for (const language of ["en", "pcm"] as const) {
      const vs = fallbackVariants({ businessName: "Adire House", product: { name: "Adire two-piece", description: "Hand-dyed in Abeokuta. Soft cotton.", price: 2_500_000 }, bestSeller: true, currency: "NGN", destination: "whatsapp", language });
      expect(vs).toHaveLength(3);
      for (const v of vs) expect(variantProblem({ ...v, cta: "WHATSAPP_MESSAGE" }, "whatsapp", [2_500_000])).toBeNull();
      if (language === "pcm") expect(vs.map((v) => v.primaryText).join(" ")).toMatch(/Chat us|Message us/);
    }
  });
});

describe("Meta errors in plain words", () => {
  it("explains an expired token", () => {
    const e = explainMetaError({ message: "Error validating access token", type: "OAuthException", code: 190 }, 400);
    expect(e.message).toMatch(/no longer accepts the ads access token/);
    expect(e.message).toContain("(Meta error 190)");
    expect(e.retryable).toBe(false);
  });
  it("keeps Meta's own user message", () => {
    const e = explainMetaError({ message: "Invalid parameter", code: 100, error_subcode: 1487079, error_user_title: "Budget too low", error_user_msg: "Your budget must be at least ₦1,000." }, 400);
    expect(e.message).toContain("Budget too low: Your budget must be at least ₦1,000.");
    expect(e.message).toContain("100/1487079");
  });
  it("marks rate limits as retryable", () => {
    expect(explainMetaError({ message: "User request limit reached", code: 17 }, 400).retryable).toBe(true);
  });
});

describe("results", () => {
  it("parses an insights row into minor units and chats started", () => {
    const r = parseInsight({ ad_id: "AD1", date_start: "2026-11-28", spend: "4520.75", impressions: "12000", reach: "9000", clicks: "240", ctr: "2.0", cpm: "376.73", actions: [{ action_type: "link_click", value: "240" }, { action_type: "onsite_conversion.messaging_conversation_started_7d", value: "31" }] });
    expect(r).toEqual({ adId: "AD1", day: "2026-11-28", spend: 452_075, impressions: 12000, reach: 9000, clicks: 240, ctrBp: 200, cpm: 37_673, conversations: 31 });
  });
  it("computes ROAS, cost per chat and cost per sale", () => {
    const k = kpis({ spend: 1_000_000, impressions: 20_000, clicks: 400, conversations: 50, orders: 4, revenue: 6_000_000 });
    expect(k.roas).toBe(6);
    expect(k.costPerChat).toBe(20_000);
    expect(k.costPerSale).toBe(250_000);
    expect(k.ctr).toBe(2);
    expect(kpis({ spend: 0, impressions: 0, clicks: 0, conversations: 0, orders: 0, revenue: 0 }).roas).toBeNull();
  });
  it("uses Meta's special ad categories for housing and credit", () => {
    expect(specialCategories("real_estate", {})).toEqual(["HOUSING"]);
    expect(specialCategories("automotive", { aboutCredit: true })).toEqual(["FINANCIAL_PRODUCTS_SERVICES"]);
    expect(specialCategories("fashion", {})).toEqual([]);
  });
});
