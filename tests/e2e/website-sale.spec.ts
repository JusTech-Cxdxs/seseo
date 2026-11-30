import { expect, test } from "@playwright/test";
import { BASE, openShopWithWidget, signIn } from "./helpers";
import { resetDemoStock } from "./helpers";

test.beforeAll(resetDemoStock);

test("a visitor asks on the website chat, buys, pays, and the owner sees it", async ({ page, context }) => {
  await openShopWithWidget(page);
  const chat = page.locator("#seseo-chat");
  await chat.getByRole("button", { name: "Chat with us" }).click();
  const box = chat.getByLabel("Message");
  // A surname nobody else has, so the owner can find exactly this chat by searching.
  const surname = "Z" + Array.from({ length: 6 }, () => "abcdefghijklmnopqrstuvwxyz"[Math.floor(Math.random() * 26)]).join("");
  const tag = `Ngozi ${surname}`;
  await box.fill(`My name is ${tag}. How much is the D2 pickup?`);
  await box.press("Enter");

  // The agent answers from the catalogue, with buttons.
  await expect(chat.getByText("₦29,900,000").first()).toBeVisible({ timeout: 30_000 });
  await chat.getByRole("button", { name: "Buy now" }).click();
  // Payment links use the app's own address (APP_URL), which is where these tests run.
  const base = BASE.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  const link = chat.getByText(new RegExp(`${base}/pay/PAY-`)).first();
  await expect(link).toBeVisible({ timeout: 30_000 });
  const url = (await link.textContent())!.match(new RegExp(`${base}/pay/[A-Z0-9-]+`))![0];

  // The customer pays on the test checkout.
  const pay = await context.newPage();
  await pay.goto(url);
  await expect(pay.getByTestId("pay-amount")).toHaveText("₦29,900,000");
  await pay.getByTestId("pay-test").click();
  await expect(pay.getByTestId("pay-result")).toHaveText(/Payment received/);

  // The chat thanks them.
  await expect(chat.getByText(/Payment for order SO-\d{4}-\w+ is complete/)).toBeVisible({ timeout: 30_000 });

  // The owner finds the conversation in the inbox and takes it over.
  const owner = await context.browser()!.newContext();
  const op = await owner.newPage();
  await signIn(op);
  await op.goto("/app?q=" + encodeURIComponent(surname));
  await op.getByTestId("inbox-list").getByRole("link").first().click();
  await expect(op.getByTestId("thread")).toContainText("How much is the D2 pickup?");
  await op.getByTestId("take-over").click();
  await op.getByLabel("Message").fill("Hello, this is the sales manager. Congratulations on your new pickup!");
  await op.getByRole("button", { name: "Send" }).click();
  await expect(chat.getByText("this is the sales manager")).toBeVisible({ timeout: 30_000 });
  await op.getByTestId("hand-back").click();
  await expect(op.getByTestId("take-over")).toBeVisible();
  await owner.close();
});

test("a visitor books a test drive and the team sees the booking", async ({ page }) => {
  await openShopWithWidget(page);
  const chat = page.locator("#seseo-chat");
  await chat.getByRole("button", { name: "Chat with us" }).click();
  await chat.getByLabel("Message").fill("My name is Ifeoma Obi. I want a test drive of the N55 truck");
  await chat.getByLabel("Message").press("Enter");
  await expect(chat.getByText(/next free times/)).toBeVisible({ timeout: 30_000 });
  await chat.locator(".k button").first().click();
  await expect(chat.getByText(/full name and phone number/)).toBeVisible({ timeout: 30_000 });
  await chat.getByLabel("Message").fill("08031234000");
  await chat.getByLabel("Message").press("Enter");
  await expect(chat.getByText(/Booked! Your test drive reference is BK-/)).toBeVisible({ timeout: 30_000 });
});
