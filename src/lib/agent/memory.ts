/**
 * What the agent may remember about a customer, and the deterministic extractor that runs on every
 * message (the language model adds more through the remember_fact tool, through the same filter).
 *
 * Never stored (NDPA 2023 sensitive personal data): health, religion, ethnicity or tribe, politics,
 * sex life, biometrics, criminal records, and any password, PIN, card or account number.
 */
const SENSITIVE = /\b(hiv|aids|cancer|diabet|pregnan|disab|illness|sick|religion|christian|muslim|church|mosque|tribe|ethnic|igbo man|yoruba man|hausa man|party member|apc|pdp|labour party|gay|lesbian|sexual|criminal|convict|bvn|nin\b|password|pin\b|otp|cvv|card number)/i;

export type Fact = { kind: string; label: string; value: string; confidence: number };

export function allowedFact(f: { label: string; value: string }) {
  if (!f.label.trim() || !f.value.trim()) return false;
  if (f.label.length > 60 || f.value.length > 300) return false;
  return !SENSITIVE.test(`${f.label} ${f.value}`);
}

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const monthIndex = (m: string) => MONTHS.findIndex((x) => x.startsWith(m.toLowerCase().slice(0, 3)));

/** "my birthday is 14th March", "born on 03/14", "birthday na 5 June" → "1900-03-14" (year unknown). */
export function parseBirthday(text: string): string | null {
  if (!/\b(birthday|born|b'?day|bday|date of birth|dob)\b/i.test(text)) return null;
  let m = text.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?([a-z]{3,9})\b(?:,?\s*(\d{4}))?/i);
  if (m && monthIndex(m[2]) >= 0) return iso(m[3] ? Number(m[3]) : 1900, monthIndex(m[2]) + 1, Number(m[1]));
  m = text.match(/\b([a-z]{3,9})\s+(\d{1,2})(?:st|nd|rd|th)?\b(?:,?\s*(\d{4}))?/i);
  if (m && monthIndex(m[1]) >= 0) return iso(m[3] ? Number(m[3]) : 1900, monthIndex(m[1]) + 1, Number(m[2]));
  m = text.match(/\b(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{2,4}))?\b/);
  if (m) {
    const y = m[3] ? (m[3].length === 2 ? 1900 + Number(m[3]) + (Number(m[3]) < 30 ? 100 : 0) : Number(m[3])) : 1900;
    return iso(y, Number(m[2]), Number(m[1])); // day/month, as written in Nigeria
  }
  return null;
}

function iso(y: number, mo: number, d: number) {
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCMonth() !== mo - 1) return null;
  return dt.toISOString().slice(0, 10);
}

export function extractFacts(text: string): { facts: Fact[]; profile: { name?: string; email?: string; phone?: string; birthday?: string; city?: string } } {
  const facts: Fact[] = [];
  const profile: { name?: string; email?: string; phone?: string; birthday?: string; city?: string } = {};

  const phone = text.match(/(?:\+?234|0)[789][01]\d[\s-]?\d{3}[\s-]?\d{4}\b/);
  if (phone) profile.phone = phone[0];

  const name = after(text, /\b(?:my name is|i am called|i'm called|call me|na me be|this is)\s+/i, /^([A-Z][a-zA-Z'-]+(?:\s+[A-Z][a-zA-Z'-]+)?)/);
  if (name) profile.name = name;

  const email = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  if (email) profile.email = email[0].toLowerCase();

  const bday = parseBirthday(text);
  if (bday) {
    profile.birthday = bday;
    facts.push({ kind: "date", label: "Birthday", value: bday.startsWith("1900") ? bday.slice(5) : bday, confidence: 90 });
  }

  const city = after(text, /\b(?:i(?:'m| am) (?:in|from|based in)|i dey|i live in|located in)\s+/i, /^([A-Z][a-zA-Z]+(?:\s[A-Z][a-zA-Z]+)?)/);
  if (city) profile.city = city;

  const budget = text.match(/\bbudget\b[^\d₦]{0,15}((?:₦|n)?\s?[\d,.]+\s?(?:m|million|k)?)/i);
  if (budget) facts.push({ kind: "budget", label: "Budget", value: budget[1].trim(), confidence: 85 });

  const colour = text.match(/\b(?:i (?:like|love|prefer|want)(?: the)?|in)\s+(white|black|red|blue|silver|grey|gray|green|gold|brown|yellow)\b/i);
  if (colour) facts.push({ kind: "preference", label: "Colour preference", value: colour[1].toLowerCase(), confidence: 70 });

  const fleet = text.match(/\b(\d{1,4})\s+(?:trucks|vehicles|cars|buses|units)\b/i);
  if (fleet && Number(fleet[1]) >= 2) facts.push({ kind: "intent", label: "Quantity interested", value: fleet[1], confidence: 75 });

  const payday = text.match(/\b(after (?:payday|salary|month end|end of (?:the )?month)|when (?:i|dem) pay (?:me|salary))\b/i);
  if (payday) facts.push({ kind: "intent", label: "Buying timing", value: payday[1], confidence: 70 });

  const company = after(text, /\b(?:my company is|our company is|i work (?:at|with|for)|we are)\s+/i, /^([A-Z][\w&.-]+(?:\s[A-Z][\w&.-]+){0,3})/);
  if (company) facts.push({ kind: "business", label: "Company", value: company, confidence: 70 });

  return { facts: facts.filter(allowedFact), profile };
}

/** Case-insensitive lead-in ("My name is"), then a case-sensitive capture (the capitalised name). */
function after(text: string, lead: RegExp, capture: RegExp) {
  const m = lead.exec(text);
  if (!m) return null;
  return capture.exec(text.slice(m.index + m[0].length))?.[1] ?? null;
}
