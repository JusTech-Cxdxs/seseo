import { env } from "@/lib/env";
import { platformFetch } from "@/lib/channels/http";

/**
 * Payment links. Each business uses its own Paystack or Flutterwave keys, so customers pay the business
 * directly; Seseo never holds the money. In dry-run mode the link opens Seseo's test checkout instead.
 */
export type LinkInput = { reference: string; amount: number; currency: string; email: string; phone?: string | null; name?: string | null; description: string };

export async function createLink(provider: "paystack" | "flutterwave", keys: Record<string, string>, input: LinkInput): Promise<{ url: string; data: Record<string, unknown> }> {
  const callback = `${env.appUrl}/pay/${encodeURIComponent(input.reference)}/done`;
  if (env.deliveryMode === "dry-run" || (!keys.paystackSecret && !keys.flutterwaveSecret)) {
    return { url: `${env.appUrl}/pay/${encodeURIComponent(input.reference)}`, data: { test: true } };
  }
  if (provider === "paystack") {
    const r = await platformFetch<{ data?: { authorization_url?: string; access_code?: string } }>("https://api.paystack.co/transaction/initialize", {
      body: { email: input.email, amount: input.amount, currency: input.currency, reference: input.reference, callback_url: callback, metadata: { description: input.description, phone: input.phone } },
      headers: { authorization: `Bearer ${keys.paystackSecret}` },
    });
    if (!r.data?.authorization_url) throw new Error("Paystack did not return a payment link.");
    return { url: r.data.authorization_url, data: { accessCode: r.data.access_code } };
  }
  const r = await platformFetch<{ data?: { link?: string } }>("https://api.flutterwave.com/v3/payments", {
    body: {
      tx_ref: input.reference,
      amount: input.amount / 100,
      currency: input.currency,
      redirect_url: callback,
      customer: { email: input.email, phonenumber: input.phone ?? undefined, name: input.name ?? undefined },
      customizations: { title: input.description.slice(0, 60) },
    },
    headers: { authorization: `Bearer ${keys.flutterwaveSecret}` },
  });
  if (!r.data?.link) throw new Error("Flutterwave did not return a payment link.");
  return { url: r.data.link, data: {} };
}

/**
 * Asks the provider whether a payment really went through. A webhook alone is never trusted for the
 * amount: the verify call is the source of truth.
 */
export async function verify(provider: "paystack" | "flutterwave", keys: Record<string, string>, reference: string): Promise<{ paid: boolean; amount: number; currency: string; raw: Record<string, unknown> }> {
  if (provider === "paystack") {
    const r = await platformFetch<{ data?: { status?: string; amount?: number; currency?: string } }>(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, {
      method: "GET",
      headers: { authorization: `Bearer ${keys.paystackSecret ?? ""}` },
    });
    return { paid: r.data?.status === "success", amount: Number(r.data?.amount ?? 0), currency: r.data?.currency ?? "NGN", raw: (r.data ?? {}) as Record<string, unknown> };
  }
  const r = await platformFetch<{ data?: { status?: string; amount?: number; currency?: string } }>(
    `https://api.flutterwave.com/v3/transactions/verify_by_reference?tx_ref=${encodeURIComponent(reference)}`,
    { method: "GET", headers: { authorization: `Bearer ${keys.flutterwaveSecret ?? ""}` } },
  );
  return { paid: r.data?.status === "successful", amount: Math.round(Number(r.data?.amount ?? 0) * 100), currency: r.data?.currency ?? "NGN", raw: (r.data ?? {}) as Record<string, unknown> };
}
