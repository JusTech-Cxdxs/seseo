import { and, eq } from "drizzle-orm";
import { db, schema } from "@/db";
import { currentWorkspace } from "@/lib/auth";
import { contextOf } from "@/lib/channels";
import { downloadWhatsAppMedia } from "@/lib/channels/meta";
import { can } from "@/lib/permissions";

export const dynamic = "force-dynamic";

const PLACEHOLDER = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200" viewBox="0 0 320 200"><rect width="320" height="200" rx="16" fill="#e7eefe"/><text x="160" y="105" font-family="sans-serif" font-size="14" text-anchor="middle" fill="#1d4ed8">Media (test mode)</text></svg>`;

/**
 * A customer's picture, voice note or document, for the team only. WhatsApp media needs the business's
 * token and expires, so it is fetched on demand; Instagram/Messenger files are already on Meta's CDN.
 */
export async function GET(req: Request, { params }: { params: Promise<{ messageId: string }> }) {
  const ws = await currentWorkspace();
  if (!ws?.business || !can(ws.role, "inbox.read")) return new Response("Not found", { status: 404 });
  const { messageId } = await params;
  const i = Math.max(0, Number(new URL(req.url).searchParams.get("i") ?? 0));
  const [m] = await db.select().from(schema.messages).where(and(eq(schema.messages.id, messageId), eq(schema.messages.businessId, ws.business.id)));
  const a = m?.attachments[i];
  if (!m || !a) return new Response("Not found", { status: 404 });
  if (a.url && /^https:\/\//.test(a.url)) return Response.redirect(a.url, 302);
  if (a.mediaId) {
    const [ch] = await db.select().from(schema.channels).where(eq(schema.channels.id, m.channelId));
    const file = ch ? await downloadWhatsAppMedia(contextOf(ch), a.mediaId).catch(() => null) : null;
    if (file) {
      return new Response(file.body, {
        headers: {
          "content-type": file.type,
          "cache-control": "private, max-age=3600",
          "x-content-type-options": "nosniff",
          // Never let a customer's file run as a page in our origin.
          "content-security-policy": "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox",
          ...(a.type === "document" ? { "content-disposition": `attachment; filename="${(a.name ?? "file").replace(/[^\w.-]/g, "_")}"` } : {}),
        },
      });
    }
  }
  return new Response(PLACEHOLDER, { headers: { "content-type": "image/svg+xml", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox" } });
}
