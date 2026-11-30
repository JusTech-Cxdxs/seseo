import { and, eq } from "drizzle-orm";
import { db, schema } from "@/db";
import type { RealtimeEvent } from "./events";

/** CORS for the website chat endpoints: the business can limit them to its own sites (allowedOrigins). */
export function widgetCors(req: Request, channel: { config: unknown } | null) {
  const origin = req.headers.get("origin") ?? "";
  const allowed = ((channel?.config as { allowedOrigins?: string[] })?.allowedOrigins ?? []).filter(Boolean);
  const ok = !allowed.length || allowed.includes(origin);
  return {
    "access-control-allow-origin": ok && origin ? origin : allowed[0] ?? "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    "access-control-max-age": "86400",
    vary: "origin",
  };
}

/** The visitor's own conversation on this website chat, if they have written yet. */
export async function visitorConversation(channel: { id: string; businessId: string }, visitor: string) {
  const [row] = await db
    .select({ id: schema.conversations.id })
    .from(schema.contactIdentities)
    .innerJoin(schema.conversations, and(eq(schema.conversations.contactId, schema.contactIdentities.contactId), eq(schema.conversations.channelId, channel.id)))
    .where(and(eq(schema.contactIdentities.businessId, channel.businessId), eq(schema.contactIdentities.channelKind, "webchat"), eq(schema.contactIdentities.handle, visitor)))
    .limit(1);
  return row?.id ?? null;
}

/**
 * Website chat, live: tells one visitor's widget the moment there is something new in THEIR chat (a reply,
 * the agent typing). It never carries message text or ids; the widget fetches its own messages with the
 * same filters as before (no drafts, nothing from other chats). The widget keeps polling if this fails.
 */
export function visitorFilter(getConversation: () => Promise<string | null>) {
  let conv: string | null = null;
  let lastLookup = 0;
  return async (e: RealtimeEvent) => {
    const c = typeof e.data.c === "string" ? e.data.c : null;
    if (e.type === "resync") return { type: "update" };
    if (!c) return null;
    if (!conv && Date.now() - lastLookup > 1000) {
      lastLookup = Date.now();
      conv = await getConversation();
    }
    if (!conv || c !== conv) return null;
    if (e.type === "typing") return { type: "typing", on: e.data.on === true };
    // Drafts are for the team; the widget's own "delivered" ticks would only make it fetch again.
    if (e.data.draft === true || e.data.widget === true) return null;
    if (e.type === "message.created" || e.type === "message.updated" || e.type === "conversation.updated") return { type: "update" };
    return null;
  };
}
