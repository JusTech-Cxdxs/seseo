import { describe, expect, it } from "vitest";
import { shiftDay } from "@/lib/agent/offline";
import { allocate, amountDueNow, daysBetween, lateFeeFor, nextInstalment, shortDate, statementLine } from "@/lib/payments/schedule";

const plan = [
  { due: "2026-12-01", amount: 20_000_00 },
  { due: "2027-01-01", amount: 15_000_00 },
  { due: "2027-02-01", amount: 15_000_00 },
];

describe("instalment arithmetic", () => {
  it("allocates part payments oldest first and keeps paidAt stable", () => {
    const a = allocate(plan, 27_000_00, new Date("2026-12-02T00:00:00Z"));
    expect(a.map((s) => s.paid)).toEqual([20_000_00, 7_000_00, 0]);
    expect(a[0].paidAt).toBe("2026-12-02T00:00:00.000Z");
    expect(a[1].paidAt).toBeUndefined();
    const b = allocate(a, 35_000_00, new Date("2027-01-05T00:00:00Z"));
    expect(b[0].paidAt).toBe("2026-12-02T00:00:00.000Z");
    expect(b[1].paidAt).toBe("2027-01-05T00:00:00.000Z");
    // A refund takes the paid mark away again.
    expect(allocate(b, 10_000_00)[0].paidAt).toBeUndefined();
  });

  it("finds the next instalment with what is left on it, late fee included unless waived", () => {
    const a = allocate([{ ...plan[0] }, { ...plan[1], lateFee: 750_00 }, plan[2]], 27_000_00);
    expect(nextInstalment(a)).toMatchObject({ idx: 1, amount: 8_750_00, lateFee: 750_00 });
    expect(nextInstalment([{ ...a[0] }, { ...a[1], lateFeeWaived: true }, a[2]])).toMatchObject({ amount: 8_000_00, lateFee: 0 });
    expect(amountDueNow({ total: 50_000_00, paid: 27_000_00, schedule: allocate(plan, 27_000_00) })).toBe(8_000_00);
    expect(amountDueNow({ total: 50_000_00, paid: 0, schedule: [] })).toBe(50_000_00);
  });

  it("writes the statement line", () => {
    const o = { reference: "SO-2026-ABC", total: 50_000_00, paid: 20_000_00, currency: "NGN", schedule: allocate(plan, 20_000_00) };
    expect(statementLine(o, "2026-12-20")).toBe("You've paid ₦20,000 of ₦50,000 for order SO-2026-ABC; next ₦15,000 due 1 Jan.");
    expect(statementLine(o, "2027-01-03")).toBe("You've paid ₦20,000 of ₦50,000 for order SO-2026-ABC; next ₦15,000 was due 1 Jan (overdue).");
    expect(statementLine({ ...o, paid: 50_000_00 })).toBe("Order SO-2026-ABC is fully paid (₦50,000).");
  });

  it("dates, fees and 'next month'", () => {
    expect(daysBetween("2026-11-30", "2026-12-05")).toBe(5);
    expect(shortDate("2026-12-05")).toBe("5 Dec");
    expect(lateFeeFor(15_000_00, 500, 0)).toBe(750_00);
    expect(lateFeeFor(15_000_00, 0, 2_000_00)).toBe(2_000_00);
    expect(shiftDay("2027-01-31", "next month")).toBe("2027-02-28");
    expect(shiftDay("2026-12-05", "next week")).toBe("2026-12-12");
    expect(shiftDay("2026-12-05", "in 2 weeks", "2", "weeks")).toBe("2026-12-19");
    expect(shiftDay("2026-12-05", "end of the month")).toBe("2026-12-31");
  });
});

describe("part refunds", () => {
  it("come off instalments already paid, so nothing refunded is owed again and future instalments are unchanged", async () => {
    const { trimSchedule } = await import("@/lib/payments/refunds");
    const paid = allocate(plan, 20_000_00);
    const { schedule, trimmed } = trimSchedule(paid, 1_000_00);
    expect(schedule.map((s) => s.amount)).toEqual([19_000_00, 15_000_00, 15_000_00]);
    expect(trimmed).toEqual([{ idx: 0, by: 1_000_00 }]);
    const after = allocate(schedule, 19_000_00);
    expect(nextInstalment(after)).toMatchObject({ idx: 1, amount: 15_000_00 });
  });
});
