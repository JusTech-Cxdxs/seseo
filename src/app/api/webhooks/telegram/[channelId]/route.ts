import { and, eq } from "drizzle-orm";
import { db, schema } from "@/db";
import { contextOf } from "@/lib/channels";
import { safeEqual } from "@/lib/channels/signature";
import { ingest } from "@/lib/ingest";

export const dynamic = "force-dynamic";

/** Telegram sends the secret we set with setWebhook in X-Telegram-Bot-Api-Secret-Token. */
export async function POST(req: Request, { params }: { params: Promise<{ channelId: string }> }) {
  const { channelId } = await params;
  const [ch] = await db.select().from(schema.channels).where(and(eq(schema.channels.id, channelId), eq(schema.channels.kind, "telegram")));
  const want = ch ? (contextOf(ch).secrets.webhookSecret ?? "") : "";
  if (!ch || !want || !safeEqual(req.headers.get("x-telegram-bot-api-secret-token") ?? "", want)) return new Response("Unauthorized", { status: 401 });
  await ingest("telegram", await req.json(), true, { channelExternalId: ch.externalId });
  return new Response("ok");
}
