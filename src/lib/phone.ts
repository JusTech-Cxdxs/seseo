/**
 * Phone numbers to E.164. Nigerian numbers are written many ways: 0803 123 4567, 803..., 234803...,
 * +234 (0) 803... All become +2348031234567. Other countries need their own + prefix.
 */
export function normalizePhone(input: string | null | undefined, defaultCountry = "NG"): string | null {
  if (!input) return null;
  let s = String(input).replace(/[^\d+]/g, "");
  if (!s) return null;
  if (s.startsWith("00")) s = "+" + s.slice(2);
  if (defaultCountry === "NG") {
    if (/^\+?2340\d{10}$/.test(s)) s = "+234" + s.replace(/^\+?2340/, "");
    else if (/^0\d{10}$/.test(s)) s = "+234" + s.slice(1);
    else if (/^[789]\d{9}$/.test(s)) s = "+234" + s;
    else if (/^234\d{10}$/.test(s)) s = "+" + s;
  }
  if (!s.startsWith("+")) s = "+" + s;
  return /^\+\d{8,15}$/.test(s) ? s : null;
}

/** WhatsApp ids are E.164 without the plus. */
export const waId = (e164: string) => e164.replace(/^\+/, "");

export function maskPhone(e164: string | null | undefined) {
  if (!e164) return "";
  return e164.length > 7 ? `${e164.slice(0, 5)}•••${e164.slice(-3)}` : "•••";
}
