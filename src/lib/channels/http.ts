import { randomUUID } from "node:crypto";
import { env } from "@/lib/env";
import { ChannelError } from "./types";

/** Every call that was not sent because delivery is in dry-run mode, newest last (tests read it). */
export const dryRunLog: Array<{ url: string; body: unknown; at: number }> = [];

/**
 * JSON request to a platform API. In dry-run mode nothing leaves the server: the call is recorded and a
 * fake id returned, so demos and tests run end to end without real accounts.
 */
export async function platformFetch<T = Record<string, unknown>>(
  url: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string>; form?: boolean; timeoutMs?: number } = {},
): Promise<T> {
  if (env.deliveryMode === "dry-run") {
    dryRunLog.push({ url: url.replace(/access_token=[^&]+/, "access_token=***"), body: init.body, at: Date.now() });
    if (dryRunLog.length > 500) dryRunLog.shift();
    const fake = `dry_${randomUUID().slice(0, 12)}`;
    return { id: fake, message_id: fake, messages: [{ id: fake }], recipient_id: "dry", data: { publish_id: fake }, messageId: fake } as T;
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), init.timeoutMs ?? 20_000);
  try {
    const res = await fetch(url, {
      method: init.method ?? "POST",
      headers: { ...(init.body && !init.form ? { "content-type": "application/json" } : {}), ...init.headers },
      body: init.body === undefined ? undefined : init.form ? new URLSearchParams(init.body as Record<string, string>) : JSON.stringify(init.body),
      signal: ctrl.signal,
    });
    const text = await res.text();
    let json: unknown = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text.slice(0, 500) };
    }
    if (!res.ok) {
      const err = (json as { error?: { message?: string; code?: number | string } }).error;
      // 429 and 5xx are worth retrying; 4xx (bad token, invalid recipient, outside window) are not.
      throw new ChannelError(err?.message ?? `HTTP ${res.status}`, res.status === 429 || res.status >= 500, String(err?.code ?? res.status));
    }
    return json as T;
  } catch (e) {
    if (e instanceof ChannelError) throw e;
    throw new ChannelError(e instanceof Error ? e.message : String(e), true, "network");
  } finally {
    clearTimeout(timer);
  }
}
