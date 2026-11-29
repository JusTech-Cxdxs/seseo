import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { adapter, contextOf, inWindow, type InboundComment, type InboundEvent, type InboundMessage, type OutboundMessage } from "@/lib/channels";
import { ChannelError } from "@/lib/channels/types";
import { emit } from "@/lib/events";
import { recordPricing } from "@/lib/whatsapp-costs";
import { normalizePhone } from "@/lib/phone";
import { enqueue } from "@/lib/queue";
import { extractFacts } from "@/lib/agent/memory";
import { detectLanguage } from "@/lib/agent/language";

/**
 * The path every customer message takes:
 *   platform webhook → handleInbound() (store once, find or create the customer) → agent.reply job
 *   agent or person → sendMessage() (store as queued) → message.send job → platform.
 */

type Channel = typeof schema.channels.$inferSelect;
type Contact = typeof schema.contacts.$inferSelect;

export async function findChannel(kind: string, externalId: string): Promise<Channel | null> {
  const [c] = await db
    .select()
    .from(schema.channels)
    .where(and(eq(schema.channels.kind, kind), eq(schema.channels.externalId, externalId)))
    .limit(1);
  return c ?? null;
}

/**
 * The customer behind a channel handle. A new WhatsApp number that matches a known phone, or an email that
 * matches a known address, joins the existing customer, so one person is one record across channels.
 */
export async function resolveContact(
  channel: Channel,
  from: { handle: string; name?: string; phone?: string; email?: string; username?: string },
  source?: Record<string, unknown>,
): Promise<{ contact: Contact; created: boolean }> {
  const [ident] = await db
    .select({ contactId: schema.contactIdentities.contactId })
    .from(schema.contactIdentities)
    .where(and(eq(schema.contactIdentities.businessId, channel.businessId), eq(schema.contactIdentities.channelKind, channel.kind), eq(schema.contactIdentities.handle, from.handle)))
    .limit(1);
  if (ident) {
    const [c] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, ident.contactId));
    if (c) {
      const target = c.mergedInto ? ((await db.select().from(schema.contacts).where(eq(schema.contacts.id, c.mergedInto)))[0] ?? c) : c;
      if (!target.name && (from.name || from.username)) {
        await db.update(schema.contacts).set({ name: from.name ?? from.username }).where(eq(schema.contacts.id, target.id));
        target.name = from.name ?? from.username ?? null;
      }
      return { contact: target, created: false };
    }
  }
  const phone = normalizePhone(from.phone);
  const email = from.email?.toLowerCase() ?? null;
  let match: Contact | undefined;
  if (phone) [match] = await db.select().from(schema.contacts).where(and(eq(schema.contacts.businessId, channel.businessId), eq(schema.contacts.phone, phone), isNull(schema.contacts.deletedAt))).limit(1);
  if (!match && email) [match] = await db.select().from(schema.contacts).where(and(eq(schema.contacts.businessId, channel.businessId), eq(schema.contacts.email, email), isNull(schema.contacts.deletedAt))).limit(1);
  const created = !match;
  const contact =
    match ??
    (
      await db
        .insert(schema.contacts)
        .values({ businessId: channel.businessId, name: from.name ?? from.username ?? null, phone, email, source: { channel: channel.kind, ...(source ?? {}) } })
        .returning()
    )[0];
  const claimed = await db
    .insert(schema.contactIdentities)
    .values({ businessId: channel.businessId, contactId: contact.id, channelKind: channel.kind, handle: from.handle, displayName: from.name ?? from.username ?? null })
    .onConflictDoNothing()
    .returning({ id: schema.contactIdentities.id });
  if (!claimed.length) {
    // Another worker handled this person's first message at the same moment: use its record.
    const [winner] = await db
      .select({ contactId: schema.contactIdentities.contactId })
      .from(schema.contactIdentities)
      .where(and(eq(schema.contactIdentities.businessId, channel.businessId), eq(schema.contactIdentities.channelKind, channel.kind), eq(schema.contactIdentities.handle, from.handle)));
    if (winner && winner.contactId !== contact.id) {
      if (created) await db.delete(schema.contacts).where(eq(schema.contacts.id, contact.id));
      const [c] = await db.select().from(schema.contacts).where(eq(schema.contacts.id, winner.contactId));
      return { contact: c, created: false };
    }
  }
  if (created && !contact.name && (channel.kind === "instagram" || channel.kind === "messenger")) {
    await enqueue("contact.enrich", { contactId: contact.id, channelId: channel.id, handle: from.handle }, { businessId: channel.businessId, dedupeKey: `enrich:${contact.id}` });
  }
  if (created) await emit(channel.businessId, "contact.created", { contactId: contact.id, name: contact.name, phone: contact.phone, email: contact.email, channel: channel.kind });
  return { contact, created };
}

async function conversationFor(channel: Channel, contactId: string, kind: "dm" | "comment", threadRef: string | null) {
  const where = and(
    eq(schema.conversations.channelId, channel.id),
    eq(schema.conversations.contactId, contactId),
    eq(schema.conversations.kind, kind),
    threadRef ? eq(schema.conversations.threadRef, threadRef) : isNull(schema.conversations.threadRef),
  );
  const [existing] = await db.select().from(schema.conversations).where(where).limit(1);
  if (existing) return existing;
  const [c] = await db
    .insert(schema.conversations)
    .values({ businessId: channel.businessId, channelId: channel.id, contactId, kind, threadRef })
    .onConflictDoNothing()
    .returning();
  return c ?? (await db.select().from(schema.conversations).where(where).limit(1))[0];
}

/** Stores one inbound event. Safe to call twice with the same event (platforms re-deliver). */
export async function handleInbound(ev: InboundEvent): Promise<{ conversationId?: string; duplicate?: boolean; ignored?: string }> {
  const channel = await findChannel(ev.channelKind, ev.channelExternalId);
  if (!channel) return { ignored: "no channel connected for this account" };
  if (channel.status === "paused") return { ignored: "channel paused" };
  await db.update(schema.channels).set({ lastEventAt: new Date() }).where(eq(schema.channels.id, channel.id));

  if (ev.type === "status") {
    // Statuses can arrive out of order (read before delivered): only move forward, except to failed.
    const order = ["queued", "sent", "delivered", "read"];
    const later = order.slice(order.indexOf(ev.status) + 1);
    await db
      .update(schema.messages)
      .set({ status: ev.status, error: ev.error ?? null })
      .where(
        and(
          eq(schema.messages.channelId, channel.id),
          eq(schema.messages.externalId, ev.externalId),
          ev.status === "failed" ? undefined : sql`${schema.messages.status} not in (${sql.join([...later, "failed"].map((x) => sql`${x}`), sql`, `)})`,
        ),
      );
    if (ev.pricing) await recordPricing(channel.id, ev.externalId, ev.pricing, ev.recipient);
    return {};
  }
  return ev.type === "comment" ? storeComment(channel, ev) : storeMessage(channel, ev);
}

async function storeMessage(channel: Channel, ev: InboundMessage) {
  const source = ev.referral ? { referral: ev.referral } : undefined;
  const { contact } = await resolveContact(channel, ev.from, source);
  const conv = await conversationFor(channel, contact.id, "dm", null);

  const [msg] = await db
    .insert(schema.messages)
    .values({
      businessId: channel.businessId,
      conversationId: conv.id,
      channelId: channel.id,
      direction: "in",
      author: "customer",
      body: ev.text.slice(0, 20_000),
      attachments: ev.attachments,
      externalId: ev.externalId || null,
      status: "received",
      meta: { ...(ev.buttonId ? { buttonId: ev.buttonId } : {}), ...(ev.subject ? { subject: ev.subject } : {}) },
      createdAt: ev.at,
    })
    .onConflictDoNothing()
    .returning({ id: schema.messages.id });
  if (!msg) return { conversationId: conv.id, duplicate: true };

  await db
    .update(schema.conversations)
    .set({
      lastInboundAt: ev.at,
      lastMessageAt: ev.at,
      lastPreview: (ev.text || `[${ev.attachments[0]?.type ?? "message"}]`).slice(0, 140),
      unread: sql`${schema.conversations.unread} + 1`,
      status: sql`case when ${schema.conversations.status} in ('closed','waiting_customer','snoozed') then 'open' else ${schema.conversations.status} end`,
      ...(ev.referral && !conv.referral ? { referral: ev.referral } : {}),
    })
    .where(eq(schema.conversations.id, conv.id));

  await learnFromMessage(channel.businessId, contact, ev.text, msg.id);
  await cancelFollowUps(contact.id, "replied");
  await bumpUsage(channel.businessId, "inbound");
  await emit(channel.businessId, "message.received", { conversationId: conv.id, contactId: contact.id, channel: channel.kind, text: ev.text.slice(0, 500) });

  // Wait a moment so a burst of short messages ("hi" "how much" "for the white one") gets one reply.
  await enqueue("agent.reply", { conversationId: conv.id, triggerMessageId: msg.id }, {
    businessId: channel.businessId,
    lockKey: `conv:${conv.id}`,
    dedupeKey: `reply:${conv.id}`,
    runAt: new Date(Date.now() + Number(process.env.SESEO_REPLY_DEBOUNCE_MS ?? 2500)),
  });
  return { conversationId: conv.id };
}

async function storeComment(channel: Channel, ev: InboundComment) {
  const { contact } = await resolveContact(channel, ev.from);
  const conv = await conversationFor(channel, contact.id, "comment", ev.postId);
  const [msg] = await db
    .insert(schema.messages)
    .values({
      businessId: channel.businessId,
      conversationId: conv.id,
      channelId: channel.id,
      direction: "in",
      author: "customer",
      body: ev.text.slice(0, 5000),
      externalId: ev.externalId,
      status: "received",
      meta: { commentId: ev.externalId, postId: ev.postId },
      createdAt: ev.at,
    })
    .onConflictDoNothing()
    .returning({ id: schema.messages.id });
  if (!msg) return { conversationId: conv.id, duplicate: true };
  await db
    .update(schema.conversations)
    .set({ lastMessageAt: ev.at, lastPreview: `💬 ${ev.text}`.slice(0, 140), unread: sql`${schema.conversations.unread} + 1` })
    .where(eq(schema.conversations.id, conv.id));
  await learnFromMessage(channel.businessId, contact, ev.text, msg.id);
  await enqueue("agent.reply", { conversationId: conv.id, triggerMessageId: msg.id, commentId: ev.externalId }, { businessId: channel.businessId, lockKey: `conv:${conv.id}` });
  return { conversationId: conv.id };
}

/** Deterministic memory: name, email, birthday, city, budget and the like, from every message. */
export async function learnFromMessage(businessId: string, contact: Contact, text: string, messageId: string) {
  if (!text) return;
  const { facts, profile } = extractFacts(text);
  const patch: Partial<Contact> = { lastSeenAt: new Date() };
  if (profile.name && !contact.name) patch.name = profile.name;
  if (profile.email && !contact.email) patch.email = profile.email;
  const phone = normalizePhone(profile.phone);
  if (phone && !contact.phone) patch.phone = phone;
  if (profile.birthday) patch.birthday = profile.birthday;
  if (profile.city && !contact.city) patch.city = profile.city;
  const lang = detectLanguage(text);
  if (lang !== "en" || !contact.language) patch.language = lang;
  if (/\b(stop|unsubscribe|opt ?out|no more messages|comot me|leave me)\b/i.test(text.trim()) && text.trim().split(/\s+/).length <= 4) {
    patch.marketingConsent = false;
    patch.consentAt = new Date();
  }
  await db.update(schema.contacts).set(patch).where(eq(schema.contacts.id, contact.id));
  for (const f of facts) {
    await db
      .insert(schema.contactFacts)
      .values({ businessId, contactId: contact.id, kind: f.kind, label: f.label, value: f.value, confidence: f.confidence, sourceMessageId: messageId })
      .onConflictDoUpdate({ target: [schema.contactFacts.contactId, schema.contactFacts.label], set: { value: f.value, sourceMessageId: messageId, confidence: f.confidence } });
  }
}

export async function cancelFollowUps(contactId: string, on: "replied" | "paid" | "booked", relatedId?: string) {
  await db.execute(sql`
    update follow_ups set status = 'cancelled', result = ${`customer ${on}`}
    where contact_id = ${contactId} and status = 'pending' and cancel_on ? ${on}
      ${relatedId ? sql`and (related_id is null or related_id = ${relatedId})` : sql``}`);
}

export async function bumpUsage(businessId: string, field: "inbound" | "outbound" | "aiReplies", tokens?: { input: number; output: number }) {
  const month = new Date().toISOString().slice(0, 7);
  const col = field === "aiReplies" ? sql`ai_replies` : field === "inbound" ? sql`inbound` : sql`outbound`;
  await db.execute(sql`
    insert into usage (business_id, month, ${col}, tokens_in, tokens_out) values (${businessId}, ${month}, 1, ${tokens?.input ?? 0}, ${tokens?.output ?? 0})
    on conflict (business_id, month) do update set ${col} = usage.${col} + 1, tokens_in = usage.tokens_in + ${tokens?.input ?? 0}, tokens_out = usage.tokens_out + ${tokens?.output ?? 0}`);
}

/**
 * Queues a message to a customer in a conversation. Returns the stored message. Outside the platform's
 * 24-hour window a free-form message cannot be sent: pass a template, or the message is marked failed
 * with a clear reason so a person sees it.
 */
export async function sendMessage(
  conversationId: string,
  msg: OutboundMessage,
  by: { author: "ai" | "human" | "system"; userId?: string; meta?: Record<string, unknown>; commentId?: string; privateReply?: boolean },
) {
  const [conv] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, conversationId));
  if (!conv) throw new Error("Conversation not found");
  const [stored] = await db
    .insert(schema.messages)
    .values({
      businessId: conv.businessId,
      conversationId,
      channelId: conv.channelId,
      direction: "out",
      author: by.author,
      authorUserId: by.userId ?? null,
      body: msg.text,
      attachments: msg.attachments ?? [],
      status: "queued",
      meta: { ...(by.meta ?? {}), ...(msg.buttons ? { buttons: msg.buttons } : {}), ...(msg.template ? { template: msg.template } : {}), ...(by.commentId ? { commentId: by.commentId, privateReply: !!by.privateReply } : {}) },
    })
    .returning();
  await db
    .update(schema.conversations)
    .set({ lastMessageAt: new Date(), lastPreview: msg.text.slice(0, 140), unread: 0, ...(by.author === "human" ? { mode: conv.mode } : {}) })
    .where(eq(schema.conversations.id, conversationId));
  await enqueue("message.send", { messageId: stored.id }, { businessId: conv.businessId, lockKey: `send:${conversationId}`, maxAttempts: 6 });
  return stored;
}

/** The message.send job: hands one stored message to its platform. */
export async function deliver(messageId: string) {
  const [m] = await db.select().from(schema.messages).where(eq(schema.messages.id, messageId));
  if (!m || m.status !== "queued") return;
  const [conv] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, m.conversationId));
  const [channel] = await db.select().from(schema.channels).where(eq(schema.channels.id, m.channelId));
  if (!conv || !channel) return;
  const a = adapter(channel.kind);
  const ctx = contextOf(channel);
  const meta = (m.meta ?? {}) as Record<string, unknown>;
  const template = meta.template as OutboundMessage["template"] | undefined;
  try {
    let externalId = "";
    if (meta.commentId) {
      const fn = meta.privateReply ? a.privateReply : a.replyToComment;
      if (!fn) throw new ChannelError(`${a.label} comment replies are not supported`, false);
      externalId = (await fn(ctx, String(meta.commentId), m.body)).externalId;
    } else {
      if (!template && !inWindow(channel.kind, conv.lastInboundAt)) {
        throw new ChannelError(`${a.label} only allows replies within ${a.windowHours} hours of the customer's last message. Use an approved template.`, false, "outside_window");
      }
      const [ident] = await db
        .select({ handle: schema.contactIdentities.handle })
        .from(schema.contactIdentities)
        .where(and(eq(schema.contactIdentities.contactId, conv.contactId), eq(schema.contactIdentities.channelKind, channel.kind)))
        .orderBy(desc(schema.contactIdentities.createdAt))
        .limit(1);
      if (!ident) throw new ChannelError("This customer has no address on this channel.", false, "no_recipient");
      externalId = (
        await a.send(ctx, ident.handle, {
          text: m.body,
          attachments: m.attachments,
          buttons: meta.buttons as OutboundMessage["buttons"],
          template,
          subject: typeof meta.subject === "string" ? meta.subject : undefined,
        })
      ).externalId;
    }
    await db
      .update(schema.messages)
      .set({ status: "sent", externalId: externalId || null, error: null })
      .where(eq(schema.messages.id, m.id));
    await bumpUsage(m.businessId, "outbound");
  } catch (e) {
    const retryable = e instanceof ChannelError ? e.retryable : true;
    await db.update(schema.messages).set({ status: retryable ? "queued" : "failed", error: e instanceof Error ? e.message : String(e) }).where(eq(schema.messages.id, m.id));
    if (!retryable) {
      await db.update(schema.conversations).set({ status: "needs_human", handoffReason: `Message not delivered: ${e instanceof Error ? e.message : e}` }).where(eq(schema.conversations.id, conv.id));
      return;
    }
    throw e;
  }
}

/** A person takes over (the agent stops answering this chat) or hands back. */
export async function setMode(conversationId: string, mode: "ai" | "human", userId?: string) {
  await db
    .update(schema.conversations)
    .set({ mode, assigneeId: mode === "human" ? (userId ?? null) : null, status: mode === "ai" ? "open" : "open", handoffReason: mode === "ai" ? null : undefined })
    .where(eq(schema.conversations.id, conversationId));
}

export async function handoff(conversationId: string, reason: string, priority = 1) {
  const [conv] = await db
    .update(schema.conversations)
    .set({ mode: "human", status: "needs_human", handoffReason: reason, priority })
    .where(eq(schema.conversations.id, conversationId))
    .returning();
  if (conv) await emit(conv.businessId, "conversation.handoff", { conversationId, contactId: conv.contactId, reason, priority });
  return conv;
}

/** The contact.enrich job: fill in an Instagram/Messenger sender's name from the platform. */
export async function enrichContact(contactId: string, channelId: string, handle: string) {
  const [[contact], [channel]] = await Promise.all([
    db.select().from(schema.contacts).where(eq(schema.contacts.id, contactId)),
    db.select().from(schema.channels).where(eq(schema.channels.id, channelId)),
  ]);
  if (!contact || !channel || contact.name) return;
  const { fetchProfile } = await import("@/lib/channels/meta");
  const { contextOf } = await import("@/lib/channels");
  const p = await fetchProfile(contextOf(channel), handle);
  const name = p.name ?? (p.username ? `@${p.username}` : null);
  if (!name) return;
  await db.update(schema.contacts).set({ name }).where(eq(schema.contacts.id, contactId));
  await db.update(schema.contactIdentities).set({ displayName: p.username ? `@${p.username}` : name }).where(and(eq(schema.contactIdentities.contactId, contactId), eq(schema.contactIdentities.handle, handle)));
}

/** Blue ticks on WhatsApp for the customer's latest message, when a person opens the chat. */
export async function markRead(conversationId: string, businessId: string) {
  const [last] = await db
    .select({ externalId: schema.messages.externalId, channelId: schema.messages.channelId })
    .from(schema.messages)
    .where(and(eq(schema.messages.conversationId, conversationId), eq(schema.messages.businessId, businessId), eq(schema.messages.direction, "in")))
    .orderBy(desc(schema.messages.createdAt))
    .limit(1);
  if (!last?.externalId?.startsWith("wamid.")) return;
  const [ch] = await db.select().from(schema.channels).where(eq(schema.channels.id, last.channelId));
  if (ch?.kind === "whatsapp") {
    const { markWhatsAppRead } = await import("@/lib/channels/meta");
    await markWhatsAppRead(contextOf(ch), last.externalId).catch(() => {});
  }
}
