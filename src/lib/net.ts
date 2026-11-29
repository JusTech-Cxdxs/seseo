import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/**
 * Outbound webhooks go to addresses customers type in. Without this check, someone could point one at
 * the cloud metadata service or an internal database (SSRF). Only public HTTPS addresses are allowed
 * (plain HTTP to localhost is allowed in development for testing receivers).
 */
export function privateAddress(ip: string): boolean {
  if (isIP(ip) === 6) {
    const v = ip.toLowerCase();
    if (v === "::1" || v === "::" || v.startsWith("fc") || v.startsWith("fd") || v.startsWith("fe80")) return true;
    const m = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    return m ? privateAddress(m[1]) : false;
  }
  const [a, b] = ip.split(".").map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

export async function checkWebhookUrl(raw: string, opts: { allowLocal?: boolean } = {}): Promise<string | null> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return "That is not a valid address.";
  }
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
  if (opts.allowLocal && local) return null;
  if (u.protocol !== "https:") return "Use an https:// address.";
  if (u.username || u.password) return "Don't put a user name or password in the address.";
  try {
    const addrs = isIP(u.hostname) ? [{ address: u.hostname }] : await lookup(u.hostname, { all: true });
    if (addrs.some((x) => privateAddress(x.address))) return "That address points to a private network.";
  } catch {
    return "That address could not be found.";
  }
  return null;
}
