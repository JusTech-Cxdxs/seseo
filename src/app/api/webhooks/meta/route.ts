import { verifyMeta } from "@/lib/channels/signature";
import { env } from "@/lib/env";
import { ingest } from "@/lib/ingest";

export const dynamic = "force-dynamic";

/** Meta checks the webhook once with a GET (hub.challenge), then POSTs WhatsApp, Instagram and Messenger events. */
export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  if (q.get("hub.mode") === "subscribe" && env.metaVerifyToken && q.get("hub.verify_token") === env.metaVerifyToken) {
    return new Response(q.get("hub.challenge") ?? "", { status: 200 });
  }
  return new Response("Forbidden", { status: 403 });
}

export async function POST(req: Request) {
  const raw = await req.text();
  if (raw.length > 1_000_000) return new Response("Too large", { status: 413 });
  const ok = verifyMeta(raw, req.headers.get("x-hub-signature-256"), env.metaAppSecret);
  if (!ok) return new Response("Bad signature", { status: 401 });
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return new Response("Bad JSON", { status: 400 });
  }
  await ingest("meta", body, true);
  return new Response("EVENT_RECEIVED", { status: 200 });
}
