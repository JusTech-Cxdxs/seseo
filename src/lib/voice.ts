import { and, eq, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { languageHint, MAX_AUDIO_BYTES, transcribe, transcribeAvailable, transcribeConfig } from "@/lib/ai/transcribe";
import { contextOf } from "@/lib/channels";
import { downloadWhatsAppMedia } from "@/lib/channels/meta";
import { enqueue } from "@/lib/queue";
import type { Lang } from "@/lib/agent/language";

/**
 * Voice notes. Nigerian customers send a lot of them. When one arrives the agent waits for a transcript
 * (the voice.transcribe job downloads the audio and sends it to the transcription provider), then
 * answers the words as if they had been typed. Without a provider, or when transcription fails or takes
 * too long, the agent asks the customer to type, and hands the chat to a person after two voice notes
 * in a row.
 */

type Message = typeof schema.messages.$inferSelect;
export type VoiceMeta = { transcript?: string; transcriptStatus?: "pending" | "done" | "failed" | "unavailable"; transcriptError?: string; transcriptLanguage?: string };

export const isVoice = (m: Pick<Message, "attachments">) => m.attachments.some((a) => a.type === "audio" || a.type === "voice");
export const transcriptOf = (m: Pick<Message, "meta">) => ((m.meta ?? {}) as VoiceMeta).transcript?.trim() || "";

/** What the customer said: their text, or the transcript of their voice note. */
export function customerText(m: Pick<Message, "body" | "attachments" | "meta">) {
  const t = transcriptOf(m);
  return [m.body?.trim(), t].filter(Boolean).join("\n");
}

/** How long the agent waits for a transcript before asking the customer to type. */
export const waitMs = (env: Record<string, string | undefined> = process.env) => Number(env.TRANSCRIBE_WAIT_MS ?? 60_000) || 60_000;

export const TYPE_IT_TEXT: Record<Lang, string> = {
  en: "Sorry, I can't listen to voice notes here yet. Could you type that for me? 🙏",
  pcm: "Abeg no vex, I no fit hear voice note for here now. You fit type am for me? 🙏",
  yo: "Ẹ jọ̀ọ́, mi ò lè gbọ́ ohùn tí ẹ fi ránṣẹ́ báyìí. Ṣé ẹ lè kọ ọ́ sílẹ̀ fún mi? 🙏",
  ha: "Don Allah ku yi haƙuri, ba zan iya sauraron saƙon murya a nan ba tukuna. Za ku iya rubuta shi? 🙏",
  ig: "Biko gbaghara m, enweghị m ike ige ozi olu ebe a ugbu a. Ị nwere ike ide ya? 🙏",
  fr: "Désolé, je ne peux pas encore écouter les messages vocaux ici. Pourriez-vous l'écrire ? 🙏",
};

/** Voice notes in a row from the customer, at the end of the chat, that we have no words for. */
export function voiceStreak(history: Array<Pick<Message, "direction" | "attachments" | "meta" | "body">>) {
  let n = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m.direction !== "in") continue;
    if (isVoice(m) && !customerText(m)) n++;
    else break;
  }
  return n;
}

export type VoiceDecision = { action: "proceed" } | { action: "wait"; messageIds: string[] } | { action: "ask_to_type" } | { action: "handoff" };

/**
 * What the agent should do with the pending customer messages: carry on (no voice notes, or all
 * transcribed, or there is typed text to answer), wait for transcripts, ask to type, or hand over.
 */
export function decideVoice(pending: Message[], history: Message[], now = Date.now(), env: Record<string, string | undefined> = process.env): VoiceDecision {
  const open = pending.filter((m) => isVoice(m) && !transcriptOf(m));
  if (!open.length) return { action: "proceed" };
  if (transcribeAvailable(env)) {
    const waiting = open.filter((m) => {
      const st = ((m.meta ?? {}) as VoiceMeta).transcriptStatus;
      return st !== "failed" && st !== "unavailable" && st !== "done" && now - new Date(m.createdAt).getTime() < waitMs(env);
    });
    if (waiting.length) return { action: "wait", messageIds: waiting.map((m) => m.id) };
  }
  if (pending.some((m) => customerText(m))) return { action: "proceed" };
  return voiceStreak(history) >= 2 ? { action: "handoff" } : { action: "ask_to_type" };
}

/** Queues transcription for these voice notes and a fallback agent turn for when the wait runs out. */
export async function queueTranscripts(businessId: string, conversationId: string, messageIds: string[]) {
  for (const id of messageIds) {
    await db.execute(sql`update messages set meta = meta || '{"transcriptStatus":"pending"}'::jsonb where id = ${id} and coalesce(meta->>'transcriptStatus','') = ''`);
    await enqueue("voice.transcribe", { messageId: id }, { businessId, dedupeKey: `voice:${id}`, maxAttempts: 2 });
  }
  await enqueue("agent.reply", { conversationId }, { businessId, lockKey: `conv:${conversationId}`, dedupeKey: `reply-voice-timeout:${conversationId}`, runAt: new Date(Date.now() + waitMs() + 1000) });
}

const MEDIA_HOSTS = [/\.fbsbx\.com$/, /\.fbcdn\.net$/, /\.cdninstagram\.com$/, /(^|\.)facebook\.com$/, /(^|\.)instagram\.com$/, /(^|\.)telegram\.org$/, /\.tiktokcdn(-[a-z]+)?\.com$/];

/** Downloads the audio of a message: WhatsApp by media id (needs the token), Instagram/Messenger by link. */
export async function downloadAudio(m: Message): Promise<{ body: ArrayBuffer; type: string } | null> {
  const att = m.attachments.find((a) => a.type === "audio" || a.type === "voice");
  if (!att) return null;
  const [ch] = await db.select().from(schema.channels).where(eq(schema.channels.id, m.channelId));
  if (!ch) return null;
  if (att.mediaId && ch.kind === "whatsapp") {
    const f = await downloadWhatsAppMedia(contextOf(ch), att.mediaId);
    return f ? { body: f.body, type: att.mime || f.type } : null;
  }
  if (att.url) {
    let u: URL;
    try {
      u = new URL(att.url);
    } catch {
      return null;
    }
    // Only the platforms' own file servers: a customer can't make us fetch anything else.
    if (u.protocol !== "https:" || !MEDIA_HOSTS.some((re) => re.test(u.hostname.toLowerCase()))) return null;
    const res = await fetch(u, { redirect: "follow" });
    if (!res.ok) return null;
    if (Number(res.headers.get("content-length") ?? 0) > MAX_AUDIO_BYTES) return null;
    const body = await res.arrayBuffer();
    if (body.byteLength > MAX_AUDIO_BYTES) return null;
    return { body, type: att.mime || res.headers.get("content-type") || "audio/mp4" };
  }
  return null;
}

/**
 * The voice.transcribe job: download, transcribe, store the words on the message (meta.transcript),
 * learn from them like typed text, and ask the agent to answer. Failures are stored, not retried for
 * long: the customer is waiting, so the agent asks them to type instead.
 */
export async function transcribeMessage(messageId: string) {
  const [m] = await db.select().from(schema.messages).where(eq(schema.messages.id, messageId));
  if (!m || m.direction !== "in" || transcriptOf(m)) return { skipped: true };
  const set = async (patch: VoiceMeta) => {
    await db.execute(sql`update messages set meta = meta || ${JSON.stringify(patch)}::jsonb where id = ${m.id}`);
  };
  const reply = () => enqueue("agent.reply", { conversationId: m.conversationId }, { businessId: m.businessId, lockKey: `conv:${m.conversationId}`, dedupeKey: `reply-voice:${m.id}` });
  if (!transcribeConfig()) {
    await set({ transcriptStatus: "unavailable" });
    await reply();
    return { unavailable: true };
  }
  try {
    const audio = await downloadAudio(m);
    if (!audio) throw new Error("Could not download the voice note.");
    const [conv] = await db.select({ contactId: schema.conversations.contactId }).from(schema.conversations).where(eq(schema.conversations.id, m.conversationId));
    const [contact] = conv ? await db.select().from(schema.contacts).where(eq(schema.contacts.id, conv.contactId)) : [];
    const [biz] = await db.select({ name: schema.businesses.name }).from(schema.businesses).where(eq(schema.businesses.id, m.businessId));
    const r = await transcribe(audio.body, { mime: audio.type, language: languageHint(contact?.language, transcribeConfig()?.language), prompt: biz ? `A customer of ${biz.name} in Nigeria.` : undefined });
    if (!r.text) throw new Error("The voice note had no words we could make out.");
    await set({ transcript: r.text.slice(0, 5000), transcriptStatus: "done", ...(r.language ? { transcriptLanguage: r.language } : {}) });
    await db
      .update(schema.conversations)
      .set({ lastPreview: `🎤 ${r.text}`.slice(0, 140) })
      .where(and(eq(schema.conversations.id, m.conversationId), sql`${schema.conversations.lastMessageAt} <= ${m.createdAt}`));
    if (contact) {
      const { learnFromMessage } = await import("@/lib/conversations");
      await learnFromMessage(m.businessId, contact, r.text, m.id);
    }
    await reply();
    return { transcript: r.text };
  } catch (e) {
    await set({ transcriptStatus: "failed", transcriptError: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
    await reply();
    return { failed: true };
  }
}
