import { createHmac, timingSafeEqual } from "node:crypto";

/** Constant-time comparison of two strings (hex or base64), false on any length mismatch. */
export function safeEqual(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function hmacHex(algo: "sha256" | "sha512", secret: string, body: string | Buffer) {
  return createHmac(algo, secret).update(body).digest("hex");
}

/** Meta (WhatsApp, Instagram, Messenger): X-Hub-Signature-256: sha256=<hex of HMAC-SHA256(app secret, raw body)>. */
export function verifyMeta(raw: string | Buffer, header: string | null, appSecret: string) {
  if (!header || !appSecret || !header.startsWith("sha256=")) return false;
  return safeEqual(header.slice(7), hmacHex("sha256", appSecret, raw));
}

/** Paystack: x-paystack-signature = hex HMAC-SHA512(secret key, raw body). */
export function verifyPaystack(raw: string | Buffer, header: string | null, secretKey: string) {
  if (!header || !secretKey) return false;
  return safeEqual(header, hmacHex("sha512", secretKey, raw));
}

/** Flutterwave: verif-hash header equals the secret hash set on the dashboard. */
export function verifyFlutterwave(header: string | null, secretHash: string) {
  if (!header || !secretHash) return false;
  return safeEqual(header, secretHash);
}

/** TikTok: TikTok-Signature: t=<unix>,s=<hex HMAC-SHA256(client secret, `${t}.${body}`)>; rejects old timestamps. */
export function verifyTikTok(raw: string, header: string | null, clientSecret: string, nowSec = Math.floor(Date.now() / 1000)) {
  if (!header || !clientSecret) return false;
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=") as [string, string]));
  const t = Number(parts.t);
  if (!t || !parts.s || Math.abs(nowSec - t) > 300) return false;
  return safeEqual(parts.s, hmacHex("sha256", clientSecret, `${t}.${raw}`));
}

/** Seseo's own outbound webhooks, so receivers can check them: Seseo-Signature: t=<unix>,v1=<hex>. */
export function signSeseo(body: string, secret: string, t = Math.floor(Date.now() / 1000)) {
  return `t=${t},v1=${hmacHex("sha256", secret, `${t}.${body}`)}`;
}

export function verifySeseo(body: string, header: string | null, secret: string, nowSec = Math.floor(Date.now() / 1000)) {
  if (!header) return false;
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=") as [string, string]));
  const t = Number(parts.t);
  if (!t || !parts.v1 || Math.abs(nowSec - t) > 300) return false;
  return safeEqual(parts.v1, hmacHex("sha256", secret, `${t}.${body}`));
}
