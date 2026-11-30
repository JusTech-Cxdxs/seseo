import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { db, pool, schema } from "@/db";
import { runAgent } from "@/lib/agent/engine";
import { transcribeConfig } from "@/lib/ai/transcribe";
import { handleInbound } from "@/lib/conversations";
import { createAccount } from "@/lib/onboarding";
import { seal } from "@/lib/secret-box";
import { decideVoice, transcribeMessage, TYPE_IT_TEXT, voiceStreak } from "@/lib/voice";

let biz: string;
let wa: typeof schema.channels.$inferSelect;

beforeAll(async () => {
  const a = await createAccount({ name: "O", email: `${randomUUID()}@example.com`, passwordHash: "x", businessName: "Voice Fashion", industry: "fashion" });
  biz = a.business.id;
  [wa] = await db.insert(schema.channels).values({ businessId: biz, kind: "whatsapp", name: "WA", externalId: `PN${randomUUID().slice(0, 8)}`, secrets: seal(JSON.stringify({ accessToken: "wa-token" })) }).returning();
  await db.insert(schema.products).values({ businessId: biz, name: "Ankara Gown", category: "Gowns", description: "Made to measure, ready in 5 days.", price: 35_000_00, stock: 6 });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
afterAll(() => pool.end());

async function voiceNote(from: string, mediaId: string) {
  const r = await handleInbound({
    type: "message",
    channelKind: "whatsapp",
    channelExternalId: wa.externalId,
    from: { handle: from, phone: `+${from}` },
    externalId: `wamid.${randomUUID()}`,
    text: "",
    attachments: [{ type: "audio", mediaId, mime: "audio/ogg; codecs=opus" }],
    at: new Date(),
  });
  const [m] = await db.select().from(schema.messages).where(and(eq(schema.messages.conversationId, r.conversationId!), eq(schema.messages.direction, "in"))).orderBy(sql`created_at desc`).limit(1);
  return { conversationId: r.conversationId!, messageId: m.id };
}
const lastOut = async (conversationId: string) =>
  (await db.execute<{ body: string; meta: Record<string, unknown> }>(sql`select body, meta from messages where conversation_id = ${conversationId} and direction = 'out' order by created_at desc limit 1`)).rows[0];

describe("transcription provider settings", () => {
  it("accepts a base URL, a /v1 URL or the full endpoint", () => {
    expect(transcribeConfig({ TRANSCRIBE_API_URL: "https://api.openai.com" })?.url).toBe("https://api.openai.com/v1/audio/transcriptions");
    expect(transcribeConfig({ TRANSCRIBE_API_URL: "https://api.groq.com/openai/v1/" })?.url).toBe("https://api.groq.com/openai/v1/audio/transcriptions");
    expect(transcribeConfig({ TRANSCRIBE_API_URL: "http://whisper:8000/v1/audio/transcriptions" })?.url).toBe("http://whisper:8000/v1/audio/transcriptions");
    expect(transcribeConfig({ TRANSCRIBE_API_URL: "" })).toBeNull();
    expect(transcribeConfig({ TRANSCRIBE_API_URL: "https://x" })?.model).toBe("whisper-1");
  });
});

describe("a voice note with a transcription provider", () => {
  it("waits for the transcript, stores it on the message, then answers what was said", async () => {
    vi.stubEnv("TRANSCRIBE_API_URL", "https://stt.example.com");
    vi.stubEnv("TRANSCRIBE_API_KEY", "sk-test");
    vi.stubEnv("TRANSCRIBE_MODEL", "whisper-large-v3");
    vi.stubEnv("SESEO_DELIVERY", "live");
    const seen: Array<{ url: string; auth?: string; model?: string; fileSize?: number; type?: string }> = [];
    vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit = {}) => {
      const url = String(input);
      const headers = (init.headers ?? {}) as Record<string, string>;
      if (url.includes("graph.facebook.com") && url.endsWith("/MEDIA-1")) {
        seen.push({ url, auth: headers.authorization });
        return Response.json({ url: "https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=1", mime_type: "audio/ogg" });
      }
      if (url.startsWith("https://lookaside.fbsbx.com/")) {
        seen.push({ url, auth: headers.authorization });
        return new Response(new Uint8Array([79, 103, 103, 83, 1, 2, 3, 4]), { headers: { "content-type": "audio/ogg" } });
      }
      if (url === "https://stt.example.com/v1/audio/transcriptions") {
        const form = init.body as FormData;
        const file = form.get("file") as Blob;
        seen.push({ url, auth: headers.authorization, model: String(form.get("model")), fileSize: file.size, type: file.type });
        return Response.json({ text: "Good evening, how much is the Ankara gown?" });
      }
      return Response.json({ messages: [{ id: "wamid.sent" }] });
    });

    const { conversationId, messageId } = await voiceNote("2348051230001", "MEDIA-1");
    expect(await runAgent(conversationId)).toEqual({ waiting: "transcript" });
    const jobs = await db.execute<{ kind: string; dedupe_key: string }>(sql`select kind, dedupe_key from jobs where business_id = ${biz} and kind in ('voice.transcribe','agent.reply') and (payload->>'messageId' = ${messageId} or payload->>'conversationId' = ${conversationId})`);
    expect(jobs.rows.map((j) => j.dedupe_key)).toEqual(expect.arrayContaining([`voice:${messageId}`, `reply-voice-timeout:${conversationId}`]));
    expect(await lastOut(conversationId)).toBeUndefined();

    const r = await transcribeMessage(messageId);
    expect(r).toEqual({ transcript: "Good evening, how much is the Ankara gown?" });
    expect(seen.map((s) => s.url.split("?")[0])).toEqual([expect.stringContaining("/MEDIA-1"), "https://lookaside.fbsbx.com/whatsapp_business/attachments/", "https://stt.example.com/v1/audio/transcriptions"]);
    expect(seen[0].auth).toBe("Bearer wa-token");
    expect(seen[1].auth).toBe("Bearer wa-token");
    expect(seen[2]).toMatchObject({ auth: "Bearer sk-test", model: "whisper-large-v3", fileSize: 8, type: "audio/ogg" });
    const [m] = await db.select().from(schema.messages).where(eq(schema.messages.id, messageId));
    expect(m.meta).toMatchObject({ transcript: "Good evening, how much is the Ankara gown?", transcriptStatus: "done" });
    const reply = await db.execute(sql`select 1 from jobs where kind = 'agent.reply' and dedupe_key = ${`reply-voice:${messageId}`}`);
    expect(reply.rows).toHaveLength(1);

    const out = await runAgent(conversationId);
    expect(out).toMatchObject({ replied: true });
    const answer = await lastOut(conversationId);
    expect(answer.body).toMatch(/Ankara Gown/);
    expect(answer.body).toMatch(/₦35,000/);
    // Running the transcript job again changes nothing.
    expect(await transcribeMessage(messageId)).toEqual({ skipped: true });
  });

  it("asks the customer to type when transcription fails", async () => {
    vi.stubEnv("TRANSCRIBE_API_URL", "https://stt.example.com");
    vi.stubEnv("SESEO_DELIVERY", "live");
    vi.stubGlobal("fetch", async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith("/MEDIA-2")) return Response.json({ url: "https://lookaside.fbsbx.com/x?mid=2", mime_type: "audio/ogg" });
      if (url.startsWith("https://lookaside.fbsbx.com/")) return new Response(new Uint8Array([1, 2, 3]));
      if (url.includes("stt.example.com")) return Response.json({ error: { message: "model overloaded" } }, { status: 503 });
      return Response.json({});
    });
    const { conversationId, messageId } = await voiceNote("2348051230002", "MEDIA-2");
    expect(await runAgent(conversationId)).toEqual({ waiting: "transcript" });
    expect(await transcribeMessage(messageId)).toEqual({ failed: true });
    const [m] = await db.select().from(schema.messages).where(eq(schema.messages.id, messageId));
    expect(m.meta).toMatchObject({ transcriptStatus: "failed", transcriptError: "model overloaded" });
    expect(await runAgent(conversationId)).toEqual({ askedToType: true });
    expect((await lastOut(conversationId)).body).toBe(TYPE_IT_TEXT.en);
  });

  it("stops waiting after the timeout", () => {
    const env = { TRANSCRIBE_API_URL: "https://stt.example.com", TRANSCRIBE_WAIT_MS: "60000" };
    const msg = (ageMs: number) => ({ id: "m", direction: "in", body: "", attachments: [{ type: "audio", mediaId: "x" }], meta: { transcriptStatus: "pending" }, createdAt: new Date(Date.now() - ageMs) }) as unknown as typeof schema.messages.$inferSelect;
    expect(decideVoice([msg(1000)], [msg(1000)], Date.now(), env).action).toBe("wait");
    expect(decideVoice([msg(61_000)], [msg(61_000)], Date.now(), env).action).toBe("ask_to_type");
  });
});

describe("a voice note without a transcription provider", () => {
  it("politely asks them to type, and hands over after two voice notes in a row", async () => {
    vi.stubEnv("TRANSCRIBE_API_URL", "");
    const first = await voiceNote("2348051230003", "MEDIA-3");
    expect(await runAgent(first.conversationId)).toEqual({ askedToType: true });
    expect((await lastOut(first.conversationId)).body).toBe(TYPE_IT_TEXT.en);
    // No transcription job was queued.
    const jobs = await db.execute(sql`select 1 from jobs where kind = 'voice.transcribe' and payload->>'messageId' = ${first.messageId}`);
    expect(jobs.rows).toHaveLength(0);

    const second = await voiceNote("2348051230003", "MEDIA-4");
    expect(second.conversationId).toBe(first.conversationId);
    expect(await runAgent(second.conversationId)).toEqual({ handedOff: "voice notes" });
    const [conv] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, first.conversationId));
    expect(conv).toMatchObject({ status: "needs_human", mode: "human" });
    expect(conv.handoffReason).toMatch(/voice notes/);
  });

  it("answers typed text sent with a voice note, and a typed message resets the count", async () => {
    vi.stubEnv("TRANSCRIBE_API_URL", "");
    const v = await voiceNote("2348051230004", "MEDIA-5");
    await handleInbound({ type: "message", channelKind: "whatsapp", channelExternalId: wa.externalId, from: { handle: "2348051230004", phone: "+2348051230004" }, externalId: `wamid.${randomUUID()}`, text: "How much is the Ankara gown?", attachments: [], at: new Date(Date.now() + 1000) });
    expect(await runAgent(v.conversationId)).toMatchObject({ replied: true });
    expect((await lastOut(v.conversationId)).body).toMatch(/Ankara Gown/);
    const history = await db.select().from(schema.messages).where(eq(schema.messages.conversationId, v.conversationId)).orderBy(schema.messages.createdAt);
    expect(voiceStreak(history)).toBe(0);
  });
});
