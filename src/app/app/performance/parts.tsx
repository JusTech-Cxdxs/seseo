import Link from "next/link";
import type { Period, Table } from "@/lib/analytics";
import { formatMoney } from "@/lib/money";

export type Query = { period?: string; from?: string; to?: string; compare?: string; scope?: string };

/** The page's query string with some values changed (empty string or undefined removes one). */
export function href(base: string, q: Query, over: Partial<Query> = {}) {
  const merged = { ...q, ...over };
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(merged)) if (v) sp.set(k, v);
  if (merged.period !== "custom") {
    sp.delete("from");
    sp.delete("to");
  }
  const s = sp.toString();
  return s ? `${base}?${s}` : base;
}

export const shortDay = (d: string) => new Date(`${d}T12:00:00Z`).toLocaleDateString("en-NG", { day: "numeric", month: "short", timeZone: "UTC" });

/** A headline number with its change on the previous period (icon + words, never colour alone). */
export function Kpi({ label, value, cur, prev, upIsGood = true, insight, testId }: { label: string; value: React.ReactNode; cur?: number; prev?: number | null; upIsGood?: boolean; insight?: string; testId?: string }) {
  let delta: React.ReactNode = null;
  if (prev !== undefined && prev !== null && cur !== undefined) {
    if (!prev) delta = <span className="text-ink-3">no figure before</span>;
    else {
      const c = Math.round(((cur - prev) / Math.abs(prev)) * 100);
      const good = c === 0 ? null : (c > 0) === upIsGood;
      delta = (
        <span className={good === null ? "text-ink-3" : good ? "text-ok" : "text-bad"}>
          <span aria-hidden="true">{c > 0 ? "▲" : c < 0 ? "▼" : "■"}</span> {c > 0 ? "+" : ""}
          {c}% <span className="text-ink-3">vs previous</span>
        </span>
      );
    }
  }
  return (
    <div className="card flex h-full flex-col p-4" data-testid={testId}>
      <p className="text-xs font-semibold tracking-wide text-ink-3 uppercase">{label}</p>
      <p className="mt-1 font-display text-2xl font-extrabold break-words">{value}</p>
      {delta ? <p className="mt-0.5 text-xs font-semibold">{delta}</p> : null}
      {insight ? <p className="mt-2 text-xs leading-snug text-ink-2">{insight}</p> : null}
    </div>
  );
}

/** A chart or list with its one-line insight, and the numbers behind it a click away. */
export function Panel({ title, insight, children, table, currency, className = "" }: { title: string; insight?: string; children: React.ReactNode; table?: Table; currency: string; className?: string }) {
  return (
    <section className={`card min-w-0 p-4 sm:p-5 ${className}`} aria-label={title}>
      <h3 className="font-display text-base font-bold">{title}</h3>
      {insight ? <p className="mt-1 text-sm text-ink-2" data-testid="insight">{insight}</p> : null}
      <div className="mt-4">{children}</div>
      {table ? (
        <details className="mt-4 text-sm">
          <summary className="cursor-pointer text-xs font-semibold text-brand">See the numbers</summary>
          <div className="mt-2">
            <DataTable table={table} currency={currency} />
          </div>
        </details>
      ) : null}
    </section>
  );
}

export function cellText(kind: string, v: string | number | null | undefined, currency: string) {
  if (v === null || v === undefined || v === "") return "—";
  switch (kind) {
    case "money": return formatMoney(Number(v), currency, { compact: true });
    case "usd": return `US$${(Number(v) / 1_000_000).toFixed(2)}`;
    case "pct": return `${Number(v).toFixed(Number(v) % 1 ? 1 : 0)}%`;
    case "int": return Number(v).toLocaleString("en-NG");
    case "hours": return `${v} h`;
    case "minutes": return `${v} min`;
    default: return String(v);
  }
}

export function DataTable({ table, currency, limit }: { table: Table; currency: string; limit?: number }) {
  if (!table.rows.length) return <p className="text-sm text-ink-3">Nothing to show for this period.</p>;
  const rows = limit ? table.rows.slice(0, limit) : table.rows;
  return (
    <div className="max-w-full overflow-x-auto">
      <table className="table">
        <caption className="sr-only">{table.title}</caption>
        <thead>
          <tr>
            {table.columns.map((c) => (
              <th key={c.key} scope="col" className={c.kind === "text" ? "" : "text-right"}>{c.label}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              {table.columns.map((c) => (
                <td key={c.key} className={c.kind === "text" ? "" : "text-right tabular-nums whitespace-nowrap"}>{cellText(c.kind, r[c.key], currency)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function SectionHeader({ id, title, exportHref }: { id: string; title: string; exportHref: string }) {
  return (
    <div className="mb-3 flex flex-wrap items-end justify-between gap-2">
      <h2 id={`${id}-h`} className="font-display text-xl font-bold">{title}</h2>
      <a href={exportHref} className="btn-ghost px-3 py-1.5 text-xs" download>
        ⬇ CSV
      </a>
    </div>
  );
}

/** Date range first: presets as one segmented row, custom range behind it, then compare and scope. */
export function Filters({ q, period, multi, allActive, compare }: { q: Query; period: Period; multi: boolean; allActive: boolean; compare: boolean }) {
  const base = "/app/performance";
  const seg = (active: boolean) => `px-3 py-1.5 text-sm font-semibold rounded-lg ${active ? "bg-brand text-white" : "text-ink-2 hover:bg-panel-2"}`;
  return (
    <div className="card mb-6 flex flex-wrap items-center gap-x-4 gap-y-3 p-3" role="search" aria-label="Period and businesses">
      <nav className="flex flex-wrap gap-1" aria-label="Period">
        {(["7", "30", "90"] as const).map((d) => (
          <Link key={d} href={href(base, q, { period: d })} className={seg(period.preset === d)} aria-current={period.preset === d ? "page" : undefined}>
            {d} days
          </Link>
        ))}
      </nav>
      <form method="get" action={base} className="flex flex-wrap items-center gap-2">
        <input type="hidden" name="period" value="custom" />
        {q.scope ? <input type="hidden" name="scope" value={q.scope} /> : null}
        {q.compare ? <input type="hidden" name="compare" value={q.compare} /> : null}
        <label className="sr-only" htmlFor="pf-from">From</label>
        <input id="pf-from" name="from" type="date" defaultValue={period.from} className="input w-auto py-1.5" />
        <span className="text-ink-3" aria-hidden="true">–</span>
        <label className="sr-only" htmlFor="pf-to">To</label>
        <input id="pf-to" name="to" type="date" defaultValue={period.to} className="input w-auto py-1.5" />
        <button type="submit" className={`btn-ghost px-3 py-1.5 ${period.preset === "custom" ? "border-brand text-brand" : ""}`}>Custom</button>
      </form>
      <Link href={href(base, q, { compare: compare ? "0" : "" })} className="text-sm font-semibold text-ink-2 hover:text-ink" role="switch" aria-checked={compare}>
        <span aria-hidden="true">{compare ? "☑" : "☐"}</span> Compare with previous {period.days} days
      </Link>
      {multi ? (
        <nav className="flex gap-1 rounded-xl bg-panel-2 p-1 sm:ml-auto" aria-label="Businesses">
          <Link href={href(base, q, { scope: "" })} className={seg(!allActive)} aria-current={!allActive ? "page" : undefined}>
            This business
          </Link>
          <Link href={href(base, q, { scope: "all" })} className={seg(allActive)} aria-current={allActive ? "page" : undefined}>
            All my businesses
          </Link>
        </nav>
      ) : null}
    </div>
  );
}
