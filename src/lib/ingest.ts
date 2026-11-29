import { db, schema } from "@/db";
import { enqueue } from "@/lib/queue";

/**
 * Webhooks are answered in milliseconds: the raw body is stored and a job queued. Platforms retry when
 * a webhook is slow, so the real work (finding the customer, the agent's reply) happens in the worker.
 */
export async function ingest(source: string, body: unknown, signatureOk: boolean, extra: Record<string, unknown> = {}) {
  const [row] = await db.insert(schema.webhookEvents).values({ source, signatureOk, body: body as object }).returning({ id: schema.webhookEvents.id });
  if (signatureOk) await enqueue("inbound.process", { webhookEventId: row.id, ...extra }, { maxAttempts: 8 });
  return row.id;
}
