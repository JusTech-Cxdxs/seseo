/**
 * Removes things that must never sit in logs, analytics or prompts sent for evaluation:
 * card numbers, BVN/NIN, bank account numbers, passwords, OTPs, emails and phone numbers.
 */
const RULES: Array<[RegExp, string]> = [
  [/\b(?:\d[ -]?){13,19}\b/g, "[card]"],
  [/\b(bvn|nin)\D{0,12}\d{11}\b/gi, "$1 [id]"],
  [/\b\d{11}\b/g, "[number]"],
  [/\b(account(?: number| no\.?)?|acct)\D{0,12}\d{10}\b/gi, "$1 [account]"],
  [/\b(otp|pin|password|passcode|cvv)\b\D{0,12}\S+/gi, "$1 [hidden]"],
  [/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email]"],
  [/\+?\d[\d\s-]{8,}\d/g, "[phone]"],
];

export function redact(text: string): string {
  let out = text;
  for (const [re, rep] of RULES) out = out.replace(re, rep);
  return out;
}

/** True when a customer is sending payment credentials in chat; the agent tells them not to. */
export function containsSecrets(text: string) {
  return /\b(?:\d[ -]?){13,19}\b/.test(text) || /\b(cvv|pin|otp|password)\b\D{0,8}\d{3,}/i.test(text);
}
