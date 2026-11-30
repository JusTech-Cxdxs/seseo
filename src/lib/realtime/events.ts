/**
 * What the live channel carries. Payloads are small on purpose (NOTIFY allows 8000 bytes): ids, statuses
 * and a short label for a toast. The browser re-reads the page to get the rest, through the same
 * permission checks as any page load, so nothing private travels on the channel itself.
 */
export const REALTIME_CHANNEL = "seseo_rt";

export type RealtimeType =
  | "message.created"
  | "message.updated"
  | "conversation.created"
  | "conversation.updated"
  | "conversation.handoff"
  | "approval.waiting"
  | "payment.paid"
  | "payment.review"
  | "typing"
  | "resync";

export type RealtimeEvent = {
  /** The SSE event id (realtime_events.id). */
  id: number;
  /** The business this belongs to. Subscribers only ever receive their own business's events. */
  b: string;
  type: RealtimeType;
  /** conversationId, messageId and a few short fields. */
  data: Record<string, unknown>;
  at: string;
};

const MAX_FIELD = 120;

/** Keeps a payload far below NOTIFY's 8000-byte limit: short strings, primitives only. */
export function compact(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined || v === null) continue;
    if (typeof v === "string") out[k] = v.length > MAX_FIELD ? v.slice(0, MAX_FIELD - 1) + "…" : v;
    else if (typeof v === "number" || typeof v === "boolean") out[k] = v;
  }
  return out;
}

export function parseEvent(raw: string): RealtimeEvent | null {
  try {
    const e = JSON.parse(raw) as Partial<RealtimeEvent>;
    if (typeof e.id !== "number" || typeof e.b !== "string" || typeof e.type !== "string" || typeof e.data !== "object" || !e.data) return null;
    return { id: e.id, b: e.b, type: e.type as RealtimeType, data: e.data, at: String(e.at ?? new Date().toISOString()) };
  } catch {
    return null;
  }
}
