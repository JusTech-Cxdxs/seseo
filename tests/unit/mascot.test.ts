import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { isNight, MASCOT_CSS, MASCOT_MOODS, mascotSvg } from "@/components/mascot-svg";
import { syncWidget } from "../../scripts/sync-widget-mascot";

describe("Seso the mascot", () => {
  it("has every mood, with a spoken label, or hidden when decorative", () => {
    for (const mood of MASCOT_MOODS) {
      const svg = mascotSvg({ mood, size: 64 });
      expect(svg).toContain(`data-mood="${mood}"`);
      expect(svg).toMatch(/role="img" aria-label="[^"]+"/);
    }
    expect(mascotSvg({ decorative: true })).toContain('aria-hidden="true"');
    expect(mascotSvg({ label: 'x" onload="alert(1)' })).not.toContain('" onload="');
  });

  it("moves only for people who have not asked for reduced motion", () => {
    expect(MASCOT_CSS).toMatch(/@media \(prefers-reduced-motion:reduce\)\{\.seso,\.seso \*\{animation:none!important/);
    for (const mood of ["wave", "thinking", "celebrate", "sleeping", "alert"]) expect(MASCOT_CSS).toContain(`[data-mood=${mood}]`);
  });

  it("the website chat carries the same Seso as the dashboard (run scripts/sync-widget-mascot.ts)", () => {
    const widget = readFileSync("public/widget.js", "utf8");
    expect(syncWidget(widget)).toBe(widget);
    expect(widget).toContain("seso-bob");
  });

  it("sleeps at night in the business's own time zone", () => {
    expect(isNight("Africa/Lagos", new Date("2026-11-30T22:30:00Z"))).toBe(true); // 23:30 in Lagos
    expect(isNight("Africa/Lagos", new Date("2026-11-30T10:00:00Z"))).toBe(false);
    expect(isNight("Africa/Lagos", new Date("2026-11-30T04:00:00Z"))).toBe(true); // 05:00
  });
});
