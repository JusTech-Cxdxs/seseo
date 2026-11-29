import { expect, test } from "@playwright/test";
import { db, openShopWithWidget, signIn } from "./helpers";
import { resetDemoStock } from "./helpers";

test.beforeAll(resetDemoStock);

/** The demo business switches to "a person approves every reply" for this test, then back. */
test("approval mode: the agent drafts, the owner approves, the customer gets the reply", async ({ page, browser }) => {
  const pool = db();
  await pool.query(`update businesses set playbook = jsonb_set(playbook, '{replyMode}', '"approve_all"') where name = 'Eko Motors'`);
  try {
    await openShopWithWidget(page);
    const chat = page.locator("#seseo-chat");
    await chat.getByRole("button", { name: "Chat with us" }).click();
    const tag = `Kemi ${Date.now() % 100000}`;
    await chat.getByLabel("Message").fill(`My name is ${tag}. How much is the F90 heavy truck?`);
    await chat.getByLabel("Message").press("Enter");

    const owner = await browser.newContext();
    const op = await owner.newPage();
    await signIn(op);
    await op.goto("/app?f=approve");
    const row = op.getByTestId("inbox-list").getByRole("link").filter({ hasText: tag });
    await expect(row).toBeVisible({ timeout: 30_000 });
    await row.click();
    const draft = op.getByTestId("draft");
    await expect(draft).toContainText("₦72,000,000");
    // Nothing reached the customer yet.
    await expect(chat.getByText("₦72,000,000")).toHaveCount(0);
    await draft.getByRole("textbox").fill("The F90 heavy truck is ₦72,000,000. Would you like to see it this week?");
    await op.getByTestId("approve-draft").click();
    await expect(chat.getByText("Would you like to see it this week?")).toBeVisible({ timeout: 30_000 });
    await owner.close();
  } finally {
    await pool.query(`update businesses set playbook = jsonb_set(playbook, '{replyMode}', '"auto"') where name = 'Eko Motors'`);
    await pool.end();
  }
});
