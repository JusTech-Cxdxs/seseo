import { expect, test } from "@playwright/test";
import { signIn } from "./helpers";
import { resetDemoStock } from "./helpers";

test.beforeAll(resetDemoStock);

const PAGES = ["/app", "/app/brief", "/app/customers", "/app/sales", "/app/sales?tab=transfers", "/app/bookings", "/app/follow-ups", "/app/content", "/app/ads", "/app/catalogue", "/app/agent", "/app/channels", "/app/integrations", "/app/team", "/app/settings", "/partners/dashboard"];

test("every dashboard screen opens without errors", async ({ page }) => {
  const errors: string[] = [];
  let at = "";
  page.on("pageerror", (e) => errors.push(`${at}: ${e.message}`));
  page.on("console", (m) => m.type() === "error" && errors.push(`${at}: ${m.text()}`));
  await signIn(page);
  for (const path of PAGES) {
    at = path;
    const res = await page.goto(path);
    expect(res!.status(), path).toBe(200);
    await expect(page.locator("h1").first(), path).toBeVisible();
  }
  expect(errors).toEqual([]);
});

test("the agent playground answers like the real agent", async ({ page }) => {
  await signIn(page);
  await page.goto("/app/agent");
  await page.getByTestId("playground-input").fill("How much is the N55 truck?");
  await page.getByRole("button", { name: "Send as test customer" }).click();
  await expect(page.getByTestId("playground-thread")).toContainText("₦38,500,000", { timeout: 30_000 });
});

test("the money brief builds from real figures", async ({ page }) => {
  await signIn(page);
  await page.goto("/app/brief");
  await page.getByRole("button", { name: /Build now/i }).click();
  await expect(page.getByTestId("brief-narrative")).toContainText("money brief");
});
