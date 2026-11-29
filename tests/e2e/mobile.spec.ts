import { expect, test } from "@playwright/test";

test("home and sign-in fit a phone screen", async ({ page }) => {
  for (const path of ["/", "/login", "/signup", "/partners"]) {
    await page.goto(path);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(overflow, path).toBeLessThanOrEqual(1);
  }
});
