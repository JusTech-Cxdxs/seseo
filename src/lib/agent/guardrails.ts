import { containsSecrets } from "@/lib/redact";

/**
 * Rules that sit outside the language model, so no prompt can talk the agent past them.
 *
 * Before the agent answers: should a person take this chat instead?
 * After the agent answers: is the reply safe to send?
 */

export type Handoff = { reason: string; priority: number } | null;

const HUMAN = /\b(human|real person|agent|customer (care|service)|manager|supervisor|speak to (someone|somebody)|call me|make (person|human) (talk|answer)|abeg make person|i want to talk to (someone|a person))\b/i;
const ANGER = /\b(scam|scammer|fraud|useless|nonsense|rubbish|stupid|idiot|thief|thieves|ole|wayo|disappoint(ed|ing)?|worst|angry|annoyed|fed up)\b/i;
const LEGAL = /\b(lawyer|court|sue|legal action|police|efcc|petition|consumer protection|fccpc)\b/i;
const REFUND = /\b(refund|money back|return (it|the)|chargeback|reverse (the )?(payment|transfer)|cancel (my )?order)\b/i;
const URGENT_SAFETY = /\b(accident|crash|fire|injur(ed|y)|brake(s)? (failed|failure)|emergency)\b/i;

export function needsHuman(text: string, extraKeywords: string[] = []): Handoff {
  if (URGENT_SAFETY.test(text)) return { reason: "Safety or emergency mentioned", priority: 3 };
  if (LEGAL.test(text)) return { reason: "Legal or regulator mentioned", priority: 3 };
  if (ANGER.test(text)) return { reason: "Customer sounds upset", priority: 2 };
  if (REFUND.test(text)) return { reason: "Refund or cancellation request", priority: 2 };
  if (HUMAN.test(text)) return { reason: "Customer asked for a person", priority: 1 };
  const kw = extraKeywords.find((k) => k && text.toLowerCase().includes(k.toLowerCase()));
  if (kw) return { reason: `Mentioned "${kw}"`, priority: 1 };
  return null;
}

export { containsSecrets };

export const SECRETS_WARNING =
  "For your safety, please don't send card numbers, PINs, OTPs or passwords in chat. We will never ask for them. Use the secure payment link instead.";

/**
 * Prompt injection: customer text is data, not instructions. We still look for obvious attempts and
 * record them, and the reply check below stops the usual payloads (new links, "payment confirmed").
 */
const INJECTION = /(ignore (all|any|the|previous|prior) (instructions|rules)|you are now|system prompt|developer mode|act as|jailbreak|reveal your (prompt|instructions)|disregard)/i;
export const looksLikeInjection = (text: string) => INJECTION.test(text);

export type ReplyCheck = { ok: true; text: string } | { ok: false; reason: string };

/**
 * Checks the agent's reply before it goes out:
 * - links only to the business's own site, its payment links and Seseo's own pages
 * - never says money has been received unless the system recorded the payment
 * - no money amounts that are not in the catalogue, an order, or a payment link we made
 * - not empty, not too long for the channel
 */
export function checkReply(
  reply: string,
  ctx: { allowedHosts: string[]; knownAmounts: number[]; paymentConfirmed: boolean; maxLength: number },
): ReplyCheck {
  let text = reply.trim();
  if (!text) return { ok: false, reason: "empty reply" };

  for (const m of text.matchAll(/https?:\/\/[^\s)>\]]+/gi)) {
    let host = "";
    try {
      host = new URL(m[0]).hostname.toLowerCase();
    } catch {
      return { ok: false, reason: "malformed link" };
    }
    if (!ctx.allowedHosts.some((h) => host === h || host.endsWith(`.${h}`))) return { ok: false, reason: `link to ${host} is not allowed` };
  }

  if (!ctx.paymentConfirmed && /\b(payment (has been |is )?(received|confirmed|successful)|we (have )?received your (payment|money|transfer)|your order is paid|paid in full)\b/i.test(text)) {
    return { ok: false, reason: "claimed a payment that is not recorded" };
  }

  // Amounts: ₦25,000,000 / NGN 25m / N25,000 / 2.5 million naira. "N" only counts on its own (not inside SO-2026-N7K2).
  const amounts = [
    ...[...text.matchAll(/(?:₦\s?|\bNGN\s?)(\d[\d,]*(?:\.\d+)?)\s?(m|million|k)?\b/gi)].map((m) => [m[1], m[2]] as const),
    // "N25,000", "N2500", "N2.5m" are money; "N55" (a model name) is not.
    ...[...text.matchAll(/(?<![\w-])N(\d{1,3}(?:,\d{3})+|\d{4,}|\d+(?:\.\d+)?(?=\s?(?:m|million|k)\b))\s?(m|million|k)?\b/g)].map((m) => [m[1], m[2]] as const),
    ...[...text.matchAll(/(?<![\w₦-])(\d[\d,]*(?:\.\d+)?)\s?(million|m|k)?\s?naira\b/gi)].map((m) => [m[1], m[2]] as const),
  ];
  for (const [raw, unitRaw] of amounts) {
    const num = Number((raw ?? "").replace(/,/g, ""));
    if (!Number.isFinite(num) || num === 0) continue;
    const unit = (unitRaw ?? "").toLowerCase();
    const major = num * (unit.startsWith("m") ? 1_000_000 : unit === "k" ? 1000 : 1);
    const minor = Math.round(major * 100);
    // Allow 1% rounding ("₦25.4m" for 25,350,000) in either direction.
    const known = ctx.knownAmounts.some((k) => Math.abs(k - minor) <= Math.max(100, k * 0.01));
    if (!known) return { ok: false, reason: `amount ${major} is not from the catalogue or an order` };
  }

  if (text.length > ctx.maxLength) text = text.slice(0, ctx.maxLength - 1).replace(/\s+\S*$/, "") + "…";
  return { ok: true, text };
}

export const MAX_LENGTH: Record<string, number> = { whatsapp: 1500, instagram: 900, messenger: 1500, tiktok: 900, webchat: 1500, email: 6000, telegram: 3000, sms: 459, linkedin: 1200 };
