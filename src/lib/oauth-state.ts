import { randomBytes } from "node:crypto";
import { jwtVerify, SignJWT } from "jose";
import { env } from "@/lib/env";

/**
 * OAuth "state": a short-lived signed token naming the business and person who started the connection,
 * bound to their browser by a random nonce also kept in an HTTP-only cookie. Stops a stranger from
 * attaching their TikTok account to someone else's business (login CSRF).
 */
const key = () => new TextEncoder().encode(env.authSecret);

export async function makeState(payload: { businessId: string; userId: string; provider: string }) {
  const nonce = randomBytes(16).toString("base64url");
  const state = await new SignJWT({ b: payload.businessId, u: payload.userId, p: payload.provider, n: nonce })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("10m")
    .sign(key());
  return { state, nonce };
}

export async function readState(state: string, nonce: string | undefined, provider: string) {
  try {
    const { payload } = await jwtVerify(state, key(), { algorithms: ["HS256"] });
    if (payload.p !== provider || !nonce || payload.n !== nonce) return null;
    return { businessId: String(payload.b), userId: String(payload.u) };
  } catch {
    return null;
  }
}
