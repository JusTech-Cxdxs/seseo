import { platformFetch } from "@/lib/channels/http";
import { env } from "@/lib/env";

/**
 * Calls to Meta's Marketing API (Graph) with the business's own ads token.
 *
 * In dry-run mode nothing leaves the server (platformFetch records the call and returns a fake id).
 * In live mode errors are turned into plain sentences a business owner can act on, keeping Meta's own
 * user-facing message (error_user_msg) and the error code for support.
 */

export class AdsError extends Error {
  constructor(
    message: string,
    public retryable = false,
    public code = "",
  ) {
    super(message);
    this.name = "AdsError";
  }
}

export const graphBase = () => `https://graph.facebook.com/${env.graphVersion}`;

type MetaErrorBody = {
  message?: string;
  type?: string;
  code?: number;
  error_subcode?: number;
  error_user_title?: string;
  error_user_msg?: string;
  fbtrace_id?: string;
};

/** Meta's error → a sentence for the owner. Exported for tests. */
export function explainMetaError(e: MetaErrorBody, status: number): AdsError {
  const code = Number(e.code ?? 0);
  const sub = Number(e.error_subcode ?? 0);
  const raw = `${e.error_user_title ?? ""} ${e.error_user_msg ?? ""} ${e.message ?? ""}`;
  const metaSays = e.error_user_msg ? `${e.error_user_title ? `${e.error_user_title}: ` : ""}${e.error_user_msg}` : e.message ?? `HTTP ${status}`;
  const tag = ` (Meta error ${code || status}${sub ? `/${sub}` : ""})`;
  const retryable = status === 429 || status >= 500 || [1, 2, 4, 17, 32, 341, 613, 80004].includes(code);
  let text: string;
  if (code === 190) text = "Meta no longer accepts the ads access token (it expired or was revoked). Create a new system-user token with the ads_management permission in Meta Business Settings and save it under Settings → Payment and ads keys.";
  else if ([10, 200, 294, 270].includes(code) || /permission/i.test(raw)) text = `The ads token is missing a permission Meta needs. Give the system user ads_management (and access to the ad account and Page) in Meta Business Settings. Meta says: ${metaSays}`;
  else if (/terms of service|tos/i.test(raw) && /audience/i.test(raw)) text = "Meta needs you to accept the Custom Audience terms for this ad account first (Ads Manager → Audiences → accept the terms), then try again.";
  else if (/payment method|funding source|billing/i.test(raw)) text = "The ad account has no working payment method. Add one in Meta Ads Manager → Billing, then try again.";
  else if (/whatsapp/i.test(raw) && /(link|connect|phone)/i.test(raw)) text = `Meta can't use the WhatsApp number for this ad. Link the number to your Facebook Page (Page settings → Linked accounts → WhatsApp). Meta says: ${metaSays}`;
  else if (retryable) text = `Meta is busy or limiting how fast Seseo may call it; this will be retried. Meta says: ${metaSays}`;
  else text = `Meta refused the request. ${metaSays}`;
  return new AdsError(text + tag, retryable, String(code || status));
}

export type GraphInit = {
  token: string;
  method?: "GET" | "POST" | "DELETE";
  body?: Record<string, unknown>;
  query?: Record<string, string | number | undefined>;
  timeoutMs?: number;
};

/** One Graph call. `path` is relative ("act_1/campaigns") or a full paging URL Meta gave back. */
export async function graph<T = Record<string, unknown>>(path: string, init: GraphInit): Promise<T> {
  const url = new URL(path.startsWith("http") ? path : `${graphBase()}/${path.replace(/^\//, "")}`);
  for (const [k, v] of Object.entries(init.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
  const method = init.method ?? (init.body ? "POST" : "GET");
  if (env.deliveryMode === "dry-run") {
    return platformFetch<T>(url.toString(), { method, body: init.body ?? (method === "GET" ? undefined : {}), headers: { authorization: "Bearer ***" } });
  }
  if (!init.token) throw new AdsError("Connect the Meta ad account first: add the ads access token under Settings → Payment and ads keys.");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), init.timeoutMs ?? 30_000);
  let res: Response;
  try {
    res = await fetch(url.toString(), {
      method,
      headers: { authorization: `Bearer ${init.token}`, ...(init.body ? { "content-type": "application/json" } : {}) },
      body: init.body ? JSON.stringify(init.body) : undefined,
      signal: ctrl.signal,
    });
  } catch (e) {
    throw new AdsError(`Could not reach Meta (${e instanceof Error ? e.message : String(e)}). This will be retried.`, true, "network");
  } finally {
    clearTimeout(timer);
  }
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { raw: text.slice(0, 300) };
  }
  if (!res.ok || json.error) throw explainMetaError((json.error as MetaErrorBody) ?? {}, res.status);
  return json as T;
}

/** Follows `paging.next` up to `maxPages`. */
export async function graphAll<T>(path: string, init: GraphInit, maxPages = 20): Promise<T[]> {
  const out: T[] = [];
  let next: string | undefined = path;
  let first = true;
  for (let i = 0; next && i < maxPages; i++) {
    const page: { data?: T[]; paging?: { next?: string } } = await graph(next, first ? init : { ...init, query: undefined });
    first = false;
    out.push(...(Array.isArray(page.data) ? page.data : []));
    next = page.paging?.next;
  }
  return out;
}
