import { Client } from "pg";
import { parseEvent, REALTIME_CHANNEL, type RealtimeEvent } from "./events";

/**
 * One LISTEN connection per process, shared by every open stream in it. Events arrive from any replica or
 * worker (pg_notify), and each is handed only to the subscribers of its own business: the business id is
 * checked here, on the server, so one business's stream can never see another's events.
 *
 * LISTEN needs a session-level connection: behind PgBouncer in transaction mode, set DIRECT_URL to the
 * database itself (the same variable migrations use).
 */
type Listener = (e: RealtimeEvent) => void;

export class RealtimeHub {
  private subs = new Map<string, Set<Listener>>();
  private client: Client | null = null;
  private connecting: Promise<void> | null = null;
  private retry = 0;
  private closed = false;

  constructor(private url = process.env.DIRECT_URL || process.env.DATABASE_URL || process.env.POSTGRES_URL || "") {}

  /** Starts listening (once) and resolves when the LISTEN is in place. */
  ready() {
    if (this.client) return Promise.resolve();
    this.connecting ??= this.connect().finally(() => (this.connecting = null));
    return this.connecting;
  }

  private async connect() {
    const c = new Client({ connectionString: this.url, ssl: /neon\.tech/.test(this.url) ? { rejectUnauthorized: true } : /sslmode=require|supabase/.test(this.url) ? { rejectUnauthorized: false } : undefined });
    c.on("notification", (n) => {
      if (n.channel !== REALTIME_CHANNEL || !n.payload) return;
      const e = parseEvent(n.payload);
      if (e) this.dispatch(e);
    });
    const lost = (err?: unknown) => {
      if (this.client !== c) return;
      this.client = null;
      c.removeAllListeners("notification");
      c.end().catch(() => {});
      if (this.closed) return;
      console.error("[realtime] listener lost", err instanceof Error ? err.message : (err ?? "ended"));
      const delay = Math.min(30_000, 500 * 2 ** this.retry++);
      setTimeout(() => {
        if (this.closed || !this.subs.size) return;
        // Whatever was announced while we were away is in realtime_events; tell browsers to re-read.
        this.ready()
          .then(() => this.broadcastResync())
          .catch(() => lost(new Error("reconnect failed")));
      }, delay).unref?.();
    };
    c.on("error", lost);
    c.on("end", () => lost());
    await c.connect();
    await c.query(`LISTEN ${REALTIME_CHANNEL}`);
    this.client = c;
    this.retry = 0;
  }

  /** Hands an event to its own business's subscribers, and nobody else. */
  dispatch(e: RealtimeEvent) {
    const set = this.subs.get(e.b);
    if (!set) return 0;
    for (const fn of set) {
      try {
        fn(e);
      } catch (err) {
        console.error("[realtime] subscriber", err instanceof Error ? err.message : err);
      }
    }
    return set.size;
  }

  private broadcastResync() {
    for (const [b, set] of this.subs) for (const fn of set) fn({ id: 0, b, type: "resync", data: {}, at: new Date().toISOString() });
  }

  subscribe(businessId: string, fn: Listener) {
    let set = this.subs.get(businessId);
    if (!set) this.subs.set(businessId, (set = new Set()));
    set.add(fn);
    return () => {
      set.delete(fn);
      if (!set.size) this.subs.delete(businessId);
    };
  }

  get connected() {
    return !!this.client;
  }

  get subscriberCount() {
    let n = 0;
    for (const s of this.subs.values()) n += s.size;
    return n;
  }

  async close() {
    this.closed = true;
    const c = this.client;
    this.client = null;
    await c?.end().catch(() => {});
  }
}

declare global {
  var __seseoRealtimeHub: RealtimeHub | undefined;
}

/** The process-wide hub. */
export function hub() {
  return (globalThis.__seseoRealtimeHub ??= new RealtimeHub());
}
