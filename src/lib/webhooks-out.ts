import { eq, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { signSeseo } from "@/lib/channels/signature";
import { env } from "@/lib/env";
import { checkWebhookUrl } from "@/lib/net";
import { open } from "@/lib/secret-box";

/** Delivers one event to one subscriber, signed. Thrown errors make the queue retry with backoff. */
export async function deliverWebhook(endpointId: string, event: Record<string, unknown>) {
  const [ep] = await db.select().from(schema.webhookEndpoints).where(eq(schema.webhookEndpoints.id, endpointId));
  if (!ep || !ep.active) return;
  const problem = await checkWebhookUrl(ep.url, { allowLocal: process.env.NODE_ENV !== "production" });
  if (problem) {
    await db.update(schema.webhookEndpoints).set({ active: false }).where(eq(schema.webhookEndpoints.id, ep.id));
    return;
  }
  const body = JSON.stringify(event);
  const secret = open(ep.secret) ?? "";
  if (env.deliveryMode === "dry-run" && !ep.url.startsWith("http://localhost") && !ep.url.startsWith("http://127.0.0.1")) {
    await db.update(schema.webhookEndpoints).set({ lastDeliveryAt: new Date(), failures: 0 }).where(eq(schema.webhookEndpoints.id, ep.id));
    return;
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10_000);
  try {
    const res = await fetch(ep.url, {
      method: "POST",
      redirect: "manual",
      signal: ctrl.signal,
      headers: { "content-type": "application/json", "user-agent": "Seseo-Webhooks/1", "seseo-signature": signSeseo(body, secret), "seseo-event": String(event.type) },
      body,
    });
    if (res.status >= 300) throw new Error(`Receiver answered ${res.status}`);
    await db.update(schema.webhookEndpoints).set({ lastDeliveryAt: new Date(), failures: 0 }).where(eq(schema.webhookEndpoints.id, ep.id));
  } catch (e) {
    // Switched off after 50 failures in a row; the integration page shows why.
    await db.execute(sql`update webhook_endpoints set failures = failures + 1, active = (failures + 1) < 50 where id = ${ep.id}`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
