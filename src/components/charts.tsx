/**
 * Small inline-SVG charts for the dashboard. No chart library: server-rendered SVG, colours from the
 * --viz-* tokens in globals.css (validated for colour-blind separation on the light and dark panels),
 * native tooltips through <title>, and every chart has a title and description for screen readers.
 * Each chart on the Performance page sits next to a table with the same numbers, so nothing is gated on
 * hover or on colour.
 *
 * Marks follow one spec: columns at most 24px wide with a rounded top and a square base, 2px lines,
 * 1px recessive gridlines, a 2px panel-coloured gap between touching segments.
 */

export const SERIES = ["var(--viz-1)", "var(--viz-2)", "var(--viz-3)", "var(--viz-4)", "var(--viz-5)", "var(--viz-6)"] as const;
const ORDINAL = ["var(--viz-seq-1)", "var(--viz-seq-2)", "var(--viz-seq-3)", "var(--viz-seq-4)"];

/** The smallest "nice" axis top at or above v (2, 4, 6, 8, 10, 20, 40...), so the half-way tick is round too. */
export function niceMax(v: number) {
  if (v <= 2) return 2;
  const p = 10 ** Math.floor(Math.log10(v));
  for (const m of [1, 2, 4, 6, 8, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}

type Fmt = (v: number) => string;
const plain: Fmt = (v) => v.toLocaleString("en-NG");

function Frame({ id, title, desc, children, legend, className = "" }: { id: string; title: string; desc: string; children: React.ReactNode; legend?: React.ReactNode; className?: string }) {
  return (
    <figure className={`viz m-0 ${className}`} aria-labelledby={`${id}-cap`}>
      <figcaption id={`${id}-cap`} className="sr-only">
        {title}. {desc}
      </figcaption>
      {children}
      {legend ? <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-ink-2">{legend}</div> : null}
    </figure>
  );
}

export function LegendKey({ color, label, line = false }: { color: string; label: string; line?: boolean }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <svg width="14" height="10" aria-hidden="true" className="shrink-0">
        {line ? <line x1="0" x2="14" y1="5" y2="5" stroke={color} strokeWidth="2" strokeLinecap="round" /> : <rect width="10" height="10" rx="2" fill={color} />}
      </svg>
      {label}
    </span>
  );
}

const H = 180;

function YAxis({ max, fmt }: { max: number; fmt: Fmt }) {
  return (
    <div className="pointer-events-none absolute inset-y-0 left-0 w-12 text-right text-[11px] text-ink-3 tabular-nums" aria-hidden="true">
      {[1, 0.5, 0].map((f) => (
        <span key={f} className="absolute right-2 -translate-y-1/2" style={{ top: `${(1 - f) * H}px` }}>
          {fmt(max * f)}
        </span>
      ))}
    </div>
  );
}

function Grid() {
  return (
    <g aria-hidden="true">
      {[0, 0.5].map((f) => (
        <line key={f} x1="0" x2="100%" y1={f * H + 0.5} y2={f * H + 0.5} stroke="var(--viz-grid)" strokeWidth="1" />
      ))}
      <line x1="0" x2="100%" y1={H - 0.5} y2={H - 0.5} stroke="var(--viz-axis)" strokeWidth="1" />
    </g>
  );
}

function XLabels({ labels }: { labels: string[] }) {
  if (!labels.length) return null;
  const picks = labels.length <= 2 ? labels : [labels[0], labels[Math.floor((labels.length - 1) / 2)], labels.at(-1)!];
  return (
    <div className="mt-1 flex justify-between pl-12 text-[11px] text-ink-3 tabular-nums" aria-hidden="true">
      {picks.map((l, i) => (
        <span key={`${l}-${i}`}>{l}</span>
      ))}
    </div>
  );
}

/** Daily columns, optionally with the previous period as a thin line on the same scale. */
export function ColumnChart({
  id,
  title,
  desc,
  data,
  prev,
  fmt = plain,
  axisFmt,
  name = "This period",
  prevName = "Previous period",
}: {
  id: string;
  title: string;
  desc: string;
  data: Array<{ label: string; value: number; tip?: string }>;
  prev?: number[] | null;
  fmt?: Fmt;
  axisFmt?: Fmt;
  name?: string;
  prevName?: string;
}) {
  const n = Math.max(1, data.length);
  const max = niceMax(Math.max(...data.map((d) => d.value), ...(prev ?? []), 0));
  const y = (v: number) => (v / max) * H;
  return (
    <Frame
      id={id}
      title={title}
      desc={desc}
      legend={prev ? (<><LegendKey color="var(--viz-1)" label={name} /><LegendKey color="var(--viz-prev)" label={prevName} line /></>) : undefined}
    >
      <div className="relative pl-12">
        <YAxis max={max} fmt={axisFmt ?? fmt} />
        <svg width="100%" height={H} role="img" aria-labelledby={`${id}-t ${id}-d`} className="block overflow-visible">
          <title id={`${id}-t`}>{title}</title>
          <desc id={`${id}-d`}>{desc}</desc>
          <Grid />
          {data.map((d, i) => {
            const h = y(d.value);
            return (
              <svg key={d.label} x={`${(i / n) * 100}%`} width={`${100 / n}%`} height={H} className="viz-hit overflow-visible">
                <title>{d.tip ?? `${d.label}: ${fmt(d.value)}${prev ? ` (previous period ${fmt(prev[i] ?? 0)})` : ""}`}</title>
                <rect width="100%" height={H} fill="transparent" />
                {h > 0 ? (
                  <>
                    <rect className="viz-col" x="15%" width="70%" y={H - h} height={h} rx={Math.min(4, h / 2)} fill="var(--viz-1)" />
                    <rect className="viz-col" x="15%" width="70%" y={H - Math.min(4, h)} height={Math.min(4, h)} fill="var(--viz-1)" />
                  </>
                ) : null}
              </svg>
            );
          })}
          {prev && prev.length ? (
            <svg viewBox={`0 0 ${n} ${H}`} preserveAspectRatio="none" width="100%" height={H} className="pointer-events-none overflow-visible" aria-hidden="true">
              <polyline
                points={prev.slice(0, n).map((v, i) => `${i + 0.5},${H - y(v)}`).join(" ")}
                fill="none"
                stroke="var(--viz-prev)"
                strokeWidth="2"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            </svg>
          ) : null}
        </svg>
      </div>
      <XLabels labels={data.map((d) => d.label)} />
    </Frame>
  );
}

/** A few series over the same days, on one scale (e.g. orders created vs paid). */
export function LineChart({ id, title, desc, labels, series, fmt = plain }: { id: string; title: string; desc: string; labels: string[]; series: Array<{ name: string; values: number[] }>; fmt?: Fmt }) {
  const n = Math.max(1, labels.length);
  const max = niceMax(Math.max(0, ...series.flatMap((s) => s.values)));
  const y = (v: number) => H - (v / max) * H;
  return (
    <Frame id={id} title={title} desc={desc} legend={series.map((s, i) => <LegendKey key={s.name} color={SERIES[i]} label={s.name} line />)}>
      <div className="relative pl-12">
        <YAxis max={max} fmt={fmt} />
        <svg width="100%" height={H} role="img" aria-labelledby={`${id}-t ${id}-d`} className="block overflow-visible">
          <title id={`${id}-t`}>{title}</title>
          <desc id={`${id}-d`}>{desc}</desc>
          <Grid />
          <svg viewBox={`0 0 ${n} ${H}`} preserveAspectRatio="none" width="100%" height={H} className="pointer-events-none overflow-visible" aria-hidden="true">
            {series.map((s, i) => (
              <polyline
                key={s.name}
                points={s.values.map((v, j) => `${j + 0.5},${y(v)}`).join(" ")}
                fill="none"
                stroke={SERIES[i]}
                strokeWidth="2"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            ))}
          </svg>
          {labels.map((l, i) => (
            <svg key={l} x={`${(i / n) * 100}%`} width={`${100 / n}%`} height={H} className="viz-hit">
              <title>{`${l}: ${series.map((s) => `${s.name} ${fmt(s.values[i] ?? 0)}`).join(", ")}`}</title>
              <rect width="100%" height={H} fill="transparent" />
              <line className="viz-cross" x1="50%" x2="50%" y1="0" y2={H} stroke="var(--viz-axis)" strokeWidth="1" />
            </svg>
          ))}
        </svg>
      </div>
      <XLabels labels={labels} />
    </Frame>
  );
}

/** Horizontal bars, one per category, with the value at the end of the label line. */
export function BarList({
  id,
  title,
  desc,
  items,
  color = "var(--viz-1)",
  ordinal = false,
  max,
}: {
  id: string;
  title: string;
  desc: string;
  items: Array<{ label: string; value: number; display?: string; note?: string; color?: string }>;
  color?: string;
  ordinal?: boolean;
  max?: number;
}) {
  const top = max ?? Math.max(0, ...items.map((i) => i.value));
  if (!items.length) return <p className="text-sm text-ink-3">Nothing to show for this period.</p>;
  return (
    <Frame id={id} title={title} desc={desc}>
      <ul className="space-y-2.5" role="list">
        {items.map((it, i) => {
          const w = top > 0 ? Math.max(it.value > 0 ? 1 : 0, (it.value / top) * 100) : 0;
          const fill = it.color ?? (ordinal ? ORDINAL[Math.min(i, ORDINAL.length - 1)] : color);
          return (
            <li key={`${it.label}-${i}`}>
              <div className="flex items-baseline justify-between gap-3 text-sm">
                <span className="min-w-0 truncate text-ink">{it.label}</span>
                <span className="shrink-0 font-semibold tabular-nums">
                  {it.display ?? it.value.toLocaleString("en-NG")}
                  {it.note ? <span className="ml-1 font-normal text-ink-3">{it.note}</span> : null}
                </span>
              </div>
              <svg width="100%" height="10" className="mt-1 block" role="img" aria-label={`${it.label}: ${it.display ?? it.value}`}>
                <title>{`${it.label}: ${it.display ?? it.value}${it.note ? ` ${it.note}` : ""}`}</title>
                <rect width="100%" height="10" rx="4" fill="var(--viz-track)" />
                {w > 0 ? (
                  <>
                    <rect width={`${w}%`} height="10" rx="4" fill={fill} />
                    <rect width={`${Math.min(w, 2)}%`} height="10" fill={fill} />
                  </>
                ) : null}
              </svg>
            </li>
          );
        })}
      </ul>
    </Frame>
  );
}

/** Two measures per category on the same 0–100% scale, e.g. share of chats vs share of money. */
export function PairBars({ id, title, desc, items, names }: { id: string; title: string; desc: string; items: Array<{ label: string; a: number; b: number }>; names: [string, string] }) {
  if (!items.length) return <p className="text-sm text-ink-3">Nothing to show for this period.</p>;
  const top = Math.max(1, ...items.flatMap((i) => [i.a, i.b]));
  return (
    <Frame id={id} title={title} desc={desc} legend={<><LegendKey color={SERIES[0]} label={names[0]} /><LegendKey color={SERIES[1]} label={names[1]} /></>}>
      <ul className="space-y-3" role="list">
        {items.map((it) => (
          <li key={it.label}>
            <div className="flex items-baseline justify-between gap-3 text-sm">
              <span className="truncate">{it.label}</span>
              <span className="shrink-0 text-xs text-ink-2 tabular-nums">
                {Math.round(it.a)}% · {Math.round(it.b)}%
              </span>
            </div>
            {[it.a, it.b].map((v, k) => (
              <svg key={k} width="100%" height="8" className="mt-1 block" role="img" aria-label={`${it.label}, ${names[k]}: ${Math.round(v)}%`}>
                <title>{`${it.label}: ${names[k]} ${Math.round(v)}%`}</title>
                {v > 0 ? (
                  <>
                    <rect width={`${(v / top) * 100}%`} height="8" rx="4" fill={SERIES[k]} />
                    <rect width={`${Math.min((v / top) * 100, 2)}%`} height="8" fill={SERIES[k]} />
                  </>
                ) : (
                  <rect width="2" height="8" fill="var(--viz-track)" />
                )}
              </svg>
            ))}
          </li>
        ))}
      </ul>
    </Frame>
  );
}

/** One bar split into parts that add up to a whole (agent vs people, new vs returning, consent). */
export function SplitBar({ id, title, desc, parts }: { id: string; title: string; desc: string; parts: Array<{ label: string; value: number; display?: string }> }) {
  const total = parts.reduce((t, p) => t + p.value, 0);
  let x = 0;
  return (
    <Frame
      id={id}
      title={title}
      desc={desc}
      legend={parts.map((p, i) => (
        <span key={p.label} className="inline-flex items-center gap-1">
          <LegendKey color={SERIES[i]} label={p.label} />
          <span className="font-semibold text-ink tabular-nums">{p.display ?? p.value.toLocaleString("en-NG")}</span>
          {total ? <span className="text-ink-3">({Math.round((p.value / total) * 100)}%)</span> : null}
        </span>
      ))}
    >
      <svg width="100%" height="16" role="img" aria-labelledby={`${id}-t ${id}-d`} className="block">
        <title id={`${id}-t`}>{title}</title>
        <desc id={`${id}-d`}>{desc}</desc>
        <clipPath id={`${id}-clip`}>
          <rect width="100%" height="16" rx="4" />
        </clipPath>
        <rect width="100%" height="16" rx="4" fill="var(--viz-track)" />
        <g clipPath={`url(#${id}-clip)`}>
        {total
          ? parts.map((p, i) => {
              const w = (p.value / total) * 100;
              const el = w > 0 ? (
                <g key={p.label}>
                  <title>{`${p.label}: ${p.display ?? p.value} (${Math.round(w)}%)`}</title>
                  <rect x={`${x}%`} width={`${w}%`} height="16" fill={SERIES[i]} stroke="var(--panel)" strokeWidth="2" />
                </g>
              ) : null;
              x += w;
              return el;
            })
          : null}
        </g>
      </svg>
    </Frame>
  );
}
