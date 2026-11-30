import { findChannel } from "@/lib/conversations";
import { clientKey, rateLimit } from "@/lib/guard";
import { eventStream } from "@/lib/realtime/sse";
import { visitorConversation, visitorFilter, widgetCors } from "@/lib/realtime/widget";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const VISITOR = /^[A-Za-z0-9_-]{24,64}$/;

/**
 * Website chat, live: one visitor's widget hears the moment there is something new in THEIR chat. See
 * lib/realtime/widget.ts for what it may be told.
 */
export async function OPTIONS(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const ch = await findChannel("webchat", (await params).key);
  return new Response(null, { status: 204, headers: widgetCors(req, ch) });
}

export async function GET(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  const ch = await findChannel("webchat", key);
  const headers = widgetCors(req, ch);
  if (!ch || ch.status === "paused") return Response.json({ error: "Unknown chat" }, { status: 404, headers });
  const visitor = new URL(req.url).searchParams.get("visitor") ?? "";
  if (!VISITOR.test(visitor)) return Response.json({ error: "Invalid visitor" }, { status: 422, headers });
  if (!(await rateLimit(`wsse:${await clientKey()}`, 30, 60_000))) return Response.json({ error: "slow down" }, { status: 429, headers });
  return eventStream({
    businessId: ch.businessId,
    signal: req.signal,
    replay: false,
    maxMs: 5 * 60_000,
    headers,
    transform: visitorFilter(() => visitorConversation(ch, visitor)),
  });
}
