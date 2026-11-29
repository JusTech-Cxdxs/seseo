import { expect, test } from "@playwright/test";

test("home page tells the story and shows naira pricing", async ({ page }) => {
  const res = await page.goto("/");
  expect(res!.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");
  expect(res!.headers()["x-content-type-options"]).toBe("nosniff");
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Every chat answered");
  await expect(page.getByText("₦45,000/month").first()).toBeVisible();
  await expect(page.getByRole("img", { name: /Seso/ }).first()).toBeVisible();
});

test("a partner's white-label page adds their markup", async ({ page }) => {
  await page.goto("/p/tolu-digital");
  await expect(page.getByTestId("partner-headline")).toContainText("Tolu Digital");
  await expect(page.getByTestId("price-starter")).toHaveText("₦49,500/month"); // 45,000 + 10%
  await page.getByLabel("Your name").fill("Femi");
  await page.getByLabel("Phone").fill("08030001111");
  await page.getByRole("button", { name: "Request a demo" }).click();
  await expect(page.getByRole("status")).toContainText("Thank you");
});

test("the dashboard needs a session and APIs need keys", async ({ page, request }) => {
  await page.goto("/app/customers");
  await expect(page).toHaveURL(/\/login\?next=%2Fapp%2Fcustomers/);
  await page.getByLabel("Email").fill("demo@seseo.app");
  await page.getByLabel("Password").fill("wrong-password-1");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText("That email and password don't match.")).toBeVisible();
  expect((await request.get("/api/v1/orders")).status()).toBe(401);
  expect((await request.get("/api/cron")).status()).toBe(401);
  expect((await request.post("/api/webhooks/paystack/not-a-business", { data: "{}" })).status()).toBe(401);
  expect((await request.get("/api/health")).ok()).toBe(true);
});
