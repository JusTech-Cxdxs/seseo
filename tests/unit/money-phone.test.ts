import { describe, expect, it } from "vitest";
import { formatMoney, instalments, parseMoney } from "@/lib/money";
import { normalizePhone } from "@/lib/phone";
import { redact } from "@/lib/redact";
import { backoffSeconds } from "@/lib/queue";
import { privateAddress } from "@/lib/net";
import { addDays, isoWeekday, zonedToUtc } from "@/lib/time";

describe("money", () => {
  it("formats and parses naira", () => {
    expect(formatMoney(2_500_000_00)).toBe("₦2,500,000");
    expect(formatMoney(2_500_000_00, "NGN", { compact: true })).toBe("₦2.5m");
    expect(parseMoney("₦25,000,000")).toBe(25_000_000_00);
    expect(parseMoney("2.5m")).toBe(2_500_000_00);
    expect(parseMoney("45k")).toBe(45_000_00);
    expect(parseMoney("abc")).toBeNull();
  });
  it("splits instalments exactly", () => {
    const s = instalments(1_000_000_01, 3, new Date("2026-12-01T00:00:00Z"), 300_000_00);
    expect(s.reduce((a, b) => a + b.amount, 0)).toBe(1_000_000_01);
    expect(s[0]).toEqual({ due: "2026-12-01", amount: 300_000_00 });
    expect(s).toHaveLength(4);
  });
});

describe("phones", () => {
  it("normalises Nigerian numbers", () => {
    for (const v of ["0803 123 4567", "8031234567", "2348031234567", "+234 (0) 803 123 4567", "+2348031234567"]) expect(normalizePhone(v)).toBe("+2348031234567");
    expect(normalizePhone("+44 7700 900123")).toBe("+447700900123");
    expect(normalizePhone("123")).toBeNull();
  });
});

describe("privacy and plumbing", () => {
  it("redacts cards, emails and phones from logs", () => {
    const r = redact("card 5399830012345678 email a@b.co call 08031234567");
    expect(r).not.toMatch(/5399|a@b|0803/);
  });
  it("backs off exponentially with jitter, capped", () => {
    expect(backoffSeconds(1, 0.5)).toBe(15);
    expect(backoffSeconds(2, 0.5)).toBe(60);
    expect(backoffSeconds(20, 0.5)).toBe(6 * 3600);
  });
  it("blocks private network addresses for outbound webhooks", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "169.254.169.254", "192.168.1.1", "172.16.0.1", "::1", "::ffff:10.0.0.1"]) expect(privateAddress(ip)).toBe(true);
    expect(privateAddress("102.89.1.1")).toBe(false);
  });
  it("works in Lagos time", () => {
    expect(zonedToUtc("2026-12-03", "10:00", "Africa/Lagos").toISOString()).toBe("2026-12-03T09:00:00.000Z");
    expect(isoWeekday("2026-11-29")).toBe(7);
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
  });
});
