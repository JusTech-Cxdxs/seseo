import { createHmac } from "node:crypto";
import { safeEqual } from "@/lib/channels/signature";
import { env } from "@/lib/env";

/**
 * Receipt links: /r/<payment reference>?t=<token>. The page is public so customers can open it from WhatsApp
 * without signing in; the token is an HMAC of the reference with the server secret, so receipts cannot be
 * found by guessing references.
 */
export function receiptToken(reference: string) {
  return createHmac("sha256", env.authSecret).update(`receipt:v1:${reference}`).digest("base64url").slice(0, 32);
}

export function receiptUrl(reference: string) {
  return `${env.appUrl}/r/${encodeURIComponent(reference)}?t=${receiptToken(reference)}`;
}

export function receiptTokenOk(reference: string, token: string | undefined | null) {
  return !!token && safeEqual(token, receiptToken(reference));
}
