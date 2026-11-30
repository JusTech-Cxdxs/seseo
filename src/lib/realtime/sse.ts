import type { RealtimeEvent } from "./events";
import { hub } from "./hub";
import { eventsSince } from "./publish";

export const HEARTBEAT_MS = 20_000;
/** Streams end after this long; the browser reconnects at once with Last-Event-ID (and is re-authenticated). */
export const MAX_STREAM_MS = Number(process.env.REALTIME_MAX_STREAM_SECONDS ?? 600) * 1000;
const REPLAY_LIMIT = 500;

export const SSE_HEADERS = {
  "content-type": "text/event-stream; charset=utf-8",
  // no-transform keeps compression middleware from buffering the stream; nginx honours X-Accel-Buffering.
  "cache-control": "no-cache, no-store, no-transform",
  connection: "keep-alive",
  "x-accel-buffering": "no",
} as const;

export type StreamOut = { type: string; [k: string]: unknown } | null;

export function frame(out: Exclude<StreamOut, null>, id?: number) {
  return `${id ? `id: ${id}\n` : ""}data: ${JSON.stringify(out)}\n\n`;
}

/** The Last-Event-ID the browser sent (header on automatic reconnects, or ?lastEventId= on a manual one). */
export function lastEventIdOf(req: Request) {
  const raw = req.headers.get("last-event-id") ?? new URL(req.url).searchParams.get("lastEventId") ?? "";
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

/**
 * A Server-Sent Events stream of one business's events. `transform` decides what (if anything) this
 * particular viewer is sent for each event. Order of work: subscribe first (buffering), replay what was
 * missed since Last-Event-ID, then flush the buffer, so nothing falls in the gap between the two.
 */
export function eventStream(opts: {
  businessId: string;
  lastEventId?: number;
  signal?: AbortSignal;
  transform: (e: RealtimeEvent) => StreamOut | Promise<StreamOut>;
  replay?: boolean;
  heartbeatMs?: number;
  maxMs?: number;
  headers?: Record<string, string>;
}) {
  const enc = new TextEncoder();
  let cleanup = () => {};
  const body = new ReadableStream<Uint8Array>({
    async start(ctrl) {
      let closed = false;
      const send = (s: string) => {
        if (closed) return;
        try {
          ctrl.enqueue(enc.encode(s));
        } catch {
          close();
        }
      };
      const close = () => {
        if (closed) return;
        closed = true;
        cleanup();
        try {
          ctrl.close();
        } catch {}
      };
      let lastSent = opts.lastEventId ?? 0;
      let chain = Promise.resolve();
      const emit = (e: RealtimeEvent) => {
        // Keep events in order even when a transform has to look something up.
        chain = chain.then(async () => {
          if (closed || (e.id && e.id <= lastSent)) return;
          const out = await Promise.resolve(opts.transform(e)).catch(() => null);
          if (e.id) lastSent = e.id;
          if (out) send(frame(out, e.id || undefined));
        });
        return chain;
      };
      let buffering = true;
      const buffer: RealtimeEvent[] = [];
      const unsub = hub().subscribe(opts.businessId, (e) => (buffering ? buffer.push(e) : void emit(e)));
      const hb = setInterval(() => send(`: ping\n\n`), opts.heartbeatMs ?? HEARTBEAT_MS);
      const life = setTimeout(close, opts.maxMs ?? MAX_STREAM_MS);
      cleanup = () => {
        unsub();
        clearInterval(hb);
        clearTimeout(life);
        opts.signal?.removeEventListener("abort", close);
      };
      if (opts.signal?.aborted) return close();
      opts.signal?.addEventListener("abort", close);
      send(`retry: 3000\n: connected\n\n`);
      try {
        await hub().ready();
      } catch (e) {
        console.error("[realtime] cannot listen", e instanceof Error ? e.message : e);
        send(frame({ type: "unavailable" }));
        return close();
      }
      if (opts.replay !== false && opts.lastEventId) {
        const missed = await eventsSince(opts.businessId, opts.lastEventId, REPLAY_LIMIT).catch(() => []);
        for (const e of missed) await emit(e);
        // Too much to replay one by one: the browser re-reads the page instead.
        if (missed.length >= REPLAY_LIMIT) await emit({ id: 0, b: opts.businessId, type: "resync", data: {}, at: new Date().toISOString() });
      }
      buffering = false;
      for (const e of buffer.splice(0)) await emit(e);
      send(frame({ type: "ready" }));
    },
    cancel() {
      cleanup();
    },
  });
  return new Response(body, { headers: { ...SSE_HEADERS, ...(opts.headers ?? {}) } });
}
