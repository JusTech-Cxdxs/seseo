/** What every channel adapter turns platform webhooks into, and what it can send. */

export type ChannelKind = "whatsapp" | "instagram" | "messenger" | "tiktok" | "linkedin" | "email" | "webchat" | "telegram" | "sms";

export const CHANNEL_KINDS: ChannelKind[] = ["whatsapp", "instagram", "messenger", "tiktok", "linkedin", "email", "webchat", "telegram", "sms"];

export type Attachment = { type: string; url?: string; mime?: string; name?: string; mediaId?: string; caption?: string };

export type Referral = {
  /** ad | post | link | partner */
  sourceType?: string;
  sourceId?: string;
  sourceUrl?: string;
  headline?: string;
  /** Click-to-WhatsApp click id: sent back to Meta's Conversions API when the chat turns into a sale. */
  ctwaClid?: string;
  adId?: string;
};

export type InboundMessage = {
  type: "message";
  channelKind: ChannelKind;
  /** The account the message was sent TO (phone_number_id, page id, IG user id, inbox, widget key). */
  channelExternalId: string;
  from: { handle: string; name?: string; phone?: string; email?: string; username?: string };
  externalId: string;
  text: string;
  attachments: Attachment[];
  at: Date;
  referral?: Referral;
  /** Button the customer tapped, if any (id we set on the button). */
  buttonId?: string;
  subject?: string;
};

export type InboundComment = {
  type: "comment";
  channelKind: ChannelKind;
  channelExternalId: string;
  from: { handle: string; name?: string; username?: string };
  externalId: string; // comment id
  postId: string;
  parentId?: string;
  text: string;
  at: Date;
};

export type StatusUpdate = {
  type: "status";
  channelKind: ChannelKind;
  channelExternalId: string;
  externalId: string;
  status: "sent" | "delivered" | "read" | "failed";
  error?: string;
  /** WhatsApp per-message pricing, as Meta reports it on status updates. */
  pricing?: { billable: boolean; category: string; model?: string };
  /** The customer's number, for conversation-level cost reports. */
  recipient?: string;
};

export type InboundEvent = InboundMessage | InboundComment | StatusUpdate;

export type ChannelContext = {
  id: string;
  kind: ChannelKind;
  externalId: string;
  secrets: Record<string, string>;
  config: Record<string, unknown>;
};

export type OutboundMessage = {
  text: string;
  attachments?: Attachment[];
  /** Up to 3 quick-reply buttons (WhatsApp interactive, IG/Messenger quick replies). */
  buttons?: Array<{ id: string; title: string }>;
  /** An approved template: needed on WhatsApp outside the 24-hour window. */
  template?: { name: string; language: string; params: string[] };
  subject?: string;
};

export type SendResult = { externalId: string };

export type PublishInput = { caption: string; media: Array<{ url: string; type: "image" | "video" }> };
export type PublishResult = { externalId: string; url?: string; pending?: boolean; privacy?: string; username?: string };

export interface ChannelAdapter {
  kind: ChannelKind;
  label: string;
  /** Free-form replies are allowed only within this many hours of the customer's last message. */
  windowHours: number | null;
  capabilities: { dm: boolean; comments: boolean; publish: boolean; templates: boolean; buttons: boolean };
  send(ctx: ChannelContext, to: string, msg: OutboundMessage): Promise<SendResult>;
  replyToComment?(ctx: ChannelContext, commentId: string, text: string): Promise<SendResult>;
  privateReply?(ctx: ChannelContext, commentId: string, text: string): Promise<SendResult>;
  publish?(ctx: ChannelContext, post: PublishInput): Promise<PublishResult>;
}

export class ChannelError extends Error {
  constructor(
    message: string,
    /** false when retrying cannot help (bad token, recipient blocked, outside window). */
    public retryable: boolean,
    public code?: string,
  ) {
    super(message);
  }
}
