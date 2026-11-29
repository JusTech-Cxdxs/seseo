import { describe, expect, it } from "vitest";
import { parseMeta } from "@/lib/channels/meta";
import { costMicros, countryOf, DEFAULT_RATES, rates, toNaira } from "@/lib/whatsapp-costs";

describe("WhatsApp per-message costs", () => {
  it("reads Meta's pricing from status webhooks", () => {
    const [ev] = parseMeta({
      object: "whatsapp_business_account",
      entry: [{ changes: [{ value: { metadata: { phone_number_id: "P" }, statuses: [{ id: "wamid.x", status: "delivered", recipient_id: "2348031234567", pricing: { billable: true, pricing_model: "PMP", category: "utility" } }] } }] }],
    });
    expect(ev).toMatchObject({ type: "status", pricing: { billable: true, category: "utility", model: "PMP" }, recipient: "2348031234567" });
  });
  it("prices by country and category; service replies and non-billable messages are free", () => {
    expect(countryOf("2348031234567")).toBe("NG");
    expect(countryOf("+447700900123")).toBe("GB");
    expect(countryOf("99999")).toBe("DEFAULT");
    expect(costMicros({ billable: true, category: "marketing" }, "2348031234567", DEFAULT_RATES)).toBe(51_600);
    expect(costMicros({ billable: true, category: "service" }, "2348031234567", DEFAULT_RATES)).toBe(0);
    expect(costMicros({ billable: false, category: "marketing" }, "2348031234567", DEFAULT_RATES)).toBe(0);
  });
  it("takes the real rate card from the environment", () => {
    const r = rates({ WHATSAPP_RATES_JSON: '{"NG":{"marketing":0.07}}' });
    expect(costMicros({ billable: true, category: "marketing" }, "234803", r)).toBe(70_000);
    expect(rates({ WHATSAPP_RATES_JSON: "not json" })).toBe(DEFAULT_RATES);
    expect(toNaira(1, { USD_NGN_RATE: "1500" })).toBe(150_000);
  });
});
