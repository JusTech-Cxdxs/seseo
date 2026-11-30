import { createECDH, createPublicKey, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { b64u, decryptPayload, encryptPayload, generateVapidKeys, sendPush, vapidAuthorization } from "@/lib/push/webpush";

// RFC 8291 Appendix A: the published example, byte for byte.
const RFC = {
  plaintext: "When I grow up, I want to be a watermelon",
  asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  uaPrivate: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
  uaPublic: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  result:
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
};

function browserKeys() {
  const ua = createECDH("prime256v1");
  ua.generateKeys();
  const auth = Buffer.from(Array.from({ length: 16 }, (_, i) => i * 7));
  return { ua, sub: { endpoint: "https://fcm.googleapis.com/fcm/send/abc123", p256dh: b64u.encode(ua.getPublicKey()), auth: b64u.encode(auth) }, auth };
}

describe("Web Push encryption (RFC 8291, aes128gcm)", () => {
  it("matches the RFC 8291 worked example exactly", () => {
    const out = encryptPayload(RFC.plaintext, { p256dh: RFC.uaPublic, auth: RFC.auth }, { salt: b64u.decode(RFC.salt), serverPrivateKey: b64u.decode(RFC.asPrivate) });
    expect(b64u.encode(out)).toBe(RFC.result);
    expect(decryptPayload(out, b64u.decode(RFC.uaPrivate), b64u.decode(RFC.auth)).toString()).toBe(RFC.plaintext);
  });

  it("round-trips with fresh keys, and a fresh salt and key every time", () => {
    const { ua, sub, auth } = browserKeys();
    const a = encryptPayload('{"title":"Ada needs a person"}', sub);
    const b = encryptPayload('{"title":"Ada needs a person"}', sub);
    expect(a.equals(b)).toBe(false);
    expect(a.readUInt32BE(16)).toBe(4096);
    expect(a.readUInt8(20)).toBe(65);
    expect(decryptPayload(a, ua.getPrivateKey(), auth).toString()).toBe('{"title":"Ada needs a person"}');
  });

  it("refuses bad subscription keys and oversized payloads", () => {
    const { sub } = browserKeys();
    expect(() => encryptPayload("x", { ...sub, p256dh: b64u.encode(Buffer.alloc(10)) })).toThrow(/p256dh/);
    expect(() => encryptPayload("x", { ...sub, auth: "AAAA" })).toThrow(/auth/);
    expect(() => encryptPayload("x".repeat(5000), sub)).toThrow(/too large/);
  });
});

describe("VAPID (RFC 8292)", () => {
  it("signs an ES256 token for the push service's origin that verifies with the public key", () => {
    const keys = generateVapidKeys();
    const header = vapidAuthorization("https://fcm.googleapis.com/fcm/send/abc", { ...keys, subject: "mailto:ops@example.com" }, Date.UTC(2026, 10, 30));
    const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header)!;
    expect(m).toBeTruthy();
    expect(m[4]).toBe(keys.publicKey);
    const claims = JSON.parse(b64u.decode(m[2]).toString());
    expect(claims).toMatchObject({ aud: "https://fcm.googleapis.com", sub: "mailto:ops@example.com" });
    expect(claims.exp).toBe(Math.floor(Date.UTC(2026, 10, 30) / 1000) + 12 * 3600);
    const pub = b64u.decode(keys.publicKey);
    const key = createPublicKey({ key: { kty: "EC", crv: "P-256", x: b64u.encode(pub.subarray(1, 33)), y: b64u.encode(pub.subarray(33)) }, format: "jwk" });
    expect(verify("sha256", Buffer.from(`${m[1]}.${m[2]}`), { key, dsaEncoding: "ieee-p1363" }, b64u.decode(m[3]))).toBe(true);
  });

  it("sends with the right headers and reports dead subscriptions", async () => {
    const { ua, sub, auth } = browserKeys();
    const keys = { ...generateVapidKeys(), subject: "mailto:ops@example.com" };
    const calls: Array<{ url: string; headers: Record<string, string>; body: Uint8Array }> = [];
    const ok = await sendPush(sub, { title: "Hi" }, keys, { urgency: "high", topic: "handover:conv/1", transport: async (url, init) => (calls.push({ url, ...init }), { status: 201, text: async () => "" }) });
    expect(ok).toMatchObject({ ok: true, gone: false });
    expect(calls[0].url).toBe(sub.endpoint);
    expect(calls[0].headers).toMatchObject({ "content-encoding": "aes128gcm", "content-type": "application/octet-stream", urgency: "high", topic: "handoverconv1", ttl: "86400" });
    expect(calls[0].headers.authorization).toMatch(/^vapid t=/);
    expect(JSON.parse(decryptPayload(Buffer.from(calls[0].body), ua.getPrivateKey(), auth).toString())).toEqual({ title: "Hi" });
    const gone = await sendPush(sub, { title: "Hi" }, keys, { transport: async () => ({ status: 410, text: async () => "unsubscribed" }) });
    expect(gone).toMatchObject({ ok: false, gone: true, status: 410 });
  });
});
