/**
 * Speech to text for customers' voice notes. Works with any OpenAI-compatible transcription endpoint
 * (POST multipart/form-data to /v1/audio/transcriptions: OpenAI Whisper, Groq, a self-hosted
 * faster-whisper server, ...). Configure with:
 *
 *   TRANSCRIBE_API_URL   https://api.openai.com  (or the full .../v1/audio/transcriptions URL)
 *   TRANSCRIBE_API_KEY   sent as "Authorization: Bearer <key>"
 *   TRANSCRIBE_MODEL     default whisper-1
 *   TRANSCRIBE_LANGUAGE  optional default language hint (ISO 639-1, e.g. "en")
 *
 * Without TRANSCRIBE_API_URL there is no provider and the agent asks customers to type instead.
 */

const clean = (v: string | undefined) => (v ?? "").trim().replace(/^(['"`])([\s\S]*)\1$/, "$2").trim();

export function transcribeConfig(env: Record<string, string | undefined> = process.env) {
  const raw = clean(env.TRANSCRIBE_API_URL).replace(/\/+$/, "");
  if (!raw) return null;
  const url = /\/audio\/transcriptions$/.test(raw) ? raw : /\/v1$/.test(raw) ? `${raw}/audio/transcriptions` : `${raw}/v1/audio/transcriptions`;
  return {
    url,
    key: clean(env.TRANSCRIBE_API_KEY),
    model: clean(env.TRANSCRIBE_MODEL) || "whisper-1",
    language: clean(env.TRANSCRIBE_LANGUAGE) || undefined,
    timeoutMs: Number(env.TRANSCRIBE_TIMEOUT_MS ?? 45_000) || 45_000,
  };
}

export function transcribeAvailable(env: Record<string, string | undefined> = process.env) {
  return transcribeConfig(env) !== null;
}

export class TranscribeError extends Error {
  constructor(
    message: string,
    public retryable: boolean,
  ) {
    super(message);
  }
}

/** Whisper-style models understand these of our languages; Pidgin and Igbo get no hint (auto-detect). */
const HINTABLE = new Set(["en", "yo", "ha", "fr"]);

export function languageHint(contactLanguage: string | null | undefined, fallback?: string) {
  if (contactLanguage && HINTABLE.has(contactLanguage)) return contactLanguage;
  return fallback;
}

const EXT: Record<string, string> = { "audio/ogg": "ogg", "audio/opus": "ogg", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/aac": "m4a", "audio/amr": "amr", "audio/wav": "wav", "audio/webm": "webm", "video/mp4": "mp4" };

export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;

export async function transcribe(audio: ArrayBuffer, opts: { mime?: string; language?: string; prompt?: string } = {}): Promise<{ text: string; language?: string }> {
  const cfg = transcribeConfig();
  if (!cfg) throw new TranscribeError("No transcription provider is set (TRANSCRIBE_API_URL).", false);
  if (audio.byteLength > MAX_AUDIO_BYTES) throw new TranscribeError("The voice note is too large to transcribe.", false);
  const mime = (opts.mime ?? "audio/ogg").split(";")[0].trim().toLowerCase();
  const form = new FormData();
  form.append("file", new Blob([audio], { type: mime }), `voice.${EXT[mime] ?? "ogg"}`);
  form.append("model", cfg.model);
  form.append("response_format", "json");
  const language = opts.language ?? cfg.language;
  if (language) form.append("language", language);
  if (opts.prompt) form.append("prompt", opts.prompt.slice(0, 400));
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), cfg.timeoutMs);
  try {
    const res = await fetch(cfg.url, { method: "POST", body: form, signal: ctrl.signal, headers: cfg.key ? { authorization: `Bearer ${cfg.key}` } : {} });
    const raw = await res.text();
    let json: { text?: string; language?: string; error?: { message?: string } | string } = {};
    try {
      json = raw ? JSON.parse(raw) : {};
    } catch {
      json = { text: raw };
    }
    if (!res.ok) {
      const msg = typeof json.error === "string" ? json.error : (json.error?.message ?? `Transcription service answered ${res.status}`);
      throw new TranscribeError(msg, res.status === 429 || res.status >= 500);
    }
    return { text: (json.text ?? "").trim(), language: json.language };
  } catch (e) {
    if (e instanceof TranscribeError) throw e;
    throw new TranscribeError(e instanceof Error ? e.message : String(e), true);
  } finally {
    clearTimeout(timer);
  }
}
