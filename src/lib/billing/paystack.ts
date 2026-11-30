import { platformFetch } from "@/lib/channels/http";
import { env } from "@/lib/env";
import { billingConfig } from "./config";

/**
 * Seseo's own Paystack account (PLATFORM_PAYSTACK_SECRET), used only for Seseo's invoices to its customers.
 * Businesses' money never touches it. In dry-run mode the checkout is Seseo's test page and saved-card
 * charges succeed without leaving the server.
 */
export class PlatformPaymentError extends Error {}

export type PaystackAuthorization = {
  authorization_code?: string;
  reusable?: boolean;
  last4?: string;
  brand?: string;
  card_type?: string;
  exp_month?: string;
  exp_year?: string;
  channel?: string;
};

export type PaystackTransaction = {
  status?: string;
  reference?: string;
  amount?: number;
  currency?: string;
  gateway_response?: string;
  authorization?: PaystackAuthorization;
  customer?: { customer_code?: string; email?: string };
  plan?: string | { plan_code?: string } | null;
  metadata?: Record<string, unknown> | string | null;
};

const dry = () => env.deliveryMode === "dry-run";

function headers() {
  const key = billingConfig.paystackSecret;
  if (!key) throw new PlatformPaymentError("Platform payments are not set up (PLATFORM_PAYSTACK_SECRET).");
  return { authorization: `Bearer ${key}` };
}

export async function initializeCheckout(input: { reference: string; email: string; amount: number; plan?: string; metadata: Record<string, unknown> }) {
  if (dry()) return { url: `${env.appUrl}/app/billing/pay/${encodeURIComponent(input.reference)}`, test: true };
  const r = await platformFetch<{ data?: { authorization_url?: string } }>("https://api.paystack.co/transaction/initialize", {
    headers: headers(),
    body: {
      email: input.email,
      amount: input.amount,
      currency: "NGN",
      reference: input.reference,
      callback_url: `${env.appUrl}/app/billing?reference=${encodeURIComponent(input.reference)}`,
      metadata: { ...input.metadata, seseo: "platform" },
      ...(input.plan ? { plan: input.plan } : {}),
    },
  });
  if (!r.data?.authorization_url) throw new PlatformPaymentError("Paystack did not return a checkout link.");
  return { url: r.data.authorization_url, test: false };
}

export async function verifyTransaction(reference: string): Promise<PaystackTransaction> {
  const r = await platformFetch<{ data?: PaystackTransaction }>(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, { method: "GET", headers: headers() });
  return r.data ?? {};
}

/** Charge a saved card. Returns Paystack's transaction (status "success" when the money is taken). */
export async function chargeAuthorization(input: { authorizationCode: string; email: string; amount: number; reference: string; metadata: Record<string, unknown> }): Promise<PaystackTransaction> {
  if (dry()) return { status: "success", reference: input.reference, amount: input.amount, currency: "NGN", gateway_response: "Approved (test)" };
  const r = await platformFetch<{ data?: PaystackTransaction }>("https://api.paystack.co/transaction/charge_authorization", {
    headers: headers(),
    body: { authorization_code: input.authorizationCode, email: input.email, amount: input.amount, currency: "NGN", reference: input.reference, metadata: { ...input.metadata, seseo: "platform" } },
  });
  return r.data ?? {};
}

/** Stop a Paystack-run subscription (when the owner cancels or moves plan). */
export async function disableSubscription(code: string, emailToken: string) {
  if (dry()) return;
  await platformFetch("https://api.paystack.co/subscription/disable", { headers: headers(), body: { code, token: emailToken } });
}
