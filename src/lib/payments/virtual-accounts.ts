import { randomInt } from "node:crypto";
import { and, asc, eq, inArray } from "drizzle-orm";
import { db, schema } from "@/db";
import { audit } from "@/lib/audit";
import { sendMessage } from "@/lib/conversations";
import { formatMoney } from "@/lib/money";
import { notifyOwner } from "@/lib/notify";
import { businessKeys, latestDm, markPaid, placeholderEmail, SaleError } from "@/lib/sales";
import { verify } from "./providers";
import { isDryRun, providerCall } from "./api";
import { collectionSettings } from "./collections";
import { amountDueNow } from "./schedule";

/**
 * Personal account numbers: each customer who agrees gets their own NUBAN (Paystack Dedicated Virtual
 * Account, or a Flutterwave permanent virtual account). A transfer into it arrives as a provider webhook,
 * is verified with the provider, and is matched to the customer's oldest open order or instalment: no
 * receipts to check, no fake alerts. The business's ordinary bank account flow stays for everyone else.
 *
 * Both providers sit behind the same functions: requestVirtualAccount, activeVirtualAccount and
 * reconcileVirtualTransfer.
 */

type VA = typeof schema.virtualAccounts.$inferSelect;
type Provider = "paystack" | "flutterwave";

export async function activeVirtualAccount(businessId: string, contactId: string) {
  const [va] = await db
    .select()
    .from(schema.virtualAccounts)
    .where(and(eq(schema.virtualAccounts.businessId, businessId), eq(schema.virtualAccounts.contactId, contactId), eq(schema.virtualAccounts.status, "active")))
    .limit(1);
  return va ?? null;
}

export async function virtualAccountOf(businessId: string, contactId: string) {
  const [va] = await db
    .select()
    .from(schema.virtualAccounts)
    .where(and(eq(schema.virtualAccounts.businessId, businessId), eq(schema.virtualAccounts.contactId, contactId)))
    .orderBy(asc(schema.virtualAccounts.createdAt))
    .limit(1);
  return va ?? null;
}

/** What the owner sees for each status. */
export const VA_STATUS_HELP: Record<string, string> = {
  pending: "Waiting for the provider to assign the account number. It usually takes a minute.",
  needs_validation:
    "The provider must verify this customer's identity (BVN) before it gives them an account number. Seseo never asks for BVN in chat. Ask the provider to enable account numbers without validation for your business, or give this customer your ordinary bank account.",
  failed: "The provider refused to create the account number. The reason is shown; the customer can still pay by link or bank transfer.",
  active: "Transfers into this number are matched to the customer's orders automatically.",
  deactivated: "No longer used.",
};

const splitName = (name: string | null) => {
  const parts = (name ?? "").trim().split(/\s+/).filter(Boolean);
  return { first: parts[0] ?? "", last: parts.slice(1).join(" ") || parts[0] || "" };
};

/**
 * The customer agreed in chat to have their own account number. Stores the consent, then asks the provider.
 * Returns the account (active, or pending/needs_validation/failed with the reason).
 */
export async function requestVirtualAccount(input: { businessId: string; contactId: string; consentMessageId?: string | null }) {
  const settings = await collectionSettings(input.businessId);
  if (!settings.virtualAccounts) throw new SaleError("Personal account numbers are not switched on for this business.");
  const provider = settings.virtualAccountProvider === "flutterwave" ? "flutterwave" : "paystack";
  const [contact] = await db.select().from(schema.contacts).where(and(eq(schema.contacts.id, input.contactId), eq(schema.contacts.businessId, input.businessId)));
  if (!contact) throw new SaleError("Customer not found");
  const name = splitName(contact.name);
  if (!name.first || !contact.name?.includes(" ")) throw new SaleError("Ask for the customer's full name (first and last) first, and save it with update_customer.");

  let [va] = await db.select().from(schema.virtualAccounts).where(and(eq(schema.virtualAccounts.businessId, input.businessId), eq(schema.virtualAccounts.contactId, input.contactId), eq(schema.virtualAccounts.provider, provider)));
  if (va && ["active", "pending", "needs_validation"].includes(va.status)) return va;
  if (!va) {
    [va] = await db
      .insert(schema.virtualAccounts)
      .values({ businessId: input.businessId, contactId: input.contactId, provider, status: "pending", consentAt: new Date(), consentMessageId: input.consentMessageId ?? null })
      .returning();
  } else {
    [va] = await db.update(schema.virtualAccounts).set({ status: "pending", failureReason: null, consentAt: new Date(), consentMessageId: input.consentMessageId ?? va.consentMessageId, updatedAt: new Date() }).where(eq(schema.virtualAccounts.id, va.id)).returning();
  }
  await audit({ businessId: input.businessId, actor: "customer", action: "virtual_account.consent", target: input.contactId, detail: { provider, messageId: input.consentMessageId ?? null } });
  return provider === "paystack" ? createPaystack(va, contact, settings.preferredBank) : createFlutterwave(va, contact);
}

async function save(va: VA, patch: Partial<VA>) {
  const [u] = await db.update(schema.virtualAccounts).set({ ...patch, updatedAt: new Date() }).where(eq(schema.virtualAccounts.id, va.id)).returning();
  if (patch.status && patch.status !== va.status && ["failed", "needs_validation"].includes(patch.status)) {
    const [c] = await db.select({ name: schema.contacts.name }).from(schema.contacts).where(eq(schema.contacts.id, va.contactId));
    await notifyOwner(va.businessId, "Account number not created", `🏦 ${u.provider === "paystack" ? "Paystack" : "Flutterwave"} did not create an account number for ${c?.name ?? "a customer"}: ${u.failureReason}. ${VA_STATUS_HELP[u.status]}`).catch(() => {});
  }
  return u;
}

const fakeNuban = () => `99${String(randomInt(0, 99_999_999)).padStart(8, "0")}`;

async function createPaystack(va: VA, contact: typeof schema.contacts.$inferSelect, preferredBank: string) {
  const [biz] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, va.businessId));
  const name = splitName(contact.name);
  if (isDryRun()) {
    return save(va, { status: "active", accountNumber: fakeNuban(), bankName: "Test Bank (test mode)", accountName: `${biz.name}/${contact.name}`.slice(0, 60), providerCustomer: `CUS_test_${contact.id.slice(0, 8)}`, raw: { test: true } });
  }
  const sk = businessKeys(biz).paystackSecret;
  if (!sk) return save(va, { status: "failed", failureReason: "Add your Paystack secret key under Settings first." });
  let code = va.providerCustomer;
  if (!code) {
    const c = await providerCall<{ customer_code?: string }>("paystack", sk, "/customer", {
      body: { email: contact.email ?? placeholderEmail(contact.id), first_name: name.first, last_name: name.last, phone: contact.phone ?? undefined, metadata: { seseo_contact: contact.id } },
    });
    if (!c.ok || !c.data?.customer_code) return save(va, { status: "failed", failureReason: `Paystack: ${c.message}`, raw: c.raw });
    code = c.data.customer_code;
    va = await save(va, { providerCustomer: code });
  }
  const d = await providerCall<{ id?: number; account_number?: string; account_name?: string; bank?: { name?: string }; assigned?: boolean }>("paystack", sk, "/dedicated_account", {
    body: { customer: code, preferred_bank: preferredBank, first_name: name.first, last_name: name.last, phone: contact.phone ?? undefined },
  });
  if (d.ok && d.data?.account_number) {
    const active = await save(va, { status: "active", accountNumber: d.data.account_number, accountName: d.data.account_name ?? null, bankName: d.data.bank?.name ?? null, providerRef: d.data.id ? String(d.data.id) : null, raw: d.raw });
    return active;
  }
  if (d.ok) return save(va, { status: "pending", raw: d.raw });
  if (/validat|bvn|identif|verif/i.test(d.message)) return save(va, { status: "needs_validation", failureReason: `Paystack: ${d.message}`, raw: d.raw });
  return save(va, { status: "failed", failureReason: `Paystack: ${d.message}`, raw: d.raw });
}

async function createFlutterwave(va: VA, contact: typeof schema.contacts.$inferSelect) {
  const [biz] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, va.businessId));
  const name = splitName(contact.name);
  const txRef = va.providerRef ?? `SVA-${contact.id.slice(0, 8)}-${Date.now().toString(36)}`;
  if (isDryRun()) {
    return save(va, { status: "active", accountNumber: fakeNuban(), bankName: "Test Bank (test mode)", accountName: `${biz.name}/${contact.name}`.slice(0, 60), providerRef: txRef, raw: { test: true } });
  }
  const sk = businessKeys(biz).flutterwaveSecret;
  if (!sk) return save(va, { status: "failed", failureReason: "Add your Flutterwave secret key under Settings first." });
  const r = await providerCall<{ account_number?: string; bank_name?: string; order_ref?: string; flw_ref?: string; note?: string }>("flutterwave", sk, "/virtual-account-numbers", {
    body: { email: contact.email ?? placeholderEmail(contact.id), is_permanent: true, tx_ref: txRef, phonenumber: contact.phone ?? undefined, firstname: name.first, lastname: name.last, narration: `${biz.name}/${contact.name}`.slice(0, 60) },
  });
  if (r.ok && r.data?.account_number) {
    return save(va, { status: "active", accountNumber: r.data.account_number, bankName: r.data.bank_name ?? null, accountName: `${biz.name}/${contact.name}`.slice(0, 60), providerRef: txRef, providerCustomer: r.data.order_ref ?? null, raw: r.raw });
  }
  // Flutterwave requires the customer's BVN for permanent accounts; Seseo does not collect it in chat.
  if (/bvn|validat|identif|verif/i.test(r.message)) return save(va, { status: "needs_validation", providerRef: txRef, failureReason: `Flutterwave: ${r.message}`, raw: r.raw });
  return save(va, { status: "failed", providerRef: txRef, failureReason: `Flutterwave: ${r.message}`, raw: r.raw });
}

/** Tell the customer their new account number (once it is active). */
export async function announceAccount(va: VA) {
  if (va.status !== "active" || !va.accountNumber) return;
  const convId = await latestDm(va.businessId, va.contactId);
  if (!convId) return;
  await sendMessage(
    convId,
    { text: `Your personal account number is ${va.accountNumber} (${va.bankName ?? "bank"}${va.accountName ? `, ${va.accountName}` : ""}). Transfers to it are matched to your order automatically, and you'll get a receipt here. You can save it for future payments.` },
    { author: "system", meta: { virtualAccount: va.id } },
  );
}

// ---------------------------------------------------------------- provider webhooks about the account itself

/** Paystack dedicatedaccount.assign.* and customeridentification.* events (already signature-checked). */
export async function paystackAccountEvent(businessId: string, event: string, data: Record<string, unknown>) {
  const customer = (data.customer ?? {}) as { customer_code?: string };
  const code = customer.customer_code ?? (data.customer_code as string | undefined);
  if (!code) return { ignored: "no customer code" };
  const [va] = await db.select().from(schema.virtualAccounts).where(and(eq(schema.virtualAccounts.businessId, businessId), eq(schema.virtualAccounts.provider, "paystack"), eq(schema.virtualAccounts.providerCustomer, code)));
  if (!va) return { ignored: "unknown customer" };
  if (event === "dedicatedaccount.assign.success") {
    const d = (data.dedicated_account ?? {}) as { id?: number; account_number?: string; account_name?: string; bank?: { name?: string } };
    if (!d.account_number) return { ignored: "no account number" };
    if (va.status === "active" && va.accountNumber === d.account_number) return { already: true };
    const u = await save(va, { status: "active", accountNumber: d.account_number, accountName: d.account_name ?? null, bankName: d.bank?.name ?? null, providerRef: d.id ? String(d.id) : va.providerRef, failureReason: null, raw: data });
    await announceAccount(u);
    return { active: true };
  }
  if (event === "dedicatedaccount.assign.failed") {
    await save(va, { status: "failed", failureReason: `Paystack: ${String((data as { reason?: string }).reason ?? "could not assign an account number")}`, raw: data });
    return { failed: true };
  }
  if (event === "customeridentification.success" && va.status !== "active") {
    const [contact] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, va.contactId));
    const settings = await collectionSettings(businessId);
    const u = await createPaystack(va, contact, settings.preferredBank);
    if (u.status === "active") await announceAccount(u);
    return { status: u.status };
  }
  if (event === "customeridentification.failed") {
    await save(va, { status: "needs_validation", failureReason: `Paystack could not verify the customer: ${String((data as { reason?: string }).reason ?? "identity check failed")}`, raw: data });
    return { failed: true };
  }
  return { ignored: event };
}

// ---------------------------------------------------------------- money into an account number

type Verified = { paid: boolean; amount: number; currency: string; raw: Record<string, unknown> };

async function verifyFlutterwaveById(keys: Record<string, string>, id: string): Promise<Verified> {
  const r = await providerCall<{ status?: string; amount?: number; currency?: string }>("flutterwave", keys.flutterwaveSecret ?? "", `/transactions/${encodeURIComponent(id)}/verify`);
  return { paid: r.ok && r.data?.status === "successful", amount: Math.round(Number(r.data?.amount ?? 0) * 100), currency: r.data?.currency ?? "NGN", raw: (r.data ?? {}) as Record<string, unknown> };
}

/**
 * A transfer landed in a customer's account number. Verified with the provider (the webhook alone is never
 * trusted), recorded once (unique on the provider's reference), matched to the customer's oldest open order
 * whose next instalment or balance equals the amount, else the order named in the narration, else their
 * oldest open order; anything above what is owed becomes credit, anything below is a part payment.
 */
export async function reconcileVirtualTransfer(input: { businessId: string; provider: Provider; providerTxId: string }) {
  const ref = input.provider === "paystack" ? input.providerTxId : `FLW-${input.providerTxId}`;
  const [existing] = await db.select().from(schema.payments).where(eq(schema.payments.reference, ref));
  if (existing) {
    if (existing.businessId !== input.businessId) return { ignored: "reference belongs to another business" };
    if (existing.status === "processing") return markPaid(ref, { confirmedBy: input.provider });
    return { already: true };
  }
  const [biz] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, input.businessId));
  if (!biz) return { ignored: "unknown business" };
  const keys = businessKeys(biz);
  const v: Verified = input.provider === "paystack" ? await verify("paystack", keys, ref).catch(() => ({ paid: false, amount: 0, currency: "", raw: {} })) : await verifyFlutterwaveById(keys, input.providerTxId).catch(() => ({ paid: false, amount: 0, currency: "", raw: {} }));
  if (!v.paid || v.amount <= 0) return { ignored: "provider could not verify this transfer" };
  const raw = v.raw as {
    channel?: string;
    payment_type?: string;
    tx_ref?: string;
    customer?: { customer_code?: string };
    authorization?: { receiver_bank_account_number?: string; narration?: string; sender_name?: string; sender_bank?: string };
    metadata?: { receiver_account_number?: string; narration?: string };
    narration?: string;
  };

  let va: VA | undefined;
  if (input.provider === "paystack") {
    if (raw.channel !== "dedicated_nuban") return { ignored: "not a transfer into an account number" };
    const number = raw.authorization?.receiver_bank_account_number ?? raw.metadata?.receiver_account_number;
    const code = raw.customer?.customer_code;
    const rows = await db.select().from(schema.virtualAccounts).where(and(eq(schema.virtualAccounts.businessId, input.businessId), eq(schema.virtualAccounts.provider, "paystack")));
    va = rows.find((r) => number && r.accountNumber === number) ?? rows.find((r) => code && r.providerCustomer === code);
  } else {
    const rows = await db.select().from(schema.virtualAccounts).where(and(eq(schema.virtualAccounts.businessId, input.businessId), eq(schema.virtualAccounts.provider, "flutterwave")));
    va = rows.find((r) => raw.tx_ref && r.providerRef === raw.tx_ref);
  }
  const narration = String(raw.authorization?.narration ?? raw.metadata?.narration ?? raw.narration ?? "").toUpperCase();
  const base = { businessId: input.businessId, provider: input.provider, reference: ref, amount: v.amount, currency: v.currency.toUpperCase() };
  const detail = { channel: "virtual_account", virtualAccountId: va?.id ?? null, sender: raw.authorization?.sender_name ?? null, senderBank: raw.authorization?.sender_bank ?? null, narration: narration || null, verified: raw };

  if (!va || base.currency !== biz.currency.toUpperCase()) {
    // Real money, but not for anyone we know (or the wrong currency): a person decides.
    const rows = await db.insert(schema.payments).values({ ...base, contactId: va?.contactId ?? null, status: "pending_review", providerData: { ...detail, review: !va ? "unknown account number" : `paid in ${base.currency}` } }).onConflictDoNothing().returning();
    if (!rows.length) return { already: true };
    await notifyOwner(input.businessId, "Transfer to check", `🏦 ${formatMoney(v.amount, base.currency)} arrived through ${input.provider} ${!va ? "into an account number Seseo doesn't know" : `in ${base.currency}`}. It is waiting under Orders & payments → Transfers to confirm.`).catch(() => {});
    return { review: true, reference: ref };
  }

  const open = await db
    .select()
    .from(schema.orders)
    .where(and(eq(schema.orders.businessId, input.businessId), eq(schema.orders.contactId, va.contactId), inArray(schema.orders.status, ["pending", "part_paid"])))
    .orderBy(asc(schema.orders.createdAt));
  const byAmount = open.find((o) => amountDueNow(o) === v.amount || o.total - o.paid === v.amount);
  const byNarration = open.find((o) => narration.includes(o.reference.toUpperCase()));
  const order = byAmount ?? byNarration ?? open[0] ?? null;
  const matchedBy = byAmount ? "amount" : byNarration ? "narration" : order ? "oldest_open_order" : "none";

  const rows = await db
    .insert(schema.payments)
    .values({ ...base, contactId: va.contactId, orderId: order?.id ?? null, status: "processing", providerData: { ...detail, matchedBy } })
    .onConflictDoNothing()
    .returning();
  if (!rows.length) return { already: true };
  const r = await markPaid(ref, { confirmedBy: input.provider });
  const [c] = await db.select({ name: schema.contacts.name }).from(schema.contacts).where(eq(schema.contacts.id, va.contactId));
  const owner =
    `💰 ${formatMoney(v.amount, base.currency)} from ${c?.name ?? "a customer"} arrived in their account number` +
    (order ? ` for order ${order.reference}${r.order && r.order.total > r.order.paid ? ` (balance ${formatMoney(r.order.total - r.order.paid, base.currency)})` : " (now fully paid)"}.` : ". No open order: kept as credit.") +
    (r.credit ? ` ${formatMoney(r.credit, base.currency)} over what was owed is kept as credit.` : "");
  await notifyOwner(input.businessId, "Payment received", owner).catch(() => {});
  return { paid: true, reference: ref, matchedBy, order: order?.reference ?? null, credit: r.credit ?? 0 };
}
