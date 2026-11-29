import { createHash, createHmac, randomBytes } from "node:crypto";
import { expect, type Page } from "@playwright/test";
import pg from "pg";

export const BASE = process.env.E2E_BASE_URL ?? "http://localhost:3000";
export const DEMO = { email: process.env.SEED_EMAIL ?? "demo@seseo.app", password: process.env.SEED_PASSWORD ?? "Seseo-demo-2026" };
export const WIDGET_KEY = "wc_demo_ekomotors";
export const WA_PHONE_ID = "100000000000001";

export const db = () => new pg.Pool({ connectionString: process.env.DATABASE_URL ?? "postgresql://seseo:seseo@localhost:5432/seseo", max: 2 });

export async function signIn(page: Page) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(DEMO.email);
  await page.getByLabel("Password").fill(DEMO.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/app/);
}

/** A business's website with the Seseo chat bubble on it. */
export async function openShopWithWidget(page: Page) {
  await page.route(`${BASE}/__demo-shop`, (r) =>
    r.fulfill({ contentType: "text/html", body: `<!doctype html><html><body><h1>Eko Motors</h1><script src="${BASE}/widget.js" data-seseo="${WIDGET_KEY}" async></script></body></html>` }),
  );
  await page.goto(`${BASE}/__demo-shop`);
  await page.locator("#seseo-chat").waitFor({ state: "attached" });
}

export function metaSignature(body: string) {
  return "sha256=" + createHmac("sha256", process.env.META_APP_SECRET ?? "local-meta-app-secret").update(body).digest("hex");
}

export async function makeApiKey(scopes: string[]) {
  const pool = db();
  const key = `ssk_live_${randomBytes(24).toString("base64url")}`;
  const biz = await pool.query("select id from businesses where name = 'Eko Motors' limit 1");
  await pool.query("insert into api_keys (business_id, name, prefix, hash, scopes) values ($1, 'e2e', $2, $3, $4)", [biz.rows[0].id, key.slice(0, 14), createHash("sha256").update(key).digest("hex"), JSON.stringify(scopes)]);
  await pool.end();
  return key;
}

/** Every run "buys" stock; put the demo stock back so runs don't depend on each other. */
export async function resetDemoStock() {
  const pool = db();
  await pool.query("update products set stock = 9 where stock is not null and business_id in (select id from businesses where name = 'Eko Motors')");
  await pool.query("delete from rate_limits");
  await pool.end();
}
