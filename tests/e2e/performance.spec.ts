import { expect, test } from "@playwright/test";
import { signIn } from "./helpers";

test.describe("Performance dashboard", () => {
  test("loads with every section, switches period and business scope, exports CSV, and has no console errors", async ({ page }) => {
    const errors: string[] = [];
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(m.text());
    });
    page.on("pageerror", (e) => errors.push(String(e)));

    await signIn(page);
    await page.getByRole("link", { name: "Performance" }).first().click();
    await expect(page).toHaveURL(/\/app\/performance/);
    await expect(page.getByRole("heading", { name: "Performance", level: 1 })).toBeVisible();
    for (const h of ["Money", "Sales funnel", "Agent performance", "Customers", "Channels", "Products", "Bookings and follow-ups", "Content and ads"]) {
      await expect(page.getByRole("heading", { name: h, level: 2 })).toBeVisible();
    }
    await expect(page.getByTestId("kpi-collected")).toContainText("₦");
    await expect(page.getByRole("img", { name: /Money collected per day/ }).first()).toBeVisible();
    expect(await page.getByTestId("insight").count()).toBeGreaterThan(10);

    await page.getByRole("link", { name: "7 days" }).click();
    await expect(page).toHaveURL(/period=7/);
    await expect(page.getByText(/last 7 days/)).toBeVisible();

    await page.getByRole("link", { name: "All my businesses" }).click();
    await expect(page).toHaveURL(/scope=all/);
    await expect(page.getByText(/your 2 businesses/)).toBeVisible();

    const res = await page.request.get("/app/performance/export?section=funnel&period=30");
    expect(res.status()).toBe(200);
    expect(res.headers()["content-type"]).toContain("text/csv");
    expect(await res.text()).toContain("Chats started");
    expect((await page.request.get("/app/performance/export?section=nope")).status()).toBe(400);

    // Phone width: no horizontal scroll.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/app/performance");
    const [scroll, width] = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
    expect(scroll).toBeLessThanOrEqual(width);

    expect(errors).toEqual([]);
  });
});
