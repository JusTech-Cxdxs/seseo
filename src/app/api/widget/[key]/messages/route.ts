import { randomUUID } from "node:crypto";
import { and, asc, eq, gt, notInArray } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "@/db";
import { findChannel, handleInbound } from "@/lib/conversations";
import { clientKey, rateLimit } from "@/lib/guard";

export const dynamic = "force-dynamic";

/**
 * The website chat bubble (public/widget.js). The visitor id is a long random value the widget keeps in
 * the visitor's browser; it is the only key to that visitor's chat.
 */
const VISITOR = /^[A-Za-z0-9_-]{24,64}$/;

function cors(req: Request, channel: { config: unknown } | null) {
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

export async function OPTIONS(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const ch = await findChannel("webchat", (await params).key);
  return new Response(null, { status: 204, headers: cors(req, ch) });
}

export async function GET(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  const ch = await findChannel("webchat", key);
  const headers = cors(req, ch);
  if (!ch) return Response.json({ error: "Unknown chat" }, { status: 404, headers });
  const q = new URL(req.url).searchParams;
  const visitor = q.get("visitor") ?? "";
  if (!VISITOR.test(visitor)) return Response.json({ messages: [], config: publicConfig(ch) }, { headers });
  if (!(await rateLimit(`wget:${await clientKey()}`, 240, 60_000))) return Response.json({ error: "slow down" }, { status: 429, headers });
  const [ident] = await db
    .select({ contactId: schema.contactIdentities.contactId })
    .from(schema.contactIdentities)
    .where(and(eq(schema.contactIdentities.businessId, ch.businessId), eq(schema.contactIdentities.channelKind, "webchat"), eq(schema.contactIdentities.handle, visitor)));
  if (!ident) return Response.json({ messages: [], config: publicConfig(ch) }, { headers });
  const [conv] = await db.select().from(schema.conversations).where(and(eq(schema.conversations.channelId, ch.id), eq(schema.conversations.contactId, ident.contactId)));
  if (!conv) return Response.json({ messages: [], config: publicConfig(ch) }, { headers });
  const after = q.get("after");
  const rows = await db
    .select({ id: schema.messages.id, direction: schema.messages.direction, author: schema.messages.author, body: schema.messages.body, meta: schema.messages.meta, attachments: schema.messages.attachments, createdAt: schema.messages.createdAt })
    .from(schema.messages)
    // Unapproved drafts and discarded replies are for the team only.
    .where(and(eq(schema.messages.conversationId, conv.id), notInArray(schema.messages.status, ["draft", "discarded", "failed"]), after ? gt(schema.messages.createdAt, new Date(after)) : undefined))
    .orderBy(asc(schema.messages.createdAt))
    .limit(100);
  // Delivered as soon as the widget fetched them.
  await db.update(schema.messages).set({ status: "delivered" }).where(and(eq(schema.messages.conversationId, conv.id), eq(schema.messages.status, "sent")));
  return Response.json(
    {
      config: publicConfig(ch),
      typing: conv.mode === "ai" && conv.status !== "awaiting_approval" && rows.at(-1)?.direction === "in",
      messages: rows.map((r) => ({
        id: r.id,
        from: r.direction === "in" ? "you" : r.author === "human" ? "team" : "agent",
        text: r.body,
        buttons: (r.meta as { buttons?: unknown }).buttons ?? [],
        images: r.attachments.filter((a) => a.type === "image" && a.url).map((a) => a.url),
        at: r.createdAt,
      })),
    },
    { headers },
  );
}

const postBody = z.object({
  visitor: z.string().regex(VISITOR),
  text: z.string().max(4000).default(""),
  buttonId: z.string().max(200).optional(),
  name: z.string().max(120).optional(),
  email: z.string().email().max(200).optional(),
  phone: z.string().max(30).optional(),
  page: z.string().max(500).optional(),
});

export async function POST(req: Request, { params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  const ch = await findChannel("webchat", key);
  const headers = cors(req, ch);
  if (!ch) return Response.json({ error: "Unknown chat" }, { status: 404, headers });
  const parsed = postBody.safeParse(await req.json().catch(() => ({})));
  if (!parsed.success) return Response.json({ error: "Invalid message" }, { status: 422, headers });
  const b = parsed.data;
  if (!b.text.trim() && !b.buttonId) return Response.json({ error: "Empty message" }, { status: 422, headers });
  if (!(await rateLimit(`wpost:${await clientKey()}`, 30, 60_000)) || !(await rateLimit(`wpostv:${b.visitor}`, 20, 60_000))) {
    return Response.json({ error: "You're sending messages very fast. Please wait a moment." }, { status: 429, headers });
  }
  const r = await handleInbound({
    type: "message",
    channelKind: "webchat",
    channelExternalId: key,
    from: { handle: b.visitor, name: b.name, email: b.email, phone: b.phone },
    externalId: randomUUID(),
    text: b.text.trim(),
    buttonId: b.buttonId,
    attachments: [],
    at: new Date(),
  });
  return Response.json({ ok: true, conversation: !!r.conversationId }, { headers });
}

function publicConfig(ch: { name: string; config: unknown }) {
  const c = (ch.config ?? {}) as { color?: string; greeting?: string; title?: string };
  return { title: c.title ?? ch.name, color: c.color ?? "#1D4ED8", greeting: c.greeting ?? "Hi! How can we help?" };
}
