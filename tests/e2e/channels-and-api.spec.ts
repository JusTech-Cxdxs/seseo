import { expect, test } from "@playwright/test";
import { makeApiKey, metaSignature, signIn, WA_PHONE_ID } from "./helpers";
import { resetDemoStock } from "./helpers";

test.beforeAll(resetDemoStock);

test("WhatsApp: Meta's webhook check, signed messages in, agent reply out", async ({ request, page }) => {
  const challenge = await request.get(`/api/webhooks/meta?hub.mode=subscribe&hub.verify_token=${process.env.META_VERIFY_TOKEN ?? "local-verify-token"}&hub.challenge=12345`);
  expect(await challenge.text()).toBe("12345");
  expect((await request.get("/api/webhooks/meta?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1")).status()).toBe(403);

  const id = `wamid.e2e.${Date.now()}`;
  const wa = `234809${String(Date.now()).slice(-7)}`;
  const body = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ changes: [{ field: "messages", value: { metadata: { phone_number_id: WA_PHONE_ID }, contacts: [{ wa_id: wa, profile: { name: `Zainab Musa ${wa.slice(-4)}` } }], messages: [{ from: wa, id, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: "Sannu, how much is the 18-seater bus?" }, referral: { source_type: "ad", source_id: "AD-E2E", headline: "School bus promo", ctwa_clid: "CLID-E2E" } }] } }] }],
  });
  expect((await request.post("/api/webhooks/meta", { data: body, headers: { "content-type": "application/json", "x-hub-signature-256": "sha256=deadbeef" } })).status()).toBe(401);
  const ok = await request.post("/api/webhooks/meta", { data: body, headers: { "content-type": "application/json", "x-hub-signature-256": metaSignature(body) } });
  expect(ok.status()).toBe(200);
  // Re-delivery is harmless.
  await request.post("/api/webhooks/meta", { data: body, headers: { "content-type": "application/json", "x-hub-signature-256": metaSignature(body) } });

  await signIn(page);
  await page.goto("/app?ch=whatsapp");
  await page.getByTestId("inbox-list").getByText(`Zainab Musa ${wa.slice(-4)}`).first().click();
  await expect(page.getByTestId("thread")).toContainText("₦45,000,000", { timeout: 30_000 });
  await expect(page.getByText("Started from an ad: School bus promo")).toBeVisible();
  await expect(page.getByTestId("thread").getByText("how much is the 18-seater bus?")).toHaveCount(1);
});

test("integration API: keys, permissions, an enquiry from another system", async ({ request }) => {
  expect((await request.post("/api/v1/contacts", { data: { phone: "08030000000" } })).status()).toBe(401);
  const key = await makeApiKey(["contacts:write", "contacts:read", "events:write"]);
  const h = { authorization: `Bearer ${key}` };
  const c = await request.post("/api/v1/contacts", { headers: h, data: { name: "Bola Ade", phone: "0803 777 0000", tags: ["fleet"], facts: { "Fleet size": "12" }, external_ref: "EJO-CUST-1" } });
  expect(c.status()).toBe(201);
  const got = await request.get("/api/v1/contacts?phone=08037770000", { headers: h });
  expect(await got.json()).toMatchObject({ name: "Bola Ade", phone: "+2348037770000", facts: [{ label: "Fleet size", value: "12" }] });
  const ev = await request.post("/api/v1/events", { headers: h, data: { type: "enquiry", reference: "IZ-2026-000999", contact: { name: "Bola Ade", phone: "08037770000" }, message: "Need a quote for 3 trucks", data: { product: "N55" } } });
  expect(ev.status()).toBe(202);
  expect((await ev.json()).follow_up_id).toBeTruthy();
  // A key without the permission is refused.
  expect((await request.get("/api/v1/orders", { headers: h })).status()).toBe(403);
  // Bad input is a clear 422, not a crash.
  expect((await request.post("/api/v1/contacts", { headers: h, data: { email: "not-an-email" } })).status()).toBe(422);
});
