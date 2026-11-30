import { currentWorkspace } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { eventStream, lastEventIdOf } from "@/lib/realtime/sse";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * The dashboard's live channel (Server-Sent Events). Signed in with the session cookie, and scoped to the
 * business the person is working in, exactly as the pages are. Events carry ids and statuses only; the
 * page re-reads itself to show the change.
 */
export async function GET(req: Request) {
  const ws = await currentWorkspace();
  if (!ws) return Response.json({ error: "Please sign in." }, { status: 401, headers: { "cache-control": "no-store" } });
  if (!ws.business || !can(ws.role, "inbox.read")) return Response.json({ error: "Not allowed." }, { status: 403, headers: { "cache-control": "no-store" } });
  const businessId = ws.business.id;
  const money = can(ws.role, "payments.read");
  return eventStream({
    businessId,
    lastEventId: lastEventIdOf(req),
    signal: req.signal,
    transform: (e) => (e.type.startsWith("payment.") && !money ? null : { type: e.type, ...e.data }),
  });
}
