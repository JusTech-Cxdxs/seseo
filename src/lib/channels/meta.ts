import { env } from "@/lib/env";
import { platformFetch } from "./http";
import type {
  ChannelAdapter,
  ChannelContext,
  InboundEvent,
  OutboundMessage,
  Referral,
} from "./types";
import { ChannelError } from "./types";

/**
 * WhatsApp Cloud API, Instagram (Instagram API with Instagram Login) and Facebook Messenger.
 * All three come from one Meta app and one webhook: /api/webhooks/meta.
 */

const graph = (path: string) => `https://graph.facebook.com/${env.graphVersion}/${path.replace(/^\//, "")}`;
const igGraph = (path: string) => `https://graph.instagram.com/${env.graphVersion}/${path.replace(/^\//, "")}`;
const auth = (ctx: ChannelContext) => {
  const t = ctx.secrets.accessToken;
  if (!t && env.deliveryMode === "live") throw new ChannelError("This channel has no access token. Reconnect it under Channels.", false, "no_token");
  return { authorization: `Bearer ${t ?? ""}` };
};

// ------------------------------------------------------------------ parsing webhooks

type Obj = Record<string, unknown>;
const o = (v: unknown): Obj => (v && typeof v === "object" ? (v as Obj) : {});
const a = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const s = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");

function waReferral(r: Obj): Referral | undefined {
  if (!r || !Object.keys(r).length) return undefined;
  return {
    sourceType: s(r.source_type) || "ad",
    sourceId: s(r.source_id),
    sourceUrl: s(r.source_url),
    headline: s(r.headline),
    ctwaClid: s(r.ctwa_clid) || undefined,
    adId: s(r.source_type) === "ad" ? s(r.source_id) : undefined,
  };
}

/** WhatsApp: object = whatsapp_business_account. */
export function parseWhatsApp(body: unknown): InboundEvent[] {
  const out: InboundEvent[] = [];
  for (const entry of a(o(body).entry)) {
    for (const change of a(o(entry).changes)) {
      const value = o(o(change).value);
      const phoneId = s(o(value.metadata).phone_number_id);
      const names = new Map(a(value.contacts).map((c) => [s(o(c).wa_id), s(o(o(c).profile).name)]));
      for (const m of a(value.messages).map(o)) {
        const type = s(m.type);
        let text = "";
        const attachments = [];
        let buttonId: string | undefined;
        if (type === "text") text = s(o(m.text).body);
        else if (type === "interactive") {
          const i = o(m.interactive);
          const r = o(i.button_reply ?? i.list_reply);
          text = s(r.title);
          buttonId = s(r.id) || undefined;
        } else if (type === "button") {
          text = s(o(m.button).text);
          buttonId = s(o(m.button).payload) || undefined;
        } else if (["image", "audio", "video", "document", "sticker"].includes(type)) {
          const media = o(m[type]);
          attachments.push({ type, mediaId: s(media.id), mime: s(media.mime_type), name: s(media.filename) || undefined, caption: s(media.caption) || undefined });
          text = s(media.caption);
        } else if (type === "location") {
          const l = o(m.location);
          attachments.push({ type: "location", name: s(l.name) || `${s(l.latitude)},${s(l.longitude)}` });
          text = [s(l.name), s(l.address)].filter(Boolean).join(", ") || "[location]";
        } else if (type === "reaction") continue;
        else text = `[${type || "unsupported"} message]`;
        const from = s(m.from);
        out.push({
          type: "message",
          channelKind: "whatsapp",
          channelExternalId: phoneId,
          from: { handle: from, name: names.get(from) || undefined, phone: from ? `+${from}` : undefined },
          externalId: s(m.id),
          text,
          attachments,
          at: new Date(Number(s(m.timestamp)) * 1000 || Date.now()),
          referral: waReferral(o(m.referral)),
          buttonId,
        });
      }
      for (const st of a(value.statuses).map(o)) {
        const status = s(st.status) as "sent" | "delivered" | "read" | "failed";
        if (!["sent", "delivered", "read", "failed"].includes(status)) continue;
        out.push({
          type: "status",
          channelKind: "whatsapp",
          channelExternalId: phoneId,
          externalId: s(st.id),
          status,
          error: a(st.errors).map((e) => s(o(e).title) || s(o(e).message)).join("; ") || undefined,
          pricing: Object.keys(o(st.pricing)).length
            ? { billable: o(st.pricing).billable !== false, category: s(o(st.pricing).category) || "service", model: s(o(st.pricing).pricing_model) || undefined }
            : undefined,
          recipient: s(st.recipient_id) || undefined,
        });
      }
    }
  }
  return out;
}

/** Instagram (object = instagram) and Messenger (object = page) share the "messaging" shape. */
export function parseMessaging(body: unknown): InboundEvent[] {
  const root = o(body);
  const kind = s(root.object) === "instagram" ? "instagram" : "messenger";
  const out: InboundEvent[] = [];
  for (const entry of a(root.entry).map(o)) {
    const accountId = s(entry.id);
    for (const ev of a(entry.messaging).map(o)) {
      const msg = o(ev.message);
      if (!Object.keys(msg).length || msg.is_echo || msg.is_deleted) continue; // our own sends echo back
      const ref = o(ev.referral ?? msg.referral ?? o(ev.postback).referral);
      out.push({
        type: "message",
        channelKind: kind,
        channelExternalId: accountId,
        from: { handle: s(o(ev.sender).id) },
        externalId: s(msg.mid),
        text: s(msg.text) || s(o(msg.quick_reply).payload && msg.text),
        attachments: a(msg.attachments).map((x) => ({ type: s(o(x).type), url: s(o(o(x).payload).url) || undefined })),
        at: new Date(Number(ev.timestamp) || Date.now()),
        buttonId: s(o(msg.quick_reply).payload) || undefined,
        referral: Object.keys(ref).length ? { sourceType: s(ref.source).toLowerCase() || "ad", adId: s(ref.ad_id) || undefined, sourceId: s(ref.ad_id || ref.ref) } : undefined,
      });
    }
    for (const ch of a(entry.changes).map(o)) {
      const field = s(ch.field);
      const v = o(ch.value);
      if (kind === "instagram" && field === "comments") {
        out.push({
          type: "comment",
          channelKind: "instagram",
          channelExternalId: accountId,
          from: { handle: s(o(v.from).id), username: s(o(v.from).username) || undefined },
          externalId: s(v.id),
          postId: s(o(v.media).id),
          parentId: s(v.parent_id) || undefined,
          text: s(v.text),
          at: new Date(),
        });
      }
      if (kind === "messenger" && field === "feed" && s(v.item) === "comment" && s(v.verb) === "add") {
        if (s(o(v.from).id) === accountId) continue; // the Page's own comment
        out.push({
          type: "comment",
          channelKind: "messenger",
          channelExternalId: accountId,
          from: { handle: s(o(v.from).id), name: s(o(v.from).name) || undefined },
          externalId: s(v.comment_id),
          postId: s(v.post_id),
          parentId: s(v.parent_id) || undefined,
          text: s(v.message),
          at: new Date((Number(v.created_time) || Date.now() / 1000) * 1000),
        });
      }
    }
  }
  return out;
}

export function parseMeta(body: unknown): InboundEvent[] {
  const obj = s(o(body).object);
  if (obj === "whatsapp_business_account") return parseWhatsApp(body);
  if (obj === "instagram" || obj === "page") return parseMessaging(body);
  return [];
}

// ------------------------------------------------------------------ sending

function waPayload(to: string, msg: OutboundMessage) {
  const base = { messaging_product: "whatsapp", recipient_type: "individual", to };
  if (msg.template) {
    return {
      ...base,
      type: "template",
      template: {
        name: msg.template.name,
        language: { code: msg.template.language },
        components: msg.template.params.length ? [{ type: "body", parameters: msg.template.params.map((text) => ({ type: "text", text })) }] : [],
      },
    };
  }
  const img = msg.attachments?.find((x) => x.type === "image" && x.url);
  if (img) return { ...base, type: "image", image: { link: img.url, caption: msg.text.slice(0, 1024) } };
  if (msg.buttons?.length) {
    return {
      ...base,
      type: "interactive",
      interactive: {
        type: "button",
        body: { text: msg.text.slice(0, 1024) },
        action: { buttons: msg.buttons.slice(0, 3).map((b) => ({ type: "reply", reply: { id: b.id.slice(0, 256), title: b.title.slice(0, 20) } })) },
      },
    };
  }
  return { ...base, type: "text", text: { body: msg.text.slice(0, 4096), preview_url: /https?:\/\//.test(msg.text) } };
}

export const whatsapp: ChannelAdapter = {
  kind: "whatsapp",
  label: "WhatsApp",
  windowHours: 24,
  capabilities: { dm: true, comments: false, publish: false, templates: true, buttons: true },
  async send(ctx, to, msg) {
    const r = await platformFetch<{ messages?: Array<{ id: string }> }>(graph(`${ctx.externalId}/messages`), { body: waPayload(to, msg), headers: auth(ctx) });
    return { externalId: r.messages?.[0]?.id ?? "" };
  },
};

function messagingAdapter(kind: "instagram" | "messenger"): ChannelAdapter {
  const url = (ctx: ChannelContext, p: string) => (kind === "instagram" && ctx.config.login !== "facebook" ? igGraph(p) : graph(p));
  return {
    kind,
    label: kind === "instagram" ? "Instagram" : "Facebook Messenger",
    windowHours: 24,
    capabilities: { dm: true, comments: true, publish: true, templates: false, buttons: true },
    async send(ctx, to, msg) {
      const message: Obj = { text: msg.text.slice(0, 1000) };
      const img = msg.attachments?.find((x) => x.type === "image" && x.url);
      if (img) message.attachment = { type: "image", payload: { url: img.url } };
      if (msg.buttons?.length) message.quick_replies = msg.buttons.slice(0, 13).map((b) => ({ content_type: "text", title: b.title.slice(0, 20), payload: b.id }));
      const r = await platformFetch<{ message_id?: string }>(url(ctx, `${ctx.externalId}/messages`), {
        body: { recipient: { id: to }, messaging_type: "RESPONSE", message },
        headers: auth(ctx),
      });
      return { externalId: r.message_id ?? "" };
    },
    async replyToComment(ctx, commentId, text) {
      const path = kind === "instagram" ? `${commentId}/replies` : `${commentId}/comments`;
      const r = await platformFetch<{ id?: string }>(url(ctx, path), { body: { message: text.slice(0, 2000) }, headers: auth(ctx) });
      return { externalId: r.id ?? "" };
    },
    /** One private message per comment, within 7 days of it. */
    async privateReply(ctx, commentId, text) {
      const r = await platformFetch<{ message_id?: string }>(url(ctx, `${ctx.externalId}/messages`), {
        body: { recipient: { comment_id: commentId }, message: { text: text.slice(0, 1000) } },
        headers: auth(ctx),
      });
      return { externalId: r.message_id ?? "" };
    },
    async publish(ctx, post) {
      if (kind === "messenger") {
        const first = post.media[0];
        const path = first?.type === "image" ? `${ctx.externalId}/photos` : first?.type === "video" ? `${ctx.externalId}/videos` : `${ctx.externalId}/feed`;
        const body = first?.type === "image" ? { url: first.url, caption: post.caption } : first?.type === "video" ? { file_url: first.url, description: post.caption } : { message: post.caption };
        const r = await platformFetch<{ id?: string; post_id?: string }>(graph(path), { body, headers: auth(ctx) });
        const id = r.post_id ?? r.id ?? "";
        return { externalId: id, url: id ? `https://www.facebook.com/${id}` : undefined };
      }
      // Instagram: create a container (a carousel for several items), wait until Meta has processed any
      // video, then publish it. Needs at least one picture or video; up to 10 items.
      const items = post.media.slice(0, 10);
      if (!items.length) throw new ChannelError("Instagram posts need a picture or a video.", false, "no_media");
      const caption = post.caption.slice(0, 2200);
      let creationId: string;
      if (items.length === 1) {
        const first = items[0];
        const c = await platformFetch<{ id: string }>(url(ctx, `${ctx.externalId}/media`), {
          body: first.type === "video" ? { media_type: "REELS", video_url: first.url, caption } : { image_url: first.url, caption },
          headers: auth(ctx),
        });
        creationId = c.id;
      } else {
        const children: string[] = [];
        for (const m of items) {
          const c = await platformFetch<{ id: string }>(url(ctx, `${ctx.externalId}/media`), {
            body: m.type === "video" ? { media_type: "VIDEO", video_url: m.url, is_carousel_item: true } : { image_url: m.url, is_carousel_item: true },
            headers: auth(ctx),
          });
          children.push(c.id);
        }
        for (const id of children) await waitForContainer(ctx, id);
        const parent = await platformFetch<{ id: string }>(url(ctx, `${ctx.externalId}/media`), { body: { media_type: "CAROUSEL", children: children.join(","), caption }, headers: auth(ctx) });
        creationId = parent.id;
      }
      await waitForContainer(ctx, creationId);
      const r = await platformFetch<{ id: string }>(url(ctx, `${ctx.externalId}/media_publish`), { body: { creation_id: creationId }, headers: auth(ctx) });
      const link = await platformFetch<{ permalink?: string }>(`${url(ctx, r.id)}?fields=permalink`, { method: "GET", headers: auth(ctx) }).catch(() => ({ permalink: undefined }));
      return { externalId: r.id, url: link.permalink };
    },
  };
}

export const instagram = messagingAdapter("instagram");
export const messenger = messagingAdapter("messenger");

/** Downloads a WhatsApp media file (voice note, picture) when the agent or a person needs it. */
export async function whatsappMediaUrl(ctx: ChannelContext, mediaId: string) {
  const r = await platformFetch<{ url?: string }>(graph(mediaId), { method: "GET", headers: auth(ctx) });
  return r.url ?? null;
}

/**
 * Name and username of an Instagram or Messenger sender: their webhooks carry only an id, so without this
 * every Instagram customer would show as "Visitor". Needs the user to have messaged the account.
 */
export async function fetchProfile(ctx: ChannelContext, userId: string): Promise<{ name?: string; username?: string }> {
  const fields = ctx.kind === "instagram" ? "name,username" : "first_name,last_name,name";
  const base = ctx.kind === "instagram" && ctx.config.login !== "facebook" ? igGraph(userId) : graph(userId);
  const r = await platformFetch<{ name?: string; username?: string; first_name?: string; last_name?: string }>(`${base}?fields=${fields}`, { method: "GET", headers: auth(ctx) });
  const name = r.name || [r.first_name, r.last_name].filter(Boolean).join(" ") || undefined;
  return { name, username: r.username };
}

/** Tells WhatsApp the customer's message was read (blue ticks) when a person opens the chat. */
export async function markWhatsAppRead(ctx: ChannelContext, messageId: string) {
  await platformFetch(graph(`${ctx.externalId}/messages`), { body: { messaging_product: "whatsapp", status: "read", message_id: messageId }, headers: auth(ctx) });
}

/** Downloads media by its WhatsApp id: the lookup returns a short-lived URL that also needs the token. */
export async function downloadWhatsAppMedia(ctx: ChannelContext, mediaId: string): Promise<{ body: ArrayBuffer; type: string } | null> {
  const r = await platformFetch<{ url?: string; mime_type?: string }>(graph(mediaId), { method: "GET", headers: auth(ctx) });
  if (!r.url || r.url.startsWith("dry_")) return null;
  const res = await fetch(r.url, { headers: auth(ctx) });
  if (!res.ok) return null;
  return { body: await res.arrayBuffer(), type: r.mime_type ?? res.headers.get("content-type") ?? "application/octet-stream" };
}

/** Instagram processes uploaded videos before they can be published: poll the container's status. */
export async function waitForContainer(ctx: ChannelContext, id: string, opts: { tries?: number; delayMs?: number } = {}) {
  const tries = opts.tries ?? 30;
  const delay = opts.delayMs ?? 3000;
  const base = ctx.config.login !== "facebook" ? igGraph(id) : graph(id);
  for (let i = 0; i < tries; i++) {
    const r = await platformFetch<{ status_code?: string; status?: string }>(`${base}?fields=status_code,status`, { method: "GET", headers: auth(ctx) });
    const code = r.status_code;
    if (!code || code === "FINISHED" || code === "PUBLISHED") return;
    if (code === "ERROR" || code === "EXPIRED") throw new ChannelError(`Instagram could not process the media (${r.status ?? code}). Check the file's format and size.`, false, "media_error");
    await new Promise((res) => setTimeout(res, delay));
  }
  // Still processing: let the queue try again later rather than holding a worker.
  throw new ChannelError("Instagram is still processing the video; will try again shortly.", true, "processing");
}
