import { expect, test } from "@playwright/test";
import { signIn } from "./helpers";

test("owner: instalment plan, reschedule with audit, collection rules, receipt and part refund", async ({ page, context }) => {
  await signIn(page);
  const phone = `0803${Math.floor(1_000_000 + Math.random() * 8_999_999)}`;

  // An order on instalments, made by the team.
  await page.goto("/app/sales");
  await page.getByLabel("Customer’s phone").fill(phone);
  await page.getByLabel("Name (only if new)").fill("Amaka Plan");
  await page.getByLabel("Product").selectOption({ label: "Demo D2 Pickup · ₦29,900,000 · 9 left" }).catch(async () => {
    const opt = page.getByLabel("Product").locator("option", { hasText: "Demo D2 Pickup" }).first();
    await page.getByLabel("Product").selectOption((await opt.getAttribute("value"))!);
  });
  await page.getByLabel("Months").fill("3");
  await page.getByRole("button", { name: "Create order" }).click();
  await expect(page.getByRole("status")).toContainText(/Order SO-\d{4}-\w+ created/);
  const ref = (await page.getByRole("status").textContent())!.match(/SO-\d{4}-\w+/)![0];

  // The instalment book lists the plan; a person moves instalment 2 with a reason.
  await page.getByTestId("tab-instalments").click();
  await expect(page.getByTestId("instalment-book")).toBeVisible();
  const plan = page.getByTestId("plan-row").filter({ hasText: ref });
  await plan.getByText("Edit schedule").click();
  const second = plan.getByTestId("plan-instalment").nth(1);
  const current = await second.locator('input[type="date"]').inputValue();
  const moved = new Date(`${current}T12:00:00Z`);
  moved.setUTCDate(moved.getUTCDate() + 10);
  const newDue = moved.toISOString().slice(0, 10);
  await second.locator('input[type="date"]').fill(newDue);
  await second.getByLabel("Reason").fill("Salary comes on the 25th");
  await second.getByRole("button", { name: "Reschedule" }).click();
  await expect(second.getByRole("status")).toContainText("Due date moved");
  await page.reload();
  const planAgain = page.getByTestId("plan-row").filter({ hasText: ref });
  await planAgain.getByText("Edit schedule").click();
  await expect(planAgain.getByTestId("plan-audit")).toContainText(`moved ${current} → ${newDue}`);
  await expect(planAgain.getByTestId("plan-audit")).toContainText("Salary comes on the 25th");

  // Collection rules save.
  await page.getByTestId("va-toggle").check();
  await page.getByRole("button", { name: "Save collection rules" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Collection rules saved" })).toBeVisible();
  await page.getByTestId("va-toggle").uncheck();
  await page.getByRole("button", { name: "Save collection rules" }).click();

  // A payment link for exactly the first instalment; the customer pays on the test checkout.
  await page.getByTestId("tab-orders").click();
  const row = page.getByTestId("order-row").filter({ hasText: ref });
  await row.getByRole("button", { name: /Send payment link/ }).click();
  await expect(row.getByRole("status")).toContainText(/Link/);
  await page.getByTestId("tab-payments").click();
  const payRow = page.getByTestId("payment-row").filter({ hasText: ref }).first();
  const payRef = (await payRow.locator("td").first().textContent())!.trim();
  const pay = await context.newPage();
  await pay.goto(`/pay/${payRef}`);
  await expect(pay.getByTestId("pay-amount")).toHaveText("₦8,970,000");
  await pay.getByTestId("pay-test").click();
  await expect(pay.getByTestId("pay-result")).toHaveText(/Payment received/);

  // Receipt page from the payments table.
  await page.reload();
  const paidRow = page.getByTestId("payment-row").filter({ hasText: payRef });
  const href = await paidRow.getByRole("link", { name: "Receipt" }).getAttribute("href");
  const receipt = await context.newPage();
  await receipt.goto(href!);
  await expect(receipt.getByTestId("receipt-amount")).toHaveText("₦8,970,000");
  await expect(receipt.getByTestId("receipt-balance")).toContainText("Balance ₦20,930,000");
  // Without the token: not found.
  const bare = await receipt.goto(`/r/${payRef}`);
  expect(bare?.status()).toBe(404);

  // Part refund with a reason.
  await paidRow.getByTestId("refund-open").click();
  await paidRow.getByLabel("Amount (₦)").fill("100000");
  await paidRow.getByLabel("Reason").fill("Goodwill for late delivery");
  await paidRow.getByRole("button", { name: "Refund" }).click();
  await expect(paidRow.getByRole("status")).toContainText(/Refund done/);
  // The refund comes off what was paid: the deposit stays paid and the next instalment is unchanged.
  await receipt.goto(href!);
  await expect(receipt.getByTestId("receipt-balance")).toContainText("Balance ₦20,930,000; next ₦6,976,666.68 due");
});
