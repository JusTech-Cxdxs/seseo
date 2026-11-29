import nodemailer from "nodemailer";
import { env } from "@/lib/env";
import { platformFetch } from "./http";
import type { ChannelAdapter, InboundEvent } from "./types";
import { ChannelError } from "./types";

type Obj = Record<string, unknown>;
const o = (v: unknown): Obj => (v && typeof v === "object" ? (v as Obj) : {});
const s = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");

// ------------------------------------------------------------------ TikTok

/**
 * TikTok. Publishing uses the Content Posting API (pull from URL). Until the TikTok app passes TikTok's
 * audit, posts can only be private (SELF_ONLY), so channels default to "remind" mode: Seseo sends the owner
 * the caption and the video to post by hand at the scheduled time. Direct messages come through TikTok's
 * Business Messaging API where TikTok has enabled it for the account (partner access, not every country).
 */
export const tiktok: ChannelAdapter = {
  kind: "tiktok",
  label: "TikTok",
  windowHours: 48,
  capabilities: { dm: true, comments: true, publish: true, templates: false, buttons: false },
  async send(ctx, to, msg) {
    const r = await platformFetch<{ data?: { message_id?: string } }>("https://business-api.tiktok.com/open_api/v1.3/business/message/send/", {
      body: { business_id: ctx.externalId, recipient_type: "CONVERSATION", recipient: to, message_type: "TEXT", text: { body: msg.text.slice(0, 1000) } },
      headers: { "Access-Token": ctx.secrets.accessToken ?? "" },
    });
    return { externalId: r.data?.message_id ?? "" };
  },
  async replyToComment(ctx, commentId, text) {
    const r = await platformFetch<{ data?: { comment_id?: string } }>("https://business-api.tiktok.com/open_api/v1.3/business/comment/reply/create/", {
      body: { business_id: ctx.externalId, comment_id: commentId, video_id: "", text: text.slice(0, 150) },
      headers: { "Access-Token": ctx.secrets.accessToken ?? "" },
    });
    return { externalId: r.data?.comment_id ?? "" };
  },
  async publish(ctx, post) {
    const video = post.media.find((m) => m.type === "video");
    if (!video) throw new ChannelError("TikTok posts need a video.", false, "no_media");
    const audited = ctx.config.audited === true;
    const r = await platformFetch<{ data?: { publish_id?: string } }>("https://open.tiktokapis.com/v2/post/publish/video/init/", {
      body: {
        post_info: { title: post.caption.slice(0, 2200), privacy_level: audited ? "PUBLIC_TO_EVERYONE" : "SELF_ONLY" },
        source_info: { source: "PULL_FROM_URL", video_url: video.url },
      },
      headers: { authorization: `Bearer ${ctx.secrets.accessToken ?? ""}` },
    });
    return { externalId: r.data?.publish_id ?? "" };
  },
};

export function parseTikTok(body: unknown): InboundEvent[] {
  const b = o(body);
  const event = s(b.event);
  const content = o(typeof b.content === "string" ? safeJson(b.content) : b.content);
  const account = s(b.user_openid || b.business_id || content.business_id);
  if (event.includes("message")) {
    return [
      {
        type: "message",
        channelKind: "tiktok",
        channelExternalId: account,
        from: { handle: s(content.conversation_id || content.sender_id), name: s(content.sender_name) || undefined },
        externalId: s(content.message_id),
        text: s(o(content.text).body || content.text),
        attachments: [],
        at: new Date((Number(b.create_time) || Date.now() / 1000) * 1000),
      },
    ];
  }
  if (event.includes("comment")) {
    return [
      {
        type: "comment",
        channelKind: "tiktok",
        channelExternalId: account,
        from: { handle: s(content.user_id || content.from_user_id), username: s(content.username) || undefined },
        externalId: s(content.comment_id),
        postId: s(content.video_id),
        text: s(content.text),
        at: new Date(),
      },
    ];
  }
  return [];
}

function safeJson(v: string) {
  try {
    return JSON.parse(v);
  } catch {
    return {};
  }
}

// ------------------------------------------------------------------ LinkedIn

/**
 * LinkedIn: company Page posts through the Posts API (Community Management API access). LinkedIn does not
 * open member messaging to third parties, so LinkedIn leads come in through the website chat, email or the
 * lead-form webhook (/api/v1/events) rather than DMs.
 */
export const linkedin: ChannelAdapter = {
  kind: "linkedin",
  label: "LinkedIn",
  windowHours: null,
  capabilities: { dm: false, comments: true, publish: true, templates: false, buttons: false },
  async send() {
    throw new ChannelError("LinkedIn does not allow third-party apps to send direct messages. Reply on LinkedIn, or move the chat to WhatsApp or email.", false, "unsupported");
  },
  async replyToComment(ctx, commentId, text) {
    const r = await platformFetch<{ id?: string }>(`https://api.linkedin.com/rest/socialActions/${encodeURIComponent(String(ctx.config.lastPostUrn ?? ""))}/comments`, {
      body: { actor: `urn:li:organization:${ctx.externalId}`, message: { text }, parentComment: commentId },
      headers: { authorization: `Bearer ${ctx.secrets.accessToken ?? ""}`, "LinkedIn-Version": String(ctx.config.apiVersion ?? "202511"), "X-Restli-Protocol-Version": "2.0.0" },
    });
    return { externalId: r.id ?? "" };
  },
  async publish(ctx, post) {
    const r = await platformFetch<{ id?: string }>("https://api.linkedin.com/rest/posts", {
      body: {
        author: `urn:li:organization:${ctx.externalId}`,
        commentary: post.caption.slice(0, 3000),
        visibility: "PUBLIC",
        distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
        lifecycleState: "PUBLISHED",
        isReshareDisabledByAuthor: false,
      },
      headers: { authorization: `Bearer ${ctx.secrets.accessToken ?? ""}`, "LinkedIn-Version": String(ctx.config.apiVersion ?? "202511"), "X-Restli-Protocol-Version": "2.0.0" },
    });
    return { externalId: r.id ?? "" };
  },
};

// ------------------------------------------------------------------ Email

/** Email in through any provider's inbound webhook (Postmark, Mailgun, SendGrid, Resend), out over SMTP. */
export const email: ChannelAdapter = {
  kind: "email",
  label: "Email",
  windowHours: null,
  capabilities: { dm: true, comments: false, publish: false, templates: false, buttons: false },
  async send(ctx, to, msg) {
    if (env.deliveryMode === "dry-run") return platformFetch<{ id: string }>("smtp://dry-run", { body: { to, subject: msg.subject, text: msg.text } }).then((r) => ({ externalId: r.id }));
    const transport = nodemailer.createTransport({
      host: String(ctx.config.smtpHost ?? process.env.SMTP_HOST ?? ""),
      port: Number(ctx.config.smtpPort ?? process.env.SMTP_PORT ?? 587),
      secure: Number(ctx.config.smtpPort ?? process.env.SMTP_PORT ?? 587) === 465,
      auth: { user: String(ctx.config.smtpUser ?? process.env.SMTP_USER ?? ""), pass: ctx.secrets.smtpPassword ?? process.env.SMTP_PASSWORD ?? "" },
    });
    try {
      const info = await transport.sendMail({ from: ctx.externalId, to, subject: msg.subject ?? "Re: your message", text: msg.text });
      return { externalId: info.messageId };
    } catch (e) {
      throw new ChannelError(e instanceof Error ? e.message : String(e), true, "smtp");
    }
  },
};

export function parseEmail(body: unknown): InboundEvent[] {
  const b = o(body);
  const fromRaw = s(b.From || b.from || o(b.sender).email);
  const m = fromRaw.match(/^(.*?)<([^>]+)>$/);
  const address = (m ? m[2] : fromRaw).trim().toLowerCase();
  const name = m ? m[1].replace(/"/g, "").trim() : undefined;
  const to = s(b.To || b.to || b.recipient).replace(/^.*<([^>]+)>.*$/, "$1").trim().toLowerCase();
  if (!address || !to) return [];
  const text = s(b.StrippedTextReply || b.TextBody || b["stripped-text"] || b.text || b["body-plain"]).trim();
  return [
    {
      type: "message",
      channelKind: "email",
      channelExternalId: to,
      from: { handle: address, email: address, name },
      externalId: s(b.MessageID || b["Message-Id"] || b.messageId) || `${address}:${Date.now()}`,
      text: text.slice(0, 20_000),
      subject: s(b.Subject || b.subject) || undefined,
      attachments: [],
      at: new Date(),
    },
  ];
}

// ------------------------------------------------------------------ Website chat

/** The chat bubble on a business's own website (public/widget.js). Replies are picked up by the widget. */
export const webchat: ChannelAdapter = {
  kind: "webchat",
  label: "Website chat",
  windowHours: null,
  capabilities: { dm: true, comments: false, publish: false, templates: false, buttons: true },
  async send() {
    // Nothing to call: the message row is the delivery; the widget polls for it.
    return { externalId: "" };
  },
};

// ------------------------------------------------------------------ Telegram

export const telegram: ChannelAdapter = {
  kind: "telegram",
  label: "Telegram",
  windowHours: null,
  capabilities: { dm: true, comments: false, publish: false, templates: false, buttons: true },
  async send(ctx, to, msg) {
    const body: Obj = { chat_id: to, text: msg.text.slice(0, 4096) };
    if (msg.buttons?.length) body.reply_markup = { inline_keyboard: [msg.buttons.map((b) => ({ text: b.title, callback_data: b.id.slice(0, 64) }))] };
    const r = await platformFetch<{ result?: { message_id?: number } }>(`https://api.telegram.org/bot${ctx.secrets.botToken ?? ""}/sendMessage`, { body });
    return { externalId: s(r.result?.message_id) };
  },
};

export function parseTelegram(body: unknown, botId: string): InboundEvent[] {
  const b = o(body);
  const m = o(b.message);
  const cb = o(b.callback_query);
  const msg = Object.keys(m).length ? m : o(cb.message);
  const from = o(Object.keys(m).length ? m.from : cb.from);
  if (!Object.keys(msg).length) return [];
  return [
    {
      type: "message",
      channelKind: "telegram",
      channelExternalId: botId,
      from: { handle: s(o(msg.chat).id), name: [s(from.first_name), s(from.last_name)].filter(Boolean).join(" ") || undefined, username: s(from.username) || undefined },
      externalId: Object.keys(cb).length ? `cb_${s(cb.id)}` : s(msg.message_id),
      text: Object.keys(cb).length ? s(cb.data) : s(msg.text || msg.caption),
      buttonId: Object.keys(cb).length ? s(cb.data) : undefined,
      attachments: [],
      at: new Date((Number(msg.date) || Date.now() / 1000) * 1000),
    },
  ];
}

// ------------------------------------------------------------------ SMS (Termii, used widely in Nigeria)

export const sms: ChannelAdapter = {
  kind: "sms",
  label: "SMS",
  windowHours: null,
  capabilities: { dm: true, comments: false, publish: false, templates: false, buttons: false },
  async send(ctx, to, msg) {
    const r = await platformFetch<{ message_id?: string }>("https://v3.api.termii.com/api/sms/send", {
      body: { api_key: ctx.secrets.apiKey ?? "", to: to.replace(/^\+/, ""), from: ctx.externalId, sms: msg.text.slice(0, 612), type: "plain", channel: "generic" },
    });
    return { externalId: s(r.message_id) };
  },
};
