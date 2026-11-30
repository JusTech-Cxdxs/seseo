import { challengeResponse, linkedinApp, verifyLinkedIn } from "@/lib/channels/linkedin";
import { queueLeadNotifications } from "@/lib/channels/linkedin-sync";

export const dynamic = "force-dynamic";

/** LinkedIn validates the webhook with a GET (challengeCode), answered with its HMAC under the client secret. */
export async function GET(req: Request) {
  const code = new URL(req.url).searchParams.get("challengeCode");
  const secret = linkedinApp().clientSecret;
  if (!code || !secret || code.length > 200) return new Response("Forbidden", { status: 403 });
  return Response.json({ challengeCode: code, challengeResponse: challengeResponse(code, secret) });
}

/** Lead notifications (Lead Sync webhooks): signed with X-LI-Signature; each lead is fetched by a job. */
export async function POST(req: Request) {
  const raw = await req.text();
  if (raw.length > 1_000_000) return new Response("Too large", { status: 413 });
  if (!verifyLinkedIn(raw, req.headers.get("x-li-signature"), linkedinApp().clientSecret)) return new Response("Bad signature", { status: 401 });
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return new Response("Bad JSON", { status: 400 });
  }
  const queued = await queueLeadNotifications(body);
  return Response.json({ ok: true, queued });
}
