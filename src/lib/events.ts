import { and, eq } from "drizzle-orm";
import { db, schema } from "@/db";
import { enqueue } from "@/lib/queue";

/**
 * Business events other software can subscribe to (Integrations → Webhooks). EJO, a dealership website
 * or a shop gets told when Seseo books, sells or hands over.
 */
export const EVENT_TYPES = [
  "contact.created",
  "contact.updated",
  "conversation.handoff",
  "message.received",
  "order.created",
  "order.paid",
  "payment.pending_review",
  "booking.created",
  "booking.cancelled",
  "booking.updated",
  "post.published",
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export async function emit(businessId: string, type: EventType, data: Record<string, unknown>) {
  const endpoints = await db
    .select({ id: schema.webhookEndpoints.id, events: schema.webhookEndpoints.events })
    .from(schema.webhookEndpoints)
    .where(and(eq(schema.webhookEndpoints.businessId, businessId), eq(schema.webhookEndpoints.active, true)));
  const event = { id: crypto.randomUUID(), type, created: new Date().toISOString(), businessId, data };
  for (const ep of endpoints) {
    if (ep.events.length && !ep.events.includes(type) && !ep.events.includes("*")) continue;
    await enqueue("webhook.deliver", { endpointId: ep.id, event }, { businessId, maxAttempts: 8 });
  }
}
