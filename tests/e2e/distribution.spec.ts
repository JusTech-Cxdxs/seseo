import { expect, test } from "@playwright/test";
import { metaSignature, signIn, WA_PHONE_ID } from "./helpers";

test("broadcast: audience, exclusions and cost before sending, then results", async ({ page }) => {
  await signIn(page);
  await page.goto("/app/broadcasts");
  await page.getByLabel("Name (only your team sees it)").fill(`E2E broadcast ${Date.now()}`);
  await page.getByLabel("Approved template name").fill("new_arrivals");
  await page.getByLabel(/Template variables/).fill("{{first_name}}\n{{last_product|our new arrivals}}");
  await page.getByLabel(/^Message \(email/).fill("Hi {{first_name}}, new arrivals are in!");
  await page.getByRole("button", { name: "Check audience and cost" }).click();
  await expect(page).toHaveURL(/\/app\/broadcasts\/[\w-]+$/);
  await expect(page.getByTestId("included-count")).toBeVisible();
  await expect(page.getByTestId("cost-usd")).toContainText("US$");
  await expect(page.getByText("Left out, and why")).toBeVisible();
  const included = Number(await page.getByTestId("included-count").innerText());
  if (included > 0) {
    await expect(page.getByTestId("sample").first()).toContainText("Hi ");
    await page.getByRole("button", { name: "Send or schedule" }).click();
    await expect(page.getByRole("status")).toContainText(/Sending to \d+ customers now/);
    // The worker dispatches it within a second or two.
    await expect
      .poll(async () => {
        await page.reload();
        return page.getByTestId("results").count();
      }, { timeout: 30_000 })
      .toBe(1);
    await expect(page.getByTestId("recipients")).toBeVisible();
  }
});

test("content: plan a week of drafts and make platform versions", async ({ page }) => {
  await signIn(page);
  await page.goto("/app/content");
  await expect(page.getByTestId("plan-card")).toBeVisible();
  await page.getByRole("button", { name: "Plan it" }).click();
  await expect(page.getByRole("status")).toContainText(/draft posts planned|already planned/);
  await page.goto("/app/content");
  const before = await page.getByTestId("post-item").count();
  await page.getByTestId("repurpose").first().click();
  await expect.poll(async () => page.getByTestId("post-item").count()).toBeGreaterThanOrEqual(before + 4);
});

test("voice note without a transcription provider: the agent asks the customer to type", async ({ request, page }) => {
  const wa = `234807${String(Date.now()).slice(-7)}`;
  const body = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ changes: [{ field: "messages", value: { metadata: { phone_number_id: WA_PHONE_ID }, contacts: [{ wa_id: wa, profile: { name: `Voice Customer ${wa.slice(-4)}` } }], messages: [{ from: wa, id: `wamid.voice.${Date.now()}`, timestamp: String(Math.floor(Date.now() / 1000)), type: "audio", audio: { id: "MEDIA-E2E", mime_type: "audio/ogg; codecs=opus", voice: true } }] } }] }],
  });
  expect((await request.post("/api/webhooks/meta", { data: body, headers: { "content-type": "application/json", "x-hub-signature-256": metaSignature(body) } })).status()).toBe(200);
  await signIn(page);
  await page.goto("/app?ch=whatsapp");
  await page.getByTestId("inbox-list").getByText(`Voice Customer ${wa.slice(-4)}`).first().click();
  await expect(page.getByTestId("thread")).toContainText(/type that for me|transcript|“/, { timeout: 45_000 });
});
