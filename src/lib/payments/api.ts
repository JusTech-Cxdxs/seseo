import { env } from "@/lib/env";

/**
 * Small JSON client for Paystack and Flutterwave calls whose error messages matter (virtual accounts,
 * auto-debit, refunds). Unlike platformFetch it never throws on a 4xx: the caller gets the provider's own
 * message so the owner can be told in plain words what the provider wants.
 */
export type ApiResult<T> = { ok: boolean; status: number; message: string; data?: T; raw: Record<string, unknown>; retryable: boolean };

export const isDryRun = () => env.deliveryMode === "dry-run";

export async function providerCall<T = Record<string, unknown>>(
  provider: "paystack" | "flutterwave",
  secret: string,
  path: string,
  init: { method?: string; body?: unknown; timeoutMs?: number } = {},
): Promise<ApiResult<T>> {
  const base = provider === "paystack" ? "https://api.paystack.co" : "https://api.flutterwave.com/v3";
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), init.timeoutMs ?? 20_000);
  try {
    const res = await fetch(`${base}${path}`, {
      method: init.method ?? (init.body === undefined ? "GET" : "POST"),
      headers: { authorization: `Bearer ${secret}`, ...(init.body !== undefined ? { "content-type": "application/json" } : {}) },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text.slice(0, 500) };
    }
    const okFlag = provider === "paystack" ? json.status === true : json.status === "success";
    return {
      ok: res.ok && okFlag,
      status: res.status,
      message: String(json.message ?? (res.ok ? "ok" : `HTTP ${res.status}`)),
      data: json.data as T | undefined,
      raw: json,
      retryable: res.status === 429 || res.status >= 500,
    };
  } catch (e) {
    return { ok: false, status: 0, message: e instanceof Error ? e.message : String(e), raw: {}, retryable: true };
  } finally {
    clearTimeout(timer);
  }
}
