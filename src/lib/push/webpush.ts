import { createCipheriv, createDecipheriv, createECDH, createPrivateKey, hkdfSync, randomBytes, sign } from "node:crypto";

/**
 * Web Push without a dependency: message encryption (RFC 8291, "aes128gcm" content coding from RFC 8188)
 * and VAPID sender identification (RFC 8292), on node:crypto.
 */

export const b64u = {
  encode: (b: Uint8Array) => Buffer.from(b).toString("base64url"),
  decode: (s: string) => Buffer.from(s.replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_"), "base64url"),
};

export type PushSubscriptionKeys = { endpoint: string; p256dh: string; auth: string };
export type VapidKeys = { publicKey: string; privateKey: string; subject: string };

const RECORD_SIZE = 4096;

function hkdf(ikm: Buffer, salt: Buffer, info: Buffer, length: number) {
  return Buffer.from(hkdfSync("sha256", ikm, salt, info, length));
}

/**
 * Encrypts one push message for one subscription (a single aes128gcm record).
 * `salt` and `serverPrivateKey` are only passed by tests (the RFC 8291 example); normally both are random.
 */
export function encryptPayload(plaintext: string | Uint8Array, sub: Pick<PushSubscriptionKeys, "p256dh" | "auth">, test: { salt?: Buffer; serverPrivateKey?: Buffer } = {}) {
  const uaPublic = b64u.decode(sub.p256dh);
  const authSecret = b64u.decode(sub.auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error("Invalid p256dh key");
  if (authSecret.length !== 16) throw new Error("Invalid auth secret");
  const ecdh = createECDH("prime256v1");
  if (test.serverPrivateKey) ecdh.setPrivateKey(test.serverPrivateKey);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(uaPublic);
  // RFC 8291 §3.4: combine the ECDH secret with the subscription's auth secret.
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]);
  const ikm = hkdf(shared, authSecret, keyInfo, 32);
  const salt = test.salt ?? randomBytes(16);
  const cek = hkdf(ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const nonce = hkdf(ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12);
  const data = Buffer.concat([Buffer.from(plaintext), Buffer.from([2])]); // 0x02: last (only) record, no padding
  if (data.length + 16 > RECORD_SIZE) throw new Error("Push payload too large");
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const body = Buffer.concat([cipher.update(data), cipher.final(), cipher.getAuthTag()]);
  // RFC 8188 header: salt (16) | record size (uint32) | key id length (1) | key id (the server's public key)
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(asPublic.length, 20);
  return Buffer.concat([header, asPublic, body]);
}

/** The receiving side (what a browser does). Used by tests to prove a round trip. */
export function decryptPayload(message: Buffer, uaPrivateKey: Buffer, authSecret: Buffer) {
  const salt = message.subarray(0, 16);
  const idLen = message.readUInt8(20);
  const asPublic = message.subarray(21, 21 + idLen);
  const ct = message.subarray(21 + idLen);
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(uaPrivateKey);
  const uaPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(asPublic);
  const ikm = hkdf(shared, authSecret, Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]), 32);
  const cek = hkdf(ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16);
  const nonce = hkdf(ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12);
  const d = createDecipheriv("aes-128-gcm", cek, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  let end = plain.length - 1;
  while (end >= 0 && plain[end] === 0) end--;
  if (plain[end] !== 2) throw new Error("Bad padding delimiter");
  return plain.subarray(0, end);
}

/** A fresh VAPID key pair (P-256), base64url: public is the 65-byte point, private the 32-byte scalar. */
export function generateVapidKeys() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return { publicKey: b64u.encode(ecdh.getPublicKey()), privateKey: b64u.encode(ecdh.getPrivateKey()) };
}

function vapidKeyObject(privateKey: string) {
  const d = b64u.decode(privateKey);
  if (d.length !== 32) throw new Error("VAPID_PRIVATE_KEY must be a base64url P-256 private key (32 bytes)");
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(d);
  const pub = ecdh.getPublicKey();
  const key = createPrivateKey({ key: { kty: "EC", crv: "P-256", d: b64u.encode(d), x: b64u.encode(pub.subarray(1, 33)), y: b64u.encode(pub.subarray(33, 65)) }, format: "jwk" });
  return { key, publicKey: b64u.encode(pub) };
}

/** RFC 8292: a short-lived ES256 token for the push service at this endpoint's origin. */
export function vapidAuthorization(endpoint: string, vapid: VapidKeys, now = Date.now()) {
  const { key, publicKey } = vapidKeyObject(vapid.privateKey);
  const header = b64u.encode(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64u.encode(Buffer.from(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: vapid.subject })));
  const sig = sign("sha256", Buffer.from(`${header}.${claims}`), { key, dsaEncoding: "ieee-p1363" });
  return `vapid t=${header}.${claims}.${b64u.encode(sig)}, k=${publicKey}`;
}

export type PushTransport = (url: string, init: { method: string; headers: Record<string, string>; body: Uint8Array }) => Promise<{ status: number; text(): Promise<string> }>;

/**
 * Sends one encrypted message. `gone` means the browser unsubscribed (404/410): delete the subscription.
 */
export async function sendPush(sub: PushSubscriptionKeys, payload: unknown, vapid: VapidKeys, opts: { ttl?: number; urgency?: "very-low" | "low" | "normal" | "high"; topic?: string; transport?: PushTransport } = {}) {
  const body = encryptPayload(JSON.stringify(payload), sub);
  const headers: Record<string, string> = {
    authorization: vapidAuthorization(sub.endpoint, vapid),
    "content-encoding": "aes128gcm",
    "content-type": "application/octet-stream",
    ttl: String(opts.ttl ?? 24 * 3600),
    urgency: opts.urgency ?? "normal",
    ...(opts.topic ? { topic: opts.topic.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) } : {}),
  };
  const transport: PushTransport = opts.transport ?? ((url, init) => fetch(url, { ...init, body: new Uint8Array(init.body), signal: AbortSignal.timeout(15_000) }));
  const res = await transport(sub.endpoint, { method: "POST", headers, body });
  return { ok: res.status >= 200 && res.status < 300, status: res.status, gone: res.status === 404 || res.status === 410, error: res.status >= 300 ? (await res.text().catch(() => "")).slice(0, 300) : undefined };
}
