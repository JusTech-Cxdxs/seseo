import { createHmac, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { SignJWT } from "jose";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const jar = vi.hoisted(() => new Map<string, string>());
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: (n: string) => (jar.has(n) ? { name: n, value: jar.get(n) } : undefined), set: () => {}, delete: () => {} }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));

import { db, pool, schema } from "@/db";
import { POST as platformHook } from "@/app/api/webhooks/platform-paystack/route";
import { GET as assetRoute } from "@/app/p/[slug]/[asset]/route";
import { decidePartnerPayout } from "@/lib/actions/admin";
import { adminActor, requireAdmin, revenueSummary } from "@/lib/billing/admin";
import {
  access,
  agentGate,
  applyInvoicePaid,
  assertCanAddBusiness,
  assertCanSend,
  assertChannelAllowed,
  billingSweep,
  checkout,
  chooseLicence,
  choosePlan,
  evaluate,
  licenceSchedule,
  refresh,
} from "@/lib/billing/core";
import { DAY } from "@/lib/billing/config";
import { checkImage, commissionFor, decidePayout, partnerBalance, requestPayout, saveAsset, serveAsset } from "@/lib/billing/partners";
import { dryRunLog } from "@/lib/channels/http";
import { sendMessage } from "@/lib/conversations";
import { middleware } from "@/middleware";
import { createAccount, createBusiness } from "@/lib/onboarding";

const SK = "sk_test_platform";
const sign = (body: string) => createHmac("sha512", SK).update(body).digest("hex");
const hook = (body: string, sig?: string) => platformHook(new Request("http://x/api/webhooks/platform-paystack", { method: "POST", body, headers: sig ? { "x-paystack-signature": sig } : {} }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  jar.clear();
});
afterAll(() => pool.end());

async function newAccount(opts: { partnerSlug?: string } = {}) {
  const email = `${randomUUID()}@example.com`;
  const r = await createAccount({ name: "Owner", email, passwordHash: "x", businessName: `Biz ${randomUUID().slice(0, 6)}`, industry: "retail", partnerSlug: opts.partnerSlug ?? null });
  return { ...r, email };
}
const billingOf = async (accountId: string) => (await db.select().from(schema.accountBilling).where(eq(schema.accountBilling.accountId, accountId)))[0];
const invoicesOf = (accountId: string) => db.select().from(schema.platformInvoices).where(eq(schema.platformInvoices.accountId, accountId)).orderBy(schema.platformInvoices.dueAt);
const setBilling = (accountId: string, set: Partial<typeof schema.accountBilling.$inferInsert>) => db.update(schema.accountBilling).set(set).where(eq(schema.accountBilling.accountId, accountId));

/** Pretend to be Paystack's API for Seseo's own account. */
function paystack(opts: { verify?: (ref: string) => Record<string, unknown>; charge?: (body: Record<string, unknown>) => Record<string, unknown> } = {}) {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  vi.stubEnv("SESEO_DELIVERY", "live");
  vi.stubEnv("PLATFORM_PAYSTACK_SECRET", SK);
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const body = init.body ? JSON.parse(String(init.body)) : {};
    calls.push({ url: String(url), body });
    if (String(url).startsWith("smtp://")) return Response.json({ ok: true });
    if (url.includes("/transaction/initialize")) return Response.json({ status: true, data: { authorization_url: "https://checkout.paystack.com/plat123" } });
    if (url.includes("/transaction/verify/")) return Response.json({ status: true, data: opts.verify?.(decodeURIComponent(url.split("/").pop()!)) ?? {} });
    if (url.includes("/transaction/charge_authorization")) return Response.json({ status: true, data: opts.charge?.(body) ?? { status: "failed", gateway_response: "Insufficient Funds" } });
    return new Response("not mocked", { status: 500 });
  });
  return calls;
}
const card = { authorization_code: "AUTH_live1", reusable: true, last4: "4081", brand: "visa", exp_month: "12", exp_year: "2030" };

describe("subscription with Seseo's own Paystack", () => {
  it("checks out, verifies a signed charge.success, saves the card, and ignores replays and forgeries", async () => {
    const { account, email } = await newAccount();
    const before = await access(account.id);
    expect(before).toMatchObject({ status: "trialing", plan: "trial" });
    expect(before.trialDaysLeft).toBe(30);
    const r = await choosePlan(account.id, "starter");
    if (r.changed !== "invoice") throw new Error("expected an invoice");
    // ₦45,000 + 7.5% VAT
    expect(r.invoice).toMatchObject({ listAmount: 45_000_00, markup: 0, subtotal: 45_000_00, vat: 3_375_00, total: 48_375_00, vatBps: 750, status: "open" });
    expect(r.invoice.number).toMatch(/^SES-\d{4}-\d{6}$/);

    let charged = r.invoice.total;
    const calls = paystack({ verify: (ref) => ({ status: "success", reference: ref, amount: charged, currency: "NGN", authorization: card, customer: { customer_code: "CUS_1", email } }) });
    const link = await checkout(account.id, r.invoice.id);
    expect(link.url).toBe("https://checkout.paystack.com/plat123");
    expect(calls.find((c) => c.url.includes("initialize"))?.body).toMatchObject({ email, amount: 48_375_00, reference: r.invoice.reference, currency: "NGN" });

    const body = JSON.stringify({ event: "charge.success", data: { reference: r.invoice.reference, amount: 1 } });
    expect((await hook(body)).status).toBe(401);
    expect((await hook(body, "0".repeat(128))).status).toBe(401);
    // A short payment on verify is never accepted, whatever the webhook says.
    charged = 100;
    expect(await (await hook(body, sign(body))).json()).toMatchObject({ mismatch: true });
    expect((await invoicesOf(account.id))[0].status).toBe("open");
    charged = r.invoice.total;
    const ok = await hook(body, sign(body));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ paid: r.invoice.number, already: false });
    const b = await billingOf(account.id);
    expect(b).toMatchObject({ plan: "starter", status: "active", cardLast4: "4081", cardBrand: "visa", paystackCustomer: "CUS_1" });
    expect(b.authorization).not.toContain("AUTH_live1"); // sealed
    // The rest of the trial is kept: paid until a month after the trial would have ended.
    expect(b.currentPeriodEnd!.getTime()).toBeGreaterThan(Date.now() + 55 * DAY);
    const [a] = await db.select().from(schema.accounts).where(eq(schema.accounts.id, account.id));
    expect(a.plan).toBe("starter");
    // Paystack retries: nothing changes.
    expect(await (await hook(body, sign(body))).json()).toMatchObject({ already: true });
    expect(calls.some((c) => c.url.startsWith("smtp://") && String(c.body.subject).includes("Receipt"))).toBe(true);

    // Paystack-run subscription events.
    const create = JSON.stringify({ event: "subscription.create", data: { subscription_code: "SUB_1", email_token: "tok", customer: { customer_code: "CUS_1", email } } });
    await hook(create, sign(create));
    expect(await billingOf(account.id)).toMatchObject({ paystackSubscription: "SUB_1", paystackEmailToken: "tok" });
    const disable = JSON.stringify({ event: "subscription.disable", data: { subscription_code: "SUB_1" } });
    await hook(disable, sign(disable));
    expect(await billingOf(account.id)).toMatchObject({ cancelAtPeriodEnd: true, status: "active" });
    // When the paid period runs out the subscription ends: read-only, inbox kept.
    await setBilling(account.id, { currentPeriodEnd: new Date(Date.now() - DAY) });
    expect((await refresh(account.id)).status).toBe("cancelled");
    expect((await access(account.id)).readOnly).toBe(true);
  });

  it("refuses everything when the platform secret is not set", async () => {
    vi.stubEnv("PLATFORM_PAYSTACK_SECRET", "");
    const body = JSON.stringify({ event: "charge.success", data: { reference: "x" } });
    expect((await hook(body, sign(body))).status).toBe(401);
  });
});

describe("failed payment → grace → read-only", () => {
  it("renews monthly, retries the saved card, gives 7 days, then pauses the agent but keeps the inbox", async () => {
    const { account, business } = await newAccount();
    const r = await choosePlan(account.id, "growth");
    if (r.changed !== "invoice") throw new Error("expected an invoice");
    await applyInvoicePaid(r.invoice.reference, { via: "test", tx: { status: "success", amount: r.invoice.total, authorization: card } });
    // The month ran out yesterday.
    const end = new Date(Date.now() - DAY);
    await setBilling(account.id, { currentPeriodEnd: end, status: "active" });

    const calls = paystack({ charge: () => ({ status: "failed", gateway_response: "Insufficient Funds" }) });
    await billingSweep();
    const renewal = (await invoicesOf(account.id)).find((i) => i.periodStart?.getTime() === end.getTime())!;
    expect(renewal).toMatchObject({ status: "open", plan: "growth", attempts: 1, lastError: "Insufficient Funds", total: 161_250_00 });
    expect(calls.find((c) => c.url.includes("charge_authorization"))?.body).toMatchObject({ authorization_code: "AUTH_live1", amount: 161_250_00 });
    let b = await billingOf(account.id);
    expect(b.status).toBe("past_due");
    expect(b.graceEndsAt!.getTime()).toBe(end.getTime() + 7 * DAY);
    expect(calls.some((c) => c.url.startsWith("smtp://") && String(c.body.subject).includes("payment overdue"))).toBe(true);
    // Still working during grace, with a warning.
    expect(await agentGate(business.id)).toMatchObject({ paused: false });
    expect((await access(account.id)).graceDaysLeft).toBe(6);
    // A second sweep the same day doesn't charge again.
    await billingSweep();
    expect((await invoicesOf(account.id)).find((i) => i.id === renewal.id)!.attempts).toBe(1);

    // Paystack's own failure event keeps the clock and the status.
    const failed = JSON.stringify({ event: "invoice.payment_failed", data: { customer: { customer_code: "none", email: "nobody@example.com" }, subscription: { subscription_code: "nope" } } });
    expect(await (await hook(failed, sign(failed))).json()).toMatchObject({ ignored: "unknown subscription" });

    // Eight days late: read-only.
    await setBilling(account.id, { currentPeriodEnd: new Date(Date.now() - 8 * DAY) });
    await db.update(schema.platformInvoices).set({ periodStart: new Date(Date.now() - 8 * DAY) }).where(eq(schema.platformInvoices.id, renewal.id));
    await billingSweep();
    b = await billingOf(account.id);
    expect(b.status).toBe("read_only");
    expect(await agentGate(business.id)).toMatchObject({ paused: true });
    await expect(assertCanSend(business.id)).rejects.toThrow(/read-only/);
    const [ch] = await db.select().from(schema.channels).where(eq(schema.channels.businessId, business.id));
    const [contact] = await db.insert(schema.contacts).values({ businessId: business.id, name: "C" }).returning();
    const [conv] = await db.insert(schema.conversations).values({ businessId: business.id, channelId: ch.id, contactId: contact.id }).returning();
    await expect(sendMessage(conv.id, { text: "hi" }, { author: "human" })).rejects.toThrow(/read-only/);
    // The agent's messages (follow-ups) are held as drafts; the inbox itself is still readable.
    const held = await sendMessage(conv.id, { text: "nudge" }, { author: "ai" });
    expect(held.status).toBe("draft");
    expect((held.meta as { billingHold?: string }).billingHold).toMatch(/read-only/);

    // Paying the overdue invoice switches everything back on.
    paystack({ verify: (ref) => ({ status: "success", reference: ref, amount: renewal.total, currency: "NGN" }) });
    const body = JSON.stringify({ event: "charge.success", data: { reference: renewal.reference } });
    await hook(body, sign(body));
    b = await billingOf(account.id);
    expect(b).toMatchObject({ status: "active", graceEndsAt: null });
    expect(await agentGate(business.id)).toMatchObject({ paused: false });
  });

  it("an unpaid trial gets 7 days of grace, then goes read-only", () => {
    const now = new Date("2026-12-31T00:00:00Z");
    const trial = { status: "trialing", plan: "trial", trialEndsAt: new Date("2026-12-28T00:00:00Z"), pilotEndsAt: null, currentPeriodEnd: null, cancelAtPeriodEnd: false };
    expect(evaluate(trial, now, null)).toMatchObject({ status: "past_due", graceEndsAt: new Date("2027-01-04T00:00:00Z") });
    expect(evaluate(trial, new Date("2027-01-05T00:00:00Z"), null).status).toBe("read_only");
    expect(evaluate({ ...trial, trialEndsAt: new Date("2027-01-10T00:00:00Z") }, now, null).status).toBe("trialing");
    expect(evaluate({ ...trial, status: "comped" }, now, null).status).toBe("comped");
  });
});

describe("Enterprise licence instalments", () => {
  it("40% deposit + 3 monthly after a 30-day pilot, with VAT, reminders and saved-card charges", async () => {
    vi.stubEnv("SESEO_DELIVERY", "dry-run");
    const { account } = await newAccount();
    const { licence, invoices } = await chooseLicence(account.id, { mode: "instalments", depositPercent: 40, months: 3 });
    expect(licence).toMatchObject({ mode: "instalments", amount: 2_500_000_00, depositPercent: 40, months: 3 });
    expect(invoices.map((i) => i.subtotal)).toEqual([1_000_000_00, 500_000_00, 500_000_00, 500_000_00]);
    expect(invoices[0]).toMatchObject({ vat: 75_000_00, total: 1_075_000_00, instalmentNo: 1, kind: "licence" });
    expect(invoices.reduce((t, i) => t + i.subtotal, 0)).toBe(2_500_000_00);
    const b = await billingOf(account.id);
    expect(b).toMatchObject({ plan: "enterprise", status: "pilot" });
    expect(Math.round((b.pilotEndsAt!.getTime() - Date.now()) / DAY)).toBe(30);
    // The deposit is due when the pilot ends, then one a month.
    expect(invoices[0].dueAt.toISOString().slice(0, 10)).toBe(b.pilotEndsAt!.toISOString().slice(0, 10));
    expect(Math.round((invoices[1].dueAt.getTime() - invoices[0].dueAt.getTime()) / DAY)).toBeGreaterThanOrEqual(28);
    await expect(chooseLicence(account.id, { mode: "outright" })).rejects.toThrow(/already/);
    await expect(chooseLicence((await newAccount()).account.id, { mode: "instalments", depositPercent: 5, months: 3 })).rejects.toThrow(/deposit/);
    expect(licenceSchedule(100, 40, 3, new Date("2027-01-31T00:00:00Z"))).toEqual([
      { no: 1, due: "2027-01-31", amount: 40 },
      { no: 2, due: "2027-02-28", amount: 20 },
      { no: 3, due: "2027-03-31", amount: 20 },
      { no: 4, due: "2027-04-30", amount: 20 },
    ]);

    const mails = () => dryRunLog.filter((l) => l.url === "smtp://dry-run").map((l) => (l.body as { subject: string }).subject);
    const dep = invoices[0];
    const move = (days: number) => db.update(schema.platformInvoices).set({ dueAt: new Date(Date.now() + days * DAY) }).where(eq(schema.platformInvoices.id, dep.id));
    // Six days before: the one-week reminder, once.
    await move(6);
    await billingSweep();
    await billingSweep();
    expect(mails().filter((s) => s.includes(`${dep.number} due`))).toHaveLength(1);
    // Half a day before: the day-before reminder.
    await move(0.5);
    await billingSweep();
    expect(mails().filter((s) => s.includes(`${dep.number} due`))).toHaveLength(2);
    let [row] = await db.select().from(schema.platformInvoices).where(eq(schema.platformInvoices.id, dep.id));
    expect(row.reminders).toEqual(["7d", "1d"]);

    // Due now, a saved card and auto-charge allowed: charged on the due date.
    await setBilling(account.id, { authorization: (await import("@/lib/secret-box")).seal(JSON.stringify({ code: "AUTH_x" })), cardLast4: "1111" });
    await move(-0.01);
    await billingSweep();
    [row] = await db.select().from(schema.platformInvoices).where(eq(schema.platformInvoices.id, dep.id));
    expect(row).toMatchObject({ status: "paid", paidVia: "saved_card" });

    // The next instalment, overdue by 8 days with auto-charge switched off: read-only.
    await setBilling(account.id, { autoCharge: false, pilotEndsAt: new Date(Date.now() - 40 * DAY) });
    await db.update(schema.platformInvoices).set({ dueAt: new Date(Date.now() - 8 * DAY) }).where(eq(schema.platformInvoices.id, invoices[1].id));
    await billingSweep();
    expect((await billingOf(account.id)).status).toBe("read_only");
    [row] = await db.select().from(schema.platformInvoices).where(eq(schema.platformInvoices.id, invoices[1].id));
    expect(row.reminders).toContain("overdue");
    // Paying it (and nothing else overdue) brings the account back; the licence is paid when all are.
    await applyInvoicePaid(invoices[1].reference, { via: "transfer" });
    expect((await billingOf(account.id)).status).toBe("active");
    for (const i of invoices.slice(2)) await applyInvoicePaid(i.reference, { via: "transfer" });
    const [lic] = await db.select().from(schema.licences).where(eq(schema.licences.id, licence.id));
    expect(lic.status).toBe("paid");
  });
});

describe("plan limits", () => {
  it("businesses, channels and the monthly reply soft cap", async () => {
    vi.stubEnv("SESEO_DELIVERY", "dry-run");
    const { account, business } = await newAccount();
    // Trial: 3 businesses, every channel.
    await assertChannelAllowed(business.id, "tiktok");
    await createBusiness({ accountId: account.id, name: "Second", industry: "retail" });
    await assertCanAddBusiness(account.id);
    await expect(choosePlan(account.id, "starter")).rejects.toThrow(/Starter is for 1 business; this account has 2/);
    // Starter: one business, the four core channels.
    await setBilling(account.id, { plan: "starter", status: "active", currentPeriodEnd: new Date(Date.now() + 20 * DAY) });
    await expect(assertCanAddBusiness(account.id)).rejects.toThrow(/allows 1 business/);
    await expect(assertChannelAllowed(business.id, "tiktok")).rejects.toThrow(/doesn't include/);
    await expect(assertChannelAllowed(business.id, "telegram")).rejects.toThrow();
    await assertChannelAllowed(business.id, "whatsapp");

    const m = new Date().toISOString().slice(0, 7);
    await db.insert(schema.usage).values({ businessId: business.id, month: m, aiReplies: 1_250 });
    expect(await agentGate(business.id)).toMatchObject({ paused: false, forceApproval: false });
    await billingSweep();
    expect(Object.keys((await billingOf(account.id)).notices)).toContain(`usage:${m}:80`);
    // Above 1,500 (counted across the account's businesses): every agent reply waits for approval.
    await db.update(schema.usage).set({ aiReplies: 1_500 }).where(and(eq(schema.usage.businessId, business.id), eq(schema.usage.month, m)));
    expect(await agentGate(business.id)).toMatchObject({ paused: false, forceApproval: true });
    const a = await access(account.id);
    expect(a).toMatchObject({ overCap: true, replyPercent: 100 });
    await billingSweep();
    await billingSweep();
    const notices = Object.keys((await billingOf(account.id)).notices).filter((k) => k.startsWith(`usage:${m}`));
    expect(notices.sort()).toEqual([`usage:${m}:100`, `usage:${m}:80`]);

    // The agent itself: its reply becomes a draft, and the owner's reply mode is untouched.
    const { handleInbound } = await import("@/lib/conversations");
    const { runAgent } = await import("@/lib/agent/engine");
    const [wc] = await db.select().from(schema.channels).where(and(eq(schema.channels.businessId, business.id), eq(schema.channels.kind, "webchat")));
    await db.insert(schema.products).values({ businessId: business.id, name: "Ankara Bag", price: 25_000_00, stock: 5 });
    await handleInbound({ type: "message", channelKind: "webchat", channelExternalId: wc.externalId, from: { handle: `v_${randomUUID()}`, name: "Ada" }, externalId: randomUUID(), text: "Hello, how much is the Ankara bag?", attachments: [], at: new Date() });
    const [conv] = await db.select().from(schema.conversations).where(eq(schema.conversations.businessId, business.id));
    await runAgent(conv.id);
    const out = await db.select().from(schema.messages).where(and(eq(schema.messages.conversationId, conv.id), eq(schema.messages.direction, "out")));
    expect(out.length).toBeGreaterThan(0);
    expect(out.every((x) => x.status === "draft")).toBe(true);
    const [biz] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, business.id));
    expect((biz.playbook as { replyMode: string }).replyMode).toBe("approve_sales");
  });
});

describe("partners: referral, commission, cap, payouts", () => {
  let partnerId: string;
  let slug: string;
  let partnerUser: string;
  beforeAll(async () => {
    slug = `p-${randomUUID().slice(0, 8)}`;
    const [u] = await db.insert(schema.users).values({ email: `${slug}@example.com`, name: "Tolu", passwordHash: "x" }).returning();
    partnerUser = u.id;
    const [p] = await db.insert(schema.partners).values({ userId: u.id, slug, name: "Tolu", email: u.email, markupPercent: 10, commissionPercent: 20, page: { brand: "Tolu" } }).returning();
    partnerId = p.id;
  });

  it("credits sign-ups through the partner link, and remembers the partner from the page visit", async () => {
    const { account } = await newAccount({ partnerSlug: slug.toUpperCase() });
    expect(account.partnerId).toBe(partnerId);
    const res = middleware(new NextRequest(`http://localhost/p/${slug}`));
    expect(res.cookies.get("seseo_partner")?.value).toBe(slug);
    const sig = middleware(new NextRequest(`http://localhost/signup?partner=${slug}`));
    expect(sig.cookies.get("seseo_partner")?.value).toBe(slug);
    // First partner wins.
    const again = middleware(new NextRequest(`http://localhost/p/other`, { headers: { cookie: `seseo_partner=${slug}` } }));
    expect(again.cookies.get("seseo_partner")).toBeUndefined();
    // A suspended partner earns nothing from new sign-ups.
    await db.update(schema.partners).set({ status: "suspended" }).where(eq(schema.partners.id, partnerId));
    expect((await newAccount({ partnerSlug: slug })).account.partnerId).toBeNull();
    await db.update(schema.partners).set({ status: "active" }).where(eq(schema.partners.id, partnerId));
  });

  it("prices with the partner's markup, pays commission plus markup, and caps commission per deal", async () => {
    expect(commissionFor(2_500_000_00, 20, 1_000_000_00, 0)).toEqual({ raw: 500_000_00, commission: 500_000_00, capped: false });
    expect(commissionFor(2_500_000_00, 50, 1_000_000_00, 600_000_00)).toEqual({ raw: 1_250_000_00, commission: 400_000_00, capped: true });

    // Outright licence through the partner: ₦2.5m list + 10% markup.
    const { account } = await newAccount({ partnerSlug: slug });
    const { invoices } = await chooseLicence(account.id, { mode: "outright" });
    expect(invoices[0]).toMatchObject({ listAmount: 2_500_000_00, markup: 250_000_00, subtotal: 2_750_000_00, vat: 206_250_00, total: 2_956_250_00 });
    await applyInvoicePaid(invoices[0].reference, { via: "transfer" });
    await applyInvoicePaid(invoices[0].reference, { via: "transfer" }); // idempotent
    const cs = await db.select().from(schema.partnerCommissions).where(eq(schema.partnerCommissions.accountId, account.id));
    expect(cs).toHaveLength(1);
    expect(cs[0]).toMatchObject({ base: 2_500_000_00, percent: 20, commission: 500_000_00, markup: 250_000_00, amount: 750_000_00, capped: false });

    // Growth renewals for another referred account with a ₦70,000 cap: 30k, 30k, then 10k (capped), then 0 + markup.
    await db.update(schema.partners).set({ commissionCap: 70_000_00 }).where(eq(schema.partners.id, partnerId));
    vi.stubEnv("SESEO_DELIVERY", "dry-run");
    const second = await newAccount({ partnerSlug: slug });
    const r = await choosePlan(second.account.id, "growth");
    if (r.changed !== "invoice") throw new Error("expected an invoice");
    expect(r.invoice).toMatchObject({ listAmount: 150_000_00, markup: 15_000_00 });
    await applyInvoicePaid(r.invoice.reference, { via: "test", tx: { status: "success", authorization: card } });
    for (let i = 0; i < 3; i++) {
      await setBilling(second.account.id, { currentPeriodEnd: new Date(Date.now() - 60_000 * (i + 1)) });
      await billingSweep(); // renewal invoice + saved card (dry-run approves)
    }
    const rows = await db.select().from(schema.partnerCommissions).where(eq(schema.partnerCommissions.accountId, second.account.id)).orderBy(schema.partnerCommissions.createdAt);
    expect(rows.map((x) => x.commission)).toEqual([30_000_00, 30_000_00, 10_000_00, 0]);
    expect(rows.map((x) => x.capped)).toEqual([false, false, true, true]);
    expect(rows.every((x) => x.markup === 15_000_00)).toBe(true);
    await db.update(schema.partners).set({ commissionCap: null }).where(eq(schema.partners.id, partnerId));

    const bal = await partnerBalance(partnerId);
    expect(bal.available).toBe(750_000_00 + 70_000_00 + 4 * 15_000_00);
  });

  it("payout requests: sealed bank details, admin approval, mark paid, reject returns the balance", async () => {
    const before = await partnerBalance(partnerId);
    await expect(requestPayout(partnerId, { bank: "GTBank", accountNumber: "123", accountName: "Tolu Ade" })).rejects.toThrow(/NUBAN/);
    const p1 = await requestPayout(partnerId, { bank: "GTBank", accountNumber: "0123456789", accountName: "Tolu Ade" });
    expect(p1).toMatchObject({ amount: before.available, status: "requested", bankLabel: "GTBank ••6789 (Tolu Ade)" });
    expect(p1.bank).not.toContain("0123456789");
    expect(await partnerBalance(partnerId)).toMatchObject({ available: 0, inPayout: before.available });
    await expect(requestPayout(partnerId, { bank: "GTBank", accountNumber: "0123456789", accountName: "Tolu Ade" })).rejects.toThrow(/already/);

    // Only a platform admin decides, through the action.
    const [admin] = await db.insert(schema.users).values({ email: `${randomUUID()}@seseo.app`, name: "Admin", passwordHash: "x", isPlatformAdmin: true }).returning();
    const form = (d: Record<string, string>) => Object.entries(d).reduce((f, [k, v]) => (f.append(k, v), f), new FormData());
    jar.set("seseo", await token(partnerUser));
    await expect(decidePartnerPayout(form({ payoutId: p1.id, decision: "approve" }))).rejects.toThrow();
    expect((await db.select().from(schema.partnerPayouts).where(eq(schema.partnerPayouts.id, p1.id)))[0].status).toBe("requested");
    jar.set("seseo", await token(admin.id));
    await expect(decidePayout(p1.id, "paid", admin.id, { reference: "TRF1" })).rejects.toThrow(/Approve/);
    await decidePartnerPayout(form({ payoutId: p1.id, decision: "approve" }));
    await expect(decidePayout(p1.id, "paid", admin.id, {})).rejects.toThrow(/reference/);
    await decidePartnerPayout(form({ payoutId: p1.id, decision: "paid", reference: "TRF-2026-001" }));
    const [paid] = await db.select().from(schema.partnerPayouts).where(eq(schema.partnerPayouts.id, p1.id));
    expect(paid).toMatchObject({ status: "paid", paidReference: "TRF-2026-001", decidedBy: admin.id });
    expect(await partnerBalance(partnerId)).toMatchObject({ paid: before.available, inPayout: 0 });

    // A new earning, requested then rejected: back on the balance.
    const { account } = await newAccount({ partnerSlug: slug });
    const r = await choosePlan(account.id, "starter");
    if (r.changed !== "invoice") throw new Error("expected an invoice");
    await applyInvoicePaid(r.invoice.reference, { via: "test" });
    const p2 = await requestPayout(partnerId, { bank: "Access", accountNumber: "9876543210", accountName: "Tolu Ade" });
    expect(p2.amount).toBe(9_000_00 + 4_500_00);
    await decidePayout(p2.id, "reject", admin.id, { note: "Wrong name" });
    expect((await partnerBalance(partnerId)).available).toBe(13_500_00);
  });

  it("logo upload validation and serving", async () => {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(50)]);
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(50)]);
    const webp = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WEBPVP8 "), Buffer.alloc(20)]);
    const svg = (s: string) => Buffer.from(`<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10">${s}</svg>`);
    expect(checkImage(png, "logo")).toEqual({ ok: true, contentType: "image/png" });
    expect(checkImage(jpeg, "logo")).toEqual({ ok: true, contentType: "image/jpeg" });
    expect(checkImage(webp, "logo")).toEqual({ ok: true, contentType: "image/webp" });
    expect(checkImage(svg(`<circle cx="5" cy="5" r="4" fill="#7C3AED"/>`), "logo")).toEqual({ ok: true, contentType: "image/svg+xml" });
    for (const bad of [`<script>alert(1)</script>`, `<rect onload="alert(1)"/>`, `<a xlink:href="javascript:alert(1)"><rect/></a>`, `<foreignObject><div/></foreignObject>`, `<image href="https://evil.example/x.png"/>`, `<style>@import url(https://x)</style>`]) {
      expect(checkImage(svg(bad), "logo").ok).toBe(false);
    }
    expect(checkImage(Buffer.from(`<!DOCTYPE svg [<!ENTITY x "y">]><svg/>`), "logo").ok).toBe(false);
    expect(checkImage(Buffer.from("GIF89a....."), "logo")).toMatchObject({ ok: false, error: expect.stringMatching(/PNG, JPEG, WebP or SVG/) });
    expect(checkImage(Buffer.from("<html><script>x</script></html>"), "logo").ok).toBe(false);
    expect(checkImage(Buffer.alloc(0), "logo").ok).toBe(false);
    expect(checkImage(Buffer.concat([png, Buffer.alloc(600 * 1024)]), "logo")).toMatchObject({ ok: false, error: expect.stringMatching(/512 KB/) });
    expect(checkImage(Buffer.concat([png, Buffer.alloc(600 * 1024)]), "hero").ok).toBe(true);

    await expect(saveAsset(partnerId, "logo", svg(`<script/>`))).rejects.toThrow(/script/);
    await saveAsset(partnerId, "logo", png);
    await saveAsset(partnerId, "logo", jpeg); // replaces
    const res = await assetRoute(new Request(`http://x/p/${slug}/logo`), { params: Promise.resolve({ slug, asset: "logo" }) });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("content-security-policy")).toContain("sandbox");
    expect(Buffer.from(await res.arrayBuffer()).equals(jpeg)).toBe(true);
    expect((await serveAsset(slug, "hero")).status).toBe(404);
    expect((await serveAsset(slug, "secrets")).status).toBe(404);
    await db.update(schema.partners).set({ status: "suspended" }).where(eq(schema.partners.id, partnerId));
    expect((await serveAsset(slug, "logo")).status).toBe(404);
    await db.update(schema.partners).set({ status: "active" }).where(eq(schema.partners.id, partnerId));
  });
});

async function token(userId: string) {
  const [u] = await db.select().from(schema.users).where(eq(schema.users.id, userId));
  return new SignJWT({ sub: u.id, v: u.sessionVersion }).setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("1h").sign(new TextEncoder().encode(process.env.AUTH_SECRET));
}

describe("platform admin console", () => {
  it("is a 404 for everyone but platform admins, and adds up revenue", async () => {
    const notFound = (p: Promise<unknown>) => expect(p).rejects.toMatchObject({ digest: expect.stringMatching(/404|NOT_FOUND/) });
    await notFound(requireAdmin());
    const { user } = await newAccount();
    jar.set("seseo", await token(user.id));
    await notFound(requireAdmin());
    await expect(adminActor()).rejects.toThrow();
    const [admin] = await db.insert(schema.users).values({ email: `${randomUUID()}@seseo.app`, name: "Admin", passwordHash: "x", isPlatformAdmin: true }).returning();
    jar.set("seseo", await token(admin.id));
    expect((await requireAdmin()).id).toBe(admin.id);

    const r = await revenueSummary();
    expect(r.mrr).toBeGreaterThan(0);
    expect(r.licencePaid).toBeGreaterThanOrEqual(2_500_000_00 + 2_750_000_00);
    expect(r.accounts.length).toBeGreaterThan(3);
    const row = r.accounts.find((a) => a.id === user.id) ?? r.accounts[0];
    expect(row).toHaveProperty("last_activity");
  });
});
