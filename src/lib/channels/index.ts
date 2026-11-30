import { open } from "@/lib/secret-box";
import { instagram, messenger, whatsapp } from "./meta";
import { linkedin } from "./linkedin";
import { email, sms, telegram, webchat } from "./others";
import { tiktok } from "./tiktok";
import type { ChannelAdapter, ChannelContext, ChannelKind } from "./types";

export * from "./types";

export const ADAPTERS: Record<ChannelKind, ChannelAdapter> = { whatsapp, instagram, messenger, tiktok, linkedin, email, webchat, telegram, sms };

export function adapter(kind: string): ChannelAdapter {
  const a = ADAPTERS[kind as ChannelKind];
  if (!a) throw new Error(`Unknown channel kind: ${kind}`);
  return a;
}

export function contextOf(row: { id: string; kind: string; externalId: string; secrets: string; config: unknown }): ChannelContext {
  let secrets: Record<string, string> = {};
  if (row.secrets) {
    const plain = open(row.secrets);
    if (plain) {
      try {
        secrets = JSON.parse(plain);
      } catch {}
    }
  }
  return { id: row.id, kind: row.kind as ChannelKind, externalId: row.externalId, secrets, config: (row.config ?? {}) as Record<string, unknown> };
}

/** Within the platform's customer-service window? (WhatsApp / Instagram / Messenger: 24h, TikTok 48h.) */
export function inWindow(kind: string, lastInboundAt: Date | null, now = new Date()) {
  const h = adapter(kind).windowHours;
  if (h === null) return true;
  if (!lastInboundAt) return false;
  return now.getTime() - lastInboundAt.getTime() < h * 3600_000;
}
