import { expect, test } from "@playwright/test";
import { metaSignature, openShopWithWidget, resetDemoStock, signIn, WA_PHONE_ID } from "./helpers";

test.beforeAll(resetDemoStock);

test("the inbox updates live, without a reload, when a WhatsApp message arrives", async ({ page, request }) => {
  await signIn(page);
  await page.goto("/app");
  // The live stream is connected (so the polling fallback is off).
  await expect(page.getByTestId("realtime-status")).toHaveAttribute("data-status", "live");
  // A marker that a reload (or full navigation) would wipe out.
  await page.evaluate(() => ((window as unknown as { __noReload: boolean }).__noReload = true));
  const wa = `234807${String(Date.now()).slice(-7)}`;
  const name = `Halima Live ${wa.slice(-4)}`;
  const body = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ changes: [{ field: "messages", value: { metadata: { phone_number_id: WA_PHONE_ID }, contacts: [{ wa_id: wa, profile: { name } }], messages: [{ from: wa, id: `wamid.live.${Date.now()}`, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: "Good morning, is the bus available?" } }] } }] }],
  });
  expect((await request.post("/api/webhooks/meta", { data: body, headers: { "content-type": "application/json", "x-hub-signature-256": metaSignature(body) } })).status()).toBe(200);
  await expect(page.getByTestId("inbox-list")).toContainText(name, { timeout: 20_000 });
  await expect(page.getByTestId("toast").filter({ hasText: `New chat from ${name}` })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { __noReload?: boolean }).__noReload)).toBe(true);
  expect(Number(await page.evaluate(() => document.documentElement.dataset.liveEvents ?? "0"))).toBeGreaterThan(0);
});

test("the live stream needs a signed-in session", async ({ request }) => {
  const res = await request.get("/api/realtime");
  expect(res.status()).toBe(401);
});

test("the website chat shows Seso and gets the reply over its live stream", async ({ page }) => {
  await openShopWithWidget(page);
  const chat = page.locator("#seseo-chat");
  const launcher = chat.getByRole("button", { name: "Chat with us" });
  await expect(launcher.locator("svg.seso")).toHaveCount(1);
  const stream = page.waitForRequest((r) => /\/api\/widget\/[^/]+\/stream\?visitor=/.test(r.url()));
  await launcher.click();
  await stream;
  const face = chat.getByRole("img", { name: "Seso, the chat assistant" });
  await expect(face).toBeVisible();
  await expect(face).toHaveAttribute("data-mood", /wave|idle/);
  await chat.getByLabel("Message").fill("How much is the N55 truck?");
  await chat.getByLabel("Message").press("Enter");
  await expect(chat.getByText("₦38,500,000").first()).toBeVisible({ timeout: 30_000 });
});

test("the app installs: manifest, icons, service worker, offline page, and a CSP that allows them", async ({ request, page }) => {
  const m = await request.get("/manifest.webmanifest");
  expect(m.status()).toBe(200);
  const manifest = await m.json();
  expect(manifest).toMatchObject({ short_name: "Seseo", display: "standalone", theme_color: "#155eef", start_url: expect.stringContaining("/app") });
  expect(manifest.icons.some((i: { purpose?: string }) => i.purpose === "maskable")).toBe(true);
  for (const icon of manifest.icons as Array<{ src: string }>) expect((await request.get(icon.src)).status(), icon.src).toBe(200);
  const sw = await request.get("/sw.js");
  expect(sw.status()).toBe(200);
  expect(await sw.text()).toContain('addEventListener("push"');
  expect((await request.get("/offline.html")).status()).toBe(200);

  const res = await page.goto("/login");
  const csp = res!.headers()["content-security-policy"];
  expect(csp).toContain("worker-src 'self'");
  expect(csp).toContain("manifest-src 'self'");
  await expect(page.locator('link[rel="manifest"]')).toHaveAttribute("href", "/manifest.webmanifest");
  await signIn(page);
  // The service worker registers on the dashboard (production build).
  await expect.poll(() => page.evaluate(async () => !!(await navigator.serviceWorker.getRegistration("/"))), { timeout: 15_000 }).toBe(true);
});

test("the getting-started guide and phone alert settings open", async ({ page }) => {
  await signIn(page);
  await page.goto("/app/welcome");
  await expect(page.getByTestId("welcome-hero").getByRole("heading", { level: 1 })).toBeVisible();
  await expect(page.getByTestId("welcome-steps").locator("li")).toHaveCount(8);
  await expect(page.getByTestId("welcome-hero").getByTestId("mascot")).toBeVisible();
  await page.goto("/app/notifications");
  await expect(page.getByRole("heading", { level: 1, name: "Phone alerts" })).toBeVisible();
  await expect(page.getByTestId("pref-handover")).toBeVisible();
});
