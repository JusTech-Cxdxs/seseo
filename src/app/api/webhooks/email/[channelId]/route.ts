import { and, eq } from "drizzle-orm";
import { db, schema } from "@/db";
import { safeEqual } from "@/lib/channels/signature";
import { ingest } from "@/lib/ingest";
import { contextOf } from "@/lib/channels";

export const dynamic = "force-dynamic";

/** Inbound email from Postmark, Mailgun, SendGrid or Resend. The URL carries the channel's secret token. */
export async function POST(req: Request, { params }: { params: Promise<{ channelId: string }> }) {
  const { channelId } = await params;
  const token = new URL(req.url).searchParams.get("token") ?? "";
  const [ch] = await db.select().from(schema.channels).where(and(eq(schema.channels.id, channelId), eq(schema.channels.kind, "email")));
  const want = ch ? (contextOf(ch).secrets.inboundToken ?? "") : "";
  if (!ch || !want || !safeEqual(token, want)) return new Response("Unauthorized", { status: 401 });
  const type = req.headers.get("content-type") ?? "";
  const body = type.includes("json") ? await req.json() : Object.fromEntries((await req.formData()).entries());
  // Route to this channel even if the provider rewrote the To address.
  await ingest("email", { ...(body as object), to: ch.externalId }, true);
  return new Response("ok");
}
