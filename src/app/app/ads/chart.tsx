/**
 * A small daily bar chart in plain SVG (no chart library). One measure per chart; each bar has a hover
 * title with its exact value, and the page shows the same figures in a table.
 */
export function DailyBars({
  days,
  values,
  format,
  label,
  color = "var(--brand)",
  height = 140,
  testId,
}: {
  days: string[];
  values: number[];
  format: (v: number) => string;
  label: string;
  color?: string;
  height?: number;
  testId?: string;
}) {
  const W = 640;
  const H = height;
  const pad = { l: 8, r: 8, t: 18, b: 22 };
  const max = Math.max(0, ...values);
  const n = Math.max(1, days.length);
  const slot = (W - pad.l - pad.r) / n;
  const bw = Math.max(2, Math.min(28, slot - 2)); // 2px surface gap between bars
  const y = (v: number) => (max ? ((H - pad.t - pad.b) * v) / max : 0);
  const base = H - pad.b;
  const tick = Math.max(1, Math.ceil(n / 7));
  return (
    <figure className="min-w-0" data-testid={testId}>
      <figcaption className="mb-1 text-xs font-semibold text-ink-2">{label}</figcaption>
      <svg viewBox={`0 0 ${W} ${H}`} className="h-auto w-full" role="img" aria-label={`${label} per day`}>
        <line x1={pad.l} x2={W - pad.r} y1={base} y2={base} stroke="var(--line)" strokeWidth={1} />
        <line x1={pad.l} x2={W - pad.r} y1={pad.t} y2={pad.t} stroke="var(--line)" strokeWidth={1} strokeDasharray="2 4" />
        {max > 0 ? (
          <text x={W - pad.r} y={pad.t - 5} textAnchor="end" fontSize={10} fill="var(--ink-3)">
            {format(max)}
          </text>
        ) : null}
        {values.map((v, i) => {
          const h = y(v);
          const x = pad.l + i * slot + (slot - bw) / 2;
          const r = Math.min(4, bw / 2, h);
          // Rounded top, square at the baseline.
          const d = h <= 0 ? "" : `M${x},${base} V${base - h + r} Q${x},${base - h} ${x + r},${base - h} H${x + bw - r} Q${x + bw},${base - h} ${x + bw},${base - h + r} V${base} Z`;
          return (
            <g key={days[i]}>
              <rect x={pad.l + i * slot} y={pad.t} width={slot} height={base - pad.t} fill="transparent">
                <title>{`${days[i]}: ${format(v)}`}</title>
              </rect>
              {d ? (
                <path d={d} fill={color} pointerEvents="none" />
              ) : (
                <line x1={x} x2={x + bw} y1={base - 0.5} y2={base - 0.5} stroke="var(--ink-3)" strokeOpacity={0.3} pointerEvents="none" />
              )}
              {i % tick === 0 ? (
                <text x={pad.l + i * slot + slot / 2} y={H - 6} textAnchor="middle" fontSize={10} fill="var(--ink-3)">
                  {days[i].slice(8)}/{days[i].slice(5, 7)}
                </text>
              ) : null}
            </g>
          );
        })}
      </svg>
    </figure>
  );
}
