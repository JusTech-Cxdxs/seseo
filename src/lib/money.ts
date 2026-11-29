/** Money is kept in minor units (kobo, cents) as integers. These helpers convert for display and input. */

const SYMBOL: Record<string, string> = { NGN: "₦", GHS: "GH₵", KES: "KSh", ZAR: "R", USD: "$", GBP: "£", EUR: "€" };

export function formatMoney(minor: number, currency = "NGN", opts: { compact?: boolean } = {}) {
  const major = minor / 100;
  const sym = SYMBOL[currency] ?? `${currency} `;
  if (opts.compact && Math.abs(major) >= 1_000_000) {
    const v = major / 1_000_000;
    return `${sym}${v.toFixed(v >= 100 ? 0 : 1).replace(/\.0$/, "")}m`;
  }
  if (opts.compact && Math.abs(major) >= 10_000) return `${sym}${Math.round(major / 1000)}k`;
  return `${sym}${major.toLocaleString("en-NG", { minimumFractionDigits: major % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;
}

/** "₦25,000,000", "25m", "2.5 million", "25000" → minor units. Returns null when it isn't a number. */
export function parseMoney(input: string | number): number | null {
  if (typeof input === "number") return Number.isFinite(input) && input >= 0 ? Math.round(input * 100) : null;
  let s = input.toLowerCase().replace(/[₦,\s]|ngn|naira/g, "");
  let mult = 1;
  if (/(m|million|mil)$/.test(s)) {
    mult = 1_000_000;
    s = s.replace(/(million|mil|m)$/, "");
  } else if (/(k|thousand)$/.test(s)) {
    mult = 1000;
    s = s.replace(/(thousand|k)$/, "");
  } else if (/(b|billion)$/.test(s)) {
    mult = 1_000_000_000;
    s = s.replace(/(billion|b)$/, "");
  }
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  return Math.round(Number(s) * mult * 100);
}

/** Split a total into n instalments; the first carries any remainder so the sum is exact. */
export function instalments(total: number, n: number, start: Date, deposit = 0) {
  const rest = total - deposit;
  const each = Math.floor(rest / n);
  const first = rest - each * (n - 1);
  const out: Array<{ due: string; amount: number }> = [];
  if (deposit > 0) out.push({ due: start.toISOString().slice(0, 10), amount: deposit });
  for (let i = 0; i < n; i++) {
    const d = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + i + (deposit > 0 ? 1 : 0), start.getUTCDate()));
    out.push({ due: d.toISOString().slice(0, 10), amount: i === 0 ? first : each });
  }
  return out;
}
