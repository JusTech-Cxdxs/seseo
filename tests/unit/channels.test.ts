import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { parseMeta } from "@/lib/channels/meta";
import { parseEmail, parseTelegram } from "@/lib/channels/others";
import { signSeseo, verifyMeta, verifyPaystack, verifySeseo, verifyTikTok } from "@/lib/channels/signature";
import { inWindow } from "@/lib/channels";

describe("webhook signatures", () => {
  const body = JSON.stringify({ hello: "world" });
  it("Meta X-Hub-Signature-256", () => {
    const sig = "sha256=" + createHmac("sha256", "s3cret").update(body).digest("hex");
    expect(verifyMeta(body, sig, "s3cret")).toBe(true);
    expect(verifyMeta(body + " ", sig, "s3cret")).toBe(false);
    expect(verifyMeta(body, sig, "other")).toBe(false);
    expect(verifyMeta(body, null, "s3cret")).toBe(false);
  });
  it("Paystack HMAC-SHA512", () => {
    const sig = createHmac("sha512", "sk_test").update(body).digest("hex");
    expect(verifyPaystack(body, sig, "sk_test")).toBe(true);
    expect(verifyPaystack(body, sig.replace(/.$/, "0"), "sk_test")).toBe(false);
  });
  it("TikTok rejects stale timestamps", () => {
    const t = 1_800_000_000;
    const s = createHmac("sha256", "tt").update(`${t}.${body}`).digest("hex");
    expect(verifyTikTok(body, `t=${t},s=${s}`, "tt", t + 10)).toBe(true);
    expect(verifyTikTok(body, `t=${t},s=${s}`, "tt", t + 1000)).toBe(false);
  });
  it("Seseo outbound signatures round-trip", () => {
    const h = signSeseo(body, "whsec");
    expect(verifySeseo(body, h, "whsec")).toBe(true);
    expect(verifySeseo(body, h, "nope")).toBe(false);
  });
});

describe("parsing platform webhooks", () => {
  it("WhatsApp text, button, image, status and Click-to-WhatsApp referral", () => {
    const evs = parseMeta({
      object: "whatsapp_business_account",
      entry: [
        {
          changes: [
            {
              value: {
                metadata: { phone_number_id: "PNID" },
                contacts: [{ wa_id: "2348031234567", profile: { name: "Ngozi" } }],
                messages: [
                  { from: "2348031234567", id: "wamid.1", timestamp: "1800000000", type: "text", text: { body: "How much?" }, referral: { source_type: "ad", source_id: "AD1", headline: "Pickup promo", ctwa_clid: "CLID" } },
                  { from: "2348031234567", id: "wamid.2", timestamp: "1800000001", type: "interactive", interactive: { button_reply: { id: "buy:p1", title: "Buy now" } } },
                  { from: "2348031234567", id: "wamid.3", timestamp: "1800000002", type: "image", image: { id: "MEDIA", mime_type: "image/jpeg", caption: "receipt" } },
                ],
                statuses: [{ id: "wamid.out", status: "read" }],
              },
            },
          ],
        },
      ],
    });
    expect(evs).toHaveLength(4);
    expect(evs[0]).toMatchObject({ type: "message", channelExternalId: "PNID", from: { handle: "2348031234567", name: "Ngozi", phone: "+2348031234567" }, text: "How much?", referral: { ctwaClid: "CLID", adId: "AD1" } });
    expect(evs[1]).toMatchObject({ buttonId: "buy:p1", text: "Buy now" });
    expect(evs[2]).toMatchObject({ attachments: [{ type: "image", mediaId: "MEDIA" }], text: "receipt" });
    expect(evs[3]).toMatchObject({ type: "status", status: "read", externalId: "wamid.out" });
  });
  it("Instagram DMs (skipping echoes) and comments", () => {
    const evs = parseMeta({
      object: "instagram",
      entry: [
        {
          id: "IGID",
          messaging: [
            { sender: { id: "U1" }, recipient: { id: "IGID" }, timestamp: 1, message: { mid: "m1", text: "Price?" } },
            { sender: { id: "IGID" }, recipient: { id: "U1" }, timestamp: 2, message: { mid: "m2", text: "our reply", is_echo: true } },
          ],
          changes: [{ field: "comments", value: { id: "C1", text: "How much 😍", from: { id: "U2", username: "ada" }, media: { id: "POST1" } } }],
        },
      ],
    });
    expect(evs.map((e) => e.type)).toEqual(["message", "comment"]);
    expect(evs[1]).toMatchObject({ postId: "POST1", from: { username: "ada" } });
  });
  it("Facebook Page comments, ignoring the Page's own", () => {
    const evs = parseMeta({ object: "page", entry: [{ id: "PAGE", changes: [
      { field: "feed", value: { item: "comment", verb: "add", comment_id: "c1", post_id: "p1", message: "Available?", from: { id: "U3", name: "Bola" } } },
      { field: "feed", value: { item: "comment", verb: "add", comment_id: "c2", post_id: "p1", message: "Yes!", from: { id: "PAGE" } } },
    ] }] });
    expect(evs).toHaveLength(1);
  });
  it("email and Telegram", () => {
    expect(parseEmail({ From: "Ngozi Eze <NGOZI@example.com>", To: "sales@shop.example", Subject: "Quote", TextBody: "Please send a quote", MessageID: "x1" })[0]).toMatchObject({ from: { handle: "ngozi@example.com", name: "Ngozi Eze" }, channelExternalId: "sales@shop.example", subject: "Quote" });
    expect(parseTelegram({ message: { message_id: 5, chat: { id: 42 }, from: { first_name: "Tobi" }, text: "hi", date: 1 } }, "BOT")[0]).toMatchObject({ from: { handle: "42", name: "Tobi" }, text: "hi" });
  });
  it("24-hour windows", () => {
    const now = new Date("2026-12-01T12:00:00Z");
    expect(inWindow("whatsapp", new Date("2026-11-30T13:00:00Z"), now)).toBe(true);
    expect(inWindow("whatsapp", new Date("2026-11-30T11:00:00Z"), now)).toBe(false);
    expect(inWindow("email", null, now)).toBe(true);
  });
});
