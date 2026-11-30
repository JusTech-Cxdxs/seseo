import Link from "next/link";
import { formatMoney } from "@/lib/money";

export const CHANNEL_META: Record<string, { label: string; color: string; short: string }> = {
  whatsapp: { label: "WhatsApp", color: "#16a34a", short: "WA" },
  instagram: { label: "Instagram", color: "#db2777", short: "IG" },
  messenger: { label: "Facebook", color: "#2563eb", short: "FB" },
  tiktok: { label: "TikTok", color: "#111827", short: "TT" },
  linkedin: { label: "LinkedIn", color: "#0a66c2", short: "IN" },
  email: { label: "Email", color: "#64748b", short: "@" },
  webchat: { label: "Website", color: "#7c3aed", short: "WEB" },
  telegram: { label: "Telegram", color: "#0ea5e9", short: "TG" },
  sms: { label: "SMS", color: "#475569", short: "SMS" },
};

export function ChannelBadge({ kind, withLabel = false }: { kind: string; withLabel?: boolean }) {
  const m = CHANNEL_META[kind] ?? { label: kind, color: "#64748b", short: kind.slice(0, 2).toUpperCase() };
  return (
    <span className="chip text-white" style={{ background: m.color }} title={m.label}>
      {withLabel ? m.label : m.short}
    </span>
  );
}

export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: string; actions?: React.ReactNode }) {
  return (
    <header className="mb-6 flex flex-wrap items-end justify-between gap-4">
      <div>
        <h1 className="text-2xl font-extrabold">{title}</h1>
        {subtitle ? <p className="mt-1 text-sm text-ink-2">{subtitle}</p> : null}
      </div>
      {actions ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
    </header>
  );
}

export function Stat({ label, value, hint, tone = "default", href }: { label: string; value: React.ReactNode; hint?: React.ReactNode; tone?: "default" | "ok" | "warn" | "bad" | "brand"; href?: string }) {
  const tones = { default: "", ok: "text-ok", warn: "text-warn", bad: "text-bad", brand: "text-brand" };
  const body = (
    <div className="card h-full p-4">
      <p className="text-xs font-semibold tracking-wide text-ink-3 uppercase">{label}</p>
      <p className={`mt-1 font-display text-2xl font-extrabold ${tones[tone]}`}>{value}</p>
      {hint ? <p className="mt-1 text-xs text-ink-2">{hint}</p> : null}
    </div>
  );
  return href ? (
    <Link href={href} className="block transition hover:-translate-y-0.5">
      {body}
    </Link>
  ) : (
    body
  );
}

export function Money({ v, currency = "NGN", compact }: { v: number; currency?: string; compact?: boolean }) {
  return <span className="tabular-nums">{formatMoney(v, currency, { compact })}</span>;
}

const STATUS_TONE: Record<string, string> = {
  open: "bg-brand-soft text-brand",
  waiting_customer: "bg-panel-2 text-ink-2",
  needs_human: "bg-warn-soft text-warn",
  closed: "bg-panel-2 text-ink-3",
  snoozed: "bg-panel-2 text-ink-3",
  pending: "bg-warn-soft text-warn",
  part_paid: "bg-brand-soft text-brand",
  paid: "bg-ok-soft text-ok",
  cancelled: "bg-panel-2 text-ink-3",
  link_sent: "bg-brand-soft text-brand",
  pending_review: "bg-warn-soft text-warn",
  failed: "bg-bad-soft text-bad",
  confirmed: "bg-ok-soft text-ok",
  requested: "bg-warn-soft text-warn",
  completed: "bg-ok-soft text-ok",
  no_show: "bg-bad-soft text-bad",
  sent: "bg-ok-soft text-ok",
  skipped: "bg-panel-2 text-ink-3",
  scheduled: "bg-brand-soft text-brand",
  published: "bg-ok-soft text-ok",
  draft: "bg-panel-2 text-ink-2",
  active: "bg-ok-soft text-ok",
  awaiting_approval: "bg-warn-soft text-warn",
  reminder_sent: "bg-ai-soft text-ai",
  paused: "bg-warn-soft text-warn",
  error: "bg-bad-soft text-bad",
  ended: "bg-panel-2 text-ink-3",
  ready: "bg-ok-soft text-ok",
};

export function Status({ s }: { s: string }) {
  return <span className={`chip ${STATUS_TONE[s] ?? "bg-panel-2 text-ink-2"}`}>{s.replace(/_/g, " ")}</span>;
}

export function Empty({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <div className="card flex flex-col items-center justify-center p-10 text-center">
      <p className="font-display text-lg font-bold">{title}</p>
      {children ? <div className="mt-2 max-w-md text-sm text-ink-2">{children}</div> : null}
    </div>
  );
}

export function timeAgo(d: Date | string | null | undefined) {
  if (!d) return "";
  const s = (Date.now() - new Date(d).getTime()) / 1000;
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 7 * 86400) return `${Math.floor(s / 86400)}d`;
  return new Date(d).toLocaleDateString("en-NG", { day: "numeric", month: "short" });
}
