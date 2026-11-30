"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { Mascot, type MascotMood } from "@/components/Mascot";

/**
 * The dashboard's live connection. One EventSource per tab to /api/realtime (Server-Sent Events fed by
 * PostgreSQL LISTEN/NOTIFY). On each change the page re-reads itself (debounced), toasts announce
 * hand-overs, approvals, new chats and payments, and components can listen (the typing indicator).
 * If the stream cannot be kept open, `status` becomes "fallback" and AutoRefresh polls as before.
 */
export type LiveEvent = { type: string; c?: string; m?: string; [k: string]: unknown };
type Status = "connecting" | "live" | "fallback";
type Ctx = { status: Status; subscribe: (fn: (e: LiveEvent) => void) => () => void };

const RealtimeContext = createContext<Ctx>({ status: "fallback", subscribe: () => () => {} });
export const useRealtime = () => useContext(RealtimeContext);

type Toast = { id: number; title: string; body?: string; href?: string; mood: MascotMood; tone: "info" | "warn" | "ok" };

/** Which pages show what an event changes (others just get the toast). */
export function refreshes(path: string, e: LiveEvent) {
  if (e.type === "typing" || e.type === "ready") return false;
  if (e.type === "resync") return true;
  const inbox = path === "/app" || path.startsWith("/app/c/");
  if (inbox) return !e.type.startsWith("payment.") || !!e.c;
  if (path.startsWith("/app/agent")) return e.type.startsWith("message.") || e.type.startsWith("conversation.") || e.type === "approval.waiting";
  if (path.startsWith("/app/sales")) return e.type.startsWith("payment.");
  if (path.startsWith("/app/welcome")) return e.type === "conversation.created";
  return false;
}

/** The toast for an event, if it deserves one. */
export function toastFor(e: LiveEvent, path: string): Omit<Toast, "id"> | null {
  // The person is testing in the playground: their own test chat should not pop up.
  if (e.pg || (path.startsWith("/app/agent") && e.type !== "payment.paid")) return null;
  const open = e.c ? `/app/c/${e.c}` : "/app";
  switch (e.type) {
    case "conversation.handoff":
      return { title: "A customer needs a person", body: typeof e.reason === "string" ? e.reason : undefined, href: open, mood: "alert", tone: "warn" };
    case "approval.waiting":
      return { title: "A reply is waiting for your approval", body: "The agent drafted a sale or booking.", href: open, mood: "thinking", tone: "info" };
    case "conversation.created":
      return path === `/app/c/${e.c}` ? null : { title: `New chat${typeof e.name === "string" ? ` from ${e.name}` : ""}`, body: typeof e.channel === "string" ? `on ${label(e.channel)}` : undefined, href: open, mood: "wave", tone: "info" };
    case "payment.paid":
      return { title: `Payment received${typeof e.amount === "string" ? `: ${e.amount}` : ""}`, body: typeof e.order === "string" ? `Order ${e.order}` : undefined, href: e.c ? open : "/app/sales", mood: "celebrate", tone: "ok" };
    case "payment.review":
      return { title: "Transfer to confirm", body: typeof e.order === "string" ? `Receipt for order ${e.order}` : undefined, href: "/app/sales?tab=transfers", mood: "alert", tone: "warn" };
    default:
      return null;
  }
}

const label = (k: string) => ({ whatsapp: "WhatsApp", instagram: "Instagram", messenger: "Messenger", webchat: "your website", tiktok: "TikTok", email: "email", telegram: "Telegram" })[k] ?? k;

export function RealtimeProvider({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const path = usePathname();
  const pathRef = useRef(path);
  pathRef.current = path;
  const [status, setStatus] = useState<Status>("connecting");
  const [toasts, setToasts] = useState<Toast[]>([]);
  const listeners = useRef(new Set<(e: LiveEvent) => void>());
  const eventsSeen = useRef(0);
  const refresh = useRef<{ timer: ReturnType<typeof setTimeout> | null; last: number }>({ timer: null, last: 0 });

  const scheduleRefresh = useCallback(() => {
    const r = refresh.current;
    if (r.timer) return;
    // At most about one refresh a second, however busy the inbox is.
    const wait = Math.max(150, 900 - (Date.now() - r.last));
    r.timer = setTimeout(() => {
      r.timer = null;
      r.last = Date.now();
      router.refresh();
    }, wait);
  }, [router]);

  const dismiss = useCallback((id: number) => setToasts((t) => t.filter((x) => x.id !== id)), []);

  useEffect(() => {
    if (typeof window === "undefined" || typeof EventSource === "undefined") {
      setStatus("fallback");
      return;
    }
    let es: EventSource | null = null;
    let stopped = false;
    let failures = 0;
    let lastId = "";
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const handle = (e: LiveEvent) => {
      eventsSeen.current++;
      document.documentElement.dataset.liveEvents = String(eventsSeen.current);
      if (e.type === "ready") {
        failures = 0;
        setStatus("live");
        return;
      }
      if (e.type === "unavailable") {
        es?.close();
        setStatus("fallback");
        retry();
        return;
      }
      for (const fn of listeners.current) fn(e);
      if (refreshes(pathRef.current, e)) scheduleRefresh();
      const t = toastFor(e, pathRef.current);
      if (t) setToasts((list) => [...list.slice(-2), { ...t, id: Date.now() + Math.random() }]);
    };

    const retry = () => {
      if (stopped || retryTimer) return;
      const delay = Math.min(60_000, 2000 * 2 ** Math.min(failures, 5));
      retryTimer = setTimeout(() => {
        retryTimer = null;
        connect();
      }, delay);
    };

    const connect = () => {
      if (stopped) return;
      es = new EventSource(`/api/realtime${lastId ? `?lastEventId=${encodeURIComponent(lastId)}` : ""}`);
      es.onmessage = (m) => {
        if (m.lastEventId) lastId = m.lastEventId;
        try {
          handle(JSON.parse(m.data) as LiveEvent);
        } catch {}
      };
      es.onerror = () => {
        failures++;
        if (es?.readyState === EventSource.CLOSED) {
          // The server refused (signed out, or no stream): poll, and try again later.
          setStatus("fallback");
          retry();
        } else if (failures >= 3) {
          setStatus("fallback");
        } else {
          setStatus((s) => (s === "live" ? "connecting" : s));
        }
      };
    };

    connect();
    const onVisible = () => {
      // Phones freeze background tabs: catch up when the app comes back.
      if (document.visibilityState === "visible" && es?.readyState === EventSource.CLOSED) {
        failures = 0;
        connect();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      es?.close();
      if (retryTimer) clearTimeout(retryTimer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [scheduleRefresh]);

  const subscribe = useCallback((fn: (e: LiveEvent) => void) => {
    listeners.current.add(fn);
    return () => {
      listeners.current.delete(fn);
    };
  }, []);

  const value = useMemo(() => ({ status, subscribe }), [status, subscribe]);
  return (
    <RealtimeContext.Provider value={value}>
      {children}
      <span hidden data-testid="realtime-status" data-status={status} />
      <Toasts toasts={toasts} dismiss={dismiss} />
    </RealtimeContext.Provider>
  );
}

function Toasts({ toasts, dismiss }: { toasts: Toast[]; dismiss: (id: number) => void }) {
  // Phones: under the top bar. Desktop: over the bottom of the sidebar, clear of the inbox and the thread.
  return (
    <div className="pointer-events-none fixed inset-x-0 top-16 z-50 px-3 lg:inset-x-auto lg:top-auto lg:bottom-3 lg:left-2 lg:w-60 lg:px-0" role="region" aria-label="Notifications">
      <div aria-live="polite" className="flex flex-col items-center gap-2 lg:items-stretch">
        {toasts.map((t) => (
          <ToastCard key={t.id} toast={t} dismiss={dismiss} />
        ))}
      </div>
    </div>
  );
}

function ToastCard({ toast, dismiss }: { toast: Toast; dismiss: (id: number) => void }) {
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    if (paused) return;
    const t = setTimeout(() => dismiss(toast.id), 7000);
    return () => clearTimeout(t);
  }, [paused, toast.id, dismiss]);
  const edge = toast.tone === "warn" ? "border-l-warn" : toast.tone === "ok" ? "border-l-ok" : "border-l-brand";
  const content = (
    <>
      <Mascot size={40} mood={toast.mood} decorative />
      <span className="min-w-0 flex-1">
        <span className="block text-sm leading-snug font-semibold text-ink">{toast.title}</span>
        {toast.body ? <span className="block truncate text-xs text-ink-2">{toast.body}</span> : null}
      </span>
    </>
  );
  return (
    <div
      role="status"
      data-testid="toast"
      className={`toast-in pointer-events-auto flex w-full max-w-sm items-start gap-1 rounded-2xl border border-l-4 border-line ${edge} bg-panel p-2 shadow-xl shadow-black/10`}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={() => setPaused(false)}
    >
      {toast.href ? (
        <Link href={toast.href} onClick={() => dismiss(toast.id)} className="flex min-w-0 flex-1 items-center gap-2 rounded-xl p-1 hover:bg-panel-2">
          {content}
        </Link>
      ) : (
        <span className="flex min-w-0 flex-1 items-center gap-2 p-1">{content}</span>
      )}
      <button type="button" onClick={() => dismiss(toast.id)} className="grid h-7 w-7 shrink-0 place-items-center rounded-lg text-ink-3 hover:bg-panel-2 hover:text-ink" aria-label="Dismiss notification">
        ×
      </button>
    </div>
  );
}

/** "Seso is typing…" under a thread, while the agent works on a reply in this conversation. */
export function TypingIndicator({ conversationId, name = "Seso" }: { conversationId: string; name?: string }) {
  const { subscribe } = useRealtime();
  const [on, setOn] = useState(false);
  useEffect(() => {
    let safety: ReturnType<typeof setTimeout> | null = null;
    const off = subscribe((e) => {
      if (e.c !== conversationId) return;
      if (e.type === "typing") {
        setOn(e.on === true);
        if (safety) clearTimeout(safety);
        // Never stuck on: a reply takes seconds, not minutes.
        if (e.on === true) safety = setTimeout(() => setOn(false), 90_000);
      } else if (e.type === "message.created" && e.dir === "out") {
        setOn(false);
      }
    });
    return () => {
      off();
      if (safety) clearTimeout(safety);
    };
  }, [subscribe, conversationId]);
  return (
    <div aria-live="polite" className="min-h-0">
      {on ? (
        <div className="flex items-center gap-2 px-4 pb-2 text-xs text-ink-2" data-testid="typing">
          <Mascot size={28} mood="typing" decorative />
          <span>{name} is typing</span>
          <span className="flex gap-0.5" aria-hidden>
            <span className="typing-dot h-1.5 w-1.5 rounded-full bg-ai" />
            <span className="typing-dot h-1.5 w-1.5 rounded-full bg-ai" />
            <span className="typing-dot h-1.5 w-1.5 rounded-full bg-ai" />
          </span>
        </div>
      ) : null}
    </div>
  );
}
