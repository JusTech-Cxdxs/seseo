"use server";

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { db, schema } from "@/db";
import { draftCreative, launchCampaign } from "@/lib/ads";
import { runAgent } from "@/lib/agent/engine";
import { playbookSchema } from "@/lib/agent/playbook";
import { chat, llmAvailable, textOf } from "@/lib/ai/llm";
import { issueKey } from "@/lib/api-auth";
import { audit } from "@/lib/audit";
import { authorize, checkPassword, findUserByEmail, hashPassword, passwordProblem, startSession } from "@/lib/auth";
import { ADAPTERS, CHANNEL_KINDS, contextOf, type ChannelKind } from "@/lib/channels";
import { platformFetch } from "@/lib/channels/http";
import { handleInbound } from "@/lib/conversations";
import { env } from "@/lib/env";
import { EVENT_TYPES } from "@/lib/events";
import { clientKey, rateLimit } from "@/lib/guard";
import { formatMoney, parseMoney } from "@/lib/money";
import { checkWebhookUrl } from "@/lib/net";
import { can, isRole } from "@/lib/permissions";
import { normalizePhone } from "@/lib/phone";
import { enqueue } from "@/lib/queue";
import { businessKeys } from "@/lib/sales";
import { seal } from "@/lib/secret-box";
import { segmentWhere, type SegmentRule } from "@/lib/segments";
import { zonedToUtc } from "@/lib/time";
import type { FormState } from "./auth";

/**
 * Server actions for the workspace pages: agent training, catalogue, channels, integrations, content,
 * ads, team and settings. Every action checks the role first and only touches the current business.
 */

/** Like FormState, plus values shown to the person exactly once (API keys, signing secrets, invite links). */
export type OnceState = { error?: string; ok?: string; once?: Array<{ label: string; value: string }> } | undefined;

// ---------------------------------------------------------------- small helpers

const str = (f: FormData, k: string, max = 500) => String(f.get(k) ?? "").trim().slice(0, max);
const lines = (s: string) => s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
const list = (s: string) => s.split(/[\n,]/).map((x) => x.trim()).filter(Boolean);
const num = (f: FormData, k: string, fallback = 0) => {
  const v = str(f, k, 40);
  if (!v) return fallback;
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
};
const msg = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong. Please try again.");

async function guard<T extends OnceState>(fn: () => Promise<T>): Promise<T | { error: string }> {
  try {
    return await fn();
  } catch (e) {
    return { error: msg(e) };
  }
}

// ---------------------------------------------------------------- agent training

export async function savePlaybook(_: FormState, form: FormData): Promise<FormState> {
  return guard(async () => {
    const ws = await authorize("agent.train");
    const approval = str(form, "approvalAbove", 40);
    const approvalAbove = approval ? parseMoney(approval) : 0;
    if (approvalAbove === null) return { error: "Approval amount must be a number in naira, like 500000 or 2.5m." };
    const raw = {
      agentName: str(form, "agentName", 40) || "Ada",
      voice: str(form, "voice", 400),
      language: str(form, "language") === "en" ? "en" : "match",
      rules: lines(str(form, "rules", 20_000)),
      maxDiscountPercent: num(form, "maxDiscountPercent"),
      approvalAbove,
      handoffKeywords: list(str(form, "handoffKeywords", 3000)),
      payments: {
        providers: form.getAll("providers").map(String),
        bank: { bank: str(form, "bankName", 80), accountNumber: str(form, "accountNumber", 20), accountName: str(form, "accountName", 120) },
        allowInstalments: form.get("allowInstalments") === "on",
        minDepositPercent: num(form, "minDepositPercent", 30),
      },
      nudgeAfterHours: num(form, "nudgeAfterHours", 20),
      commentStyle: str(form, "commentStyle") || "reply_and_dm",
      replyMode: str(form, "replyMode") || "auto",
      escalateAfterMinutes: num(form, "escalateAfterMinutes", 30),
      businessHours: str(form, "businessHours", 200),
      address: str(form, "address", 300),
      website: str(form, "website", 200),
      signature: str(form, "signature", 80),
      birthdayGreetings: form.get("birthdayGreetings") === "on",
    };
    const r = playbookSchema.safeParse(raw);
    if (!r.success) {
      const i = r.error.issues[0];
      return { error: `Please check ${i?.path.join(" → ") || "the form"}: ${i?.message ?? "invalid value"}` };
    }
    await db.update(schema.businesses).set({ playbook: r.data, updatedAt: new Date() }).where(eq(schema.businesses.id, ws.business.id));
    await audit({ accountId: ws.account.id, businessId: ws.business.id, actor: ws.user.id, action: "agent.playbook.save" });
    revalidatePath("/app/agent");
    return { ok: "Saved. The agent uses this from its next reply." };
  });
}

export async function toggleAgent(form: FormData) {
  const ws = await authorize("agent.train");
  const on = form.get("enabled") === "1";
  await db.update(schema.businesses).set({ agentEnabled: on }).where(eq(schema.businesses.id, ws.business.id));
  await audit({ accountId: ws.account.id, businessId: ws.business.id, actor: ws.user.id, action: on ? "agent.enable" : "agent.disable" });
  revalidatePath("/app/agent");
  revalidatePath("/app");
}

export async function saveKnowledge(_: FormState, form: FormData): Promise<FormState> {
  return guard(async () => {
    const ws = await authorize("agent.train");
    const id = str(form, "id", 60);
    const title = str(form, "title", 120);
    const body = str(form, "body", 8000);
    const tags = list(str(form, "tags", 400)).slice(0, 10).map((t) => t.slice(0, 40));
    if (!title || !body) return { error: "Give it a title and the answer." };
    if (id) {
      const r = await db
        .update(schema.knowledge)
        .set({ title, body, tags })
        .where(and(eq(schema.knowledge.id, id), eq(schema.knowledge.businessId, ws.business.id)))
        .returning({ id: schema.knowledge.id });
      if (!r.length) return { error: "That answer was not found." };
    } else {
      await db.insert(schema.knowledge).values({ businessId: ws.business.id, title, body, tags, origin: "manual", approved: true });
    }
    revalidatePath("/app/agent");
    return { ok: id ? "Updated" : "Added. The agent can quote it now." };
  });
}

export async function deleteKnowledge(form: FormData) {
  const ws = await authorize("agent.train");
  await db.delete(schema.knowledge).where(and(eq(schema.knowledge.id, str(form, "id", 60)), eq(schema.knowledge.businessId, ws.business.id)));
  revalidatePath("/app/agent");
}

export async function approveLearned(form: FormData) {
  const ws = await authorize("agent.train");
  const id = str(form, "id", 60);
  const title = str(form, "title", 120);
  const body = str(form, "body", 8000);
  await db
    .update(schema.knowledge)
    .set({ approved: true, ...(title ? { title } : {}), ...(body ? { body } : {}) })
    .where(and(eq(schema.knowledge.id, id), eq(schema.knowledge.businessId, ws.business.id), eq(schema.knowledge.origin, "learned")));
  await audit({ businessId: ws.business.id, actor: ws.user.id, action: "knowledge.approve", target: id });
  revalidatePath("/app/agent");
}

export async function rejectLearned(form: FormData) {
  const ws = await authorize("agent.train");
  const id = str(form, "id", 60);
  await db.delete(schema.knowledge).where(and(eq(schema.knowledge.id, id), eq(schema.knowledge.businessId, ws.business.id), eq(schema.knowledge.origin, "learned"), eq(schema.knowledge.approved, false)));
  revalidatePath("/app/agent");
}

async function playgroundChannel(businessId: string) {
  const [existing] = await db
    .select()
    .from(schema.channels)
    .where(and(eq(schema.channels.businessId, businessId), eq(schema.channels.kind, "webchat")))
    .orderBy(schema.channels.createdAt)
    .limit(1);
  if (existing) return existing;
  const [created] = await db
    .insert(schema.channels)
    .values({ businessId, kind: "webchat", name: "Website chat", externalId: `wc_${randomBytes(12).toString("base64url")}`, config: { color: "#1D4ED8", greeting: "Hi! How can we help you today?" } })
    .returning();
  return created;
}

/** The playground: the person writes as a test customer on the website chat and the agent answers at once. */
export async function playgroundSend(_: FormState, form: FormData): Promise<FormState> {
  return guard(async () => {
    const ws = await authorize("agent.train");
    const text = str(form, "text", 2000);
    if (!text) return { error: "Write a message as if you were a customer." };
    if (!ws.business.agentEnabled) return { error: "The agent is switched off. Switch it on above to try it." };
    const channel = await playgroundChannel(ws.business.id);
    if (channel.status === "paused") return { error: "Your website chat is paused. Resume it under Channels to use the playground." };
    const r = await handleInbound({
      type: "message",
      channelKind: "webchat",
      channelExternalId: channel.externalId,
      from: { handle: `playground-${ws.user.id}`, name: "Test customer" },
      externalId: `pg_${randomUUID()}`,
      text,
      attachments: [],
      at: new Date(),
    });
    if (!r.conversationId) return { error: `The message was not stored: ${r.ignored ?? "unknown reason"}` };
    await db.update(schema.conversations).set({ mode: "ai", status: "open" }).where(and(eq(schema.conversations.id, r.conversationId), eq(schema.conversations.businessId, ws.business.id)));
    const res = (await runAgent(r.conversationId)) as { skipped?: string; handedOff?: string; blocked?: string };
    revalidatePath("/app/agent");
    if (res.skipped) return { error: `The agent did not answer: ${res.skipped}.` };
    if (res.handedOff) return { ok: `The agent handed this to a person: ${res.handedOff}` };
    if (res.blocked) return { ok: `A safety check held the reply back: ${res.blocked}` };
    return { ok: "The agent answered." };
  });
}

export async function playgroundReset(form: FormData) {
  void form;
  const ws = await authorize("agent.train");
  const [ident] = await db
    .select({ contactId: schema.contactIdentities.contactId })
    .from(schema.contactIdentities)
    .where(and(eq(schema.contactIdentities.businessId, ws.business.id), eq(schema.contactIdentities.channelKind, "webchat"), eq(schema.contactIdentities.handle, `playground-${ws.user.id}`)));
  if (ident) await db.delete(schema.conversations).where(and(eq(schema.conversations.businessId, ws.business.id), eq(schema.conversations.contactId, ident.contactId)));
  revalidatePath("/app/agent");
}

// ---------------------------------------------------------------- catalogue

function parseAttributes(s: string) {
  const out: Record<string, string> = {};
  for (const l of lines(s).slice(0, 40)) {
    const i = l.indexOf(":");
    if (i < 1) continue;
    const k = l.slice(0, i).trim().slice(0, 60);
    const v = l.slice(i + 1).trim().slice(0, 300);
    if (k && v) out[k] = v;
  }
  return out;
}

function parseUrls(s: string) {
  return lines(s)
    .slice(0, 10)
    .filter((u) => {
      try {
        return ["https:", "http:"].includes(new URL(u).protocol);
      } catch {
        return false;
      }
    });
}

export async function saveProduct(_: FormState, form: FormData): Promise<FormState> {
  return guard(async () => {
    const ws = await authorize("catalogue.edit");
    const id = str(form, "id", 60);
    const name = str(form, "name", 200);
    if (!name) return { error: "Name the product." };
    const price = parseMoney(str(form, "price", 40));
    if (price === null) return { error: "Type the price in naira, like 25000 or 25m." };
    const floorRaw = str(form, "floorPrice", 40);
    const floorPrice = floorRaw ? parseMoney(floorRaw) : null;
    if (floorRaw && floorPrice === null) return { error: "The lowest price must be a number in naira." };
    if (floorPrice !== null && floorPrice > price) return { error: "The lowest price can't be above the price." };
    const stockRaw = str(form, "stock", 20);
    const stock = stockRaw === "" ? null : Math.floor(Number(stockRaw));
    if (stock !== null && (!Number.isFinite(stock) || stock < 0)) return { error: "Stock must be a whole number, or empty if you don't track it." };
    const instRaw = str(form, "instalmentMonths", 4);
    const instalmentMonths = instRaw ? Math.floor(Number(instRaw)) : null;
    if (instalmentMonths !== null && (!Number.isFinite(instalmentMonths) || instalmentMonths < 0 || instalmentMonths > 60)) return { error: "Instalment months must be between 0 and 60." };
    const values = {
      name,
      sku: str(form, "sku", 80) || null,
      category: str(form, "category", 80) || null,
      description: str(form, "description", 4000),
      price,
      floorPrice,
      stock,
      images: parseUrls(str(form, "images", 4000)),
      attributes: parseAttributes(str(form, "attributes", 6000)),
      bookingKind: str(form, "bookingKind", 40) || null,
      instalmentMonths: instalmentMonths || null,
      updatedAt: new Date(),
    };
    if (id) {
      const r = await db
        .update(schema.products)
        .set(values)
        .where(and(eq(schema.products.id, id), eq(schema.products.businessId, ws.business.id)))
        .returning({ id: schema.products.id });
      if (!r.length) return { error: "That product was not found." };
    } else {
      await db.insert(schema.products).values({ ...values, businessId: ws.business.id });
    }
    revalidatePath("/app/catalogue");
    return { ok: id ? "Saved" : `Added ${name}` };
  });
}

export async function setProductActive(form: FormData) {
  const ws = await authorize("catalogue.edit");
  await db
    .update(schema.products)
    .set({ active: form.get("active") === "1", updatedAt: new Date() })
    .where(and(eq(schema.products.id, str(form, "id", 60)), eq(schema.products.businessId, ws.business.id)));
  revalidatePath("/app/catalogue");
}

/** Splits one CSV line, honouring double-quoted fields. */
function csvRow(line: string) {
  const out: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') q = false;
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out.map((x) => x.trim());
}

export async function importProducts(_: FormState, form: FormData): Promise<FormState> {
  return guard(async () => {
    const ws = await authorize("catalogue.edit");
    const rows = lines(str(form, "csv", 500_000)).map(csvRow);
    if (rows[0]?.[0]?.toLowerCase() === "sku") rows.shift();
    if (!rows.length) return { error: "Paste at least one line: sku,name,category,price,stock,description" };
    if (rows.length > 2000) return { error: "Import up to 2,000 lines at a time." };
    const problems: string[] = [];
    let added = 0;
    let updated = 0;
    for (const [n, r] of rows.entries()) {
      const [sku, name, category, priceRaw, stockRaw, ...desc] = r;
      const price = parseMoney(priceRaw ?? "");
      if (!sku || !name || price === null) {
        problems.push(`line ${n + 1}`);
        continue;
      }
      const stock = stockRaw ? Math.max(0, Math.floor(Number(stockRaw))) : null;
      const values = { name: name.slice(0, 200), category: category?.slice(0, 80) || null, price, stock: Number.isFinite(stock) ? stock : null, description: desc.join(",").slice(0, 4000), updatedAt: new Date() };
      const [existing] = await db.select({ id: schema.products.id }).from(schema.products).where(and(eq(schema.products.businessId, ws.business.id), eq(schema.products.sku, sku.slice(0, 80))));
      if (existing) {
        await db.update(schema.products).set({ ...values, active: true }).where(eq(schema.products.id, existing.id));
        updated++;
      } else {
        await db.insert(schema.products).values({ ...values, businessId: ws.business.id, sku: sku.slice(0, 80) });
        added++;
      }
    }
    await audit({ businessId: ws.business.id, actor: ws.user.id, action: "catalogue.import", detail: { added, updated, skipped: problems.length } });
    revalidatePath("/app/catalogue");
    const skipped = problems.length ? ` Skipped ${problems.length} (${problems.slice(0, 5).join(", ")}${problems.length > 5 ? "…" : ""}): each needs a sku, name and price.` : "";
    return { ok: `Added ${added}, updated ${updated}.${skipped}` };
  });
}

// ---------------------------------------------------------------- channels

async function ownChannel(businessId: string, id: string) {
  const [c] = await db.select().from(schema.channels).where(and(eq(schema.channels.id, id), eq(schema.channels.businessId, businessId)));
  if (!c) throw new Error("Channel not found");
  return c;
}

const CHANNEL_FIELDS: Record<string, { idField: string; idLabel: string; secrets: string[]; required: string[] }> = {
  whatsapp: { idField: "phoneNumberId", idLabel: "phone number id", secrets: ["accessToken"], required: ["accessToken"] },
  instagram: { idField: "igUserId", idLabel: "Instagram user id", secrets: ["accessToken"], required: ["accessToken"] },
  messenger: { idField: "pageId", idLabel: "Page id", secrets: ["accessToken"], required: ["accessToken"] },
  tiktok: { idField: "businessId", idLabel: "TikTok business id", secrets: ["accessToken"], required: ["accessToken"] },
  linkedin: { idField: "organizationId", idLabel: "organization id", secrets: ["accessToken"], required: ["accessToken"] },
  email: { idField: "address", idLabel: "inbox address", secrets: [], required: [] },
  telegram: { idField: "", idLabel: "bot token", secrets: ["botToken"], required: ["botToken"] },
  sms: { idField: "senderId", idLabel: "sender id", secrets: ["apiKey"], required: ["apiKey"] },
  webchat: { idField: "", idLabel: "", secrets: [], required: [] },
};

/** Connect (or re-connect) a channel. Tokens are sealed; blank token fields keep what was saved. */
export async function connectChannel(_: OnceState, form: FormData): Promise<OnceState> {
  return guard(async () => {
    const ws = await authorize("channels.manage");
    const kind = str(form, "kind", 20) as ChannelKind;
    if (!CHANNEL_KINDS.includes(kind)) return { error: "Pick a channel." };
    const spec = CHANNEL_FIELDS[kind];
    const typed: Record<string, string> = {};
    for (const k of spec.secrets) {
      const v = str(form, k, 4000);
      if (v) typed[k] = v;
    }
    let externalId = spec.idField ? str(form, spec.idField, 200) : "";
    let name = str(form, "name", 80);
    const config: Record<string, unknown> = {};
    switch (kind) {
      case "whatsapp": {
        config.wabaId = str(form, "wabaId", 60);
        config.displayNumber = str(form, "displayNumber", 30);
        config.templates = Object.fromEntries(
          ["booking_reminder", "payment_reminder", "nudge", "first_contact"].map((k) => [k, str(form, `tpl_${k}`, 120)]).filter(([, v]) => v),
        );
        name ||= String(config.displayNumber || "WhatsApp");
        break;
      }
      case "instagram":
        config.login = str(form, "login") === "facebook" ? "facebook" : "instagram";
        name ||= "Instagram";
        break;
      case "messenger":
        name ||= "Facebook Page";
        break;
      case "tiktok":
        config.publishMode = str(form, "publishMode") === "remind" ? "remind" : "auto";
        config.audited = form.get("audited") === "on";
        name ||= "TikTok";
        break;
      case "linkedin":
        name ||= "LinkedIn Page";
        break;
      case "email":
        externalId = externalId.toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(externalId)) return { error: "Type the inbox address, like sales@yourbusiness.com." };
        name ||= externalId;
        break;
      case "telegram": {
        const token = typed.botToken ?? "";
        const m = token.match(/^(\d{5,15}):[A-Za-z0-9_-]{20,}$/);
        if (!m) return { error: "That doesn't look like a bot token from @BotFather (it looks like 123456789:AA…)." };
        externalId = m[1];
        name ||= "Telegram bot";
        break;
      }
      case "sms":
        if (!/^[A-Za-z0-9 ]{3,11}$/.test(externalId)) return { error: "The sender id is 3 to 11 letters or numbers." };
        name ||= `SMS · ${externalId}`;
        break;
      case "webchat":
        externalId = `wc_${randomBytes(12).toString("base64url")}`;
        Object.assign(config, { color: "#1D4ED8", greeting: "Hi! How can we help you today?" });
        name ||= "Website chat";
        break;
    }
    if (!externalId) return { error: `Type the ${spec.idLabel}.` };

    const [existing] = await db.select().from(schema.channels).where(and(eq(schema.channels.kind, kind), eq(schema.channels.externalId, externalId)));
    if (existing && existing.businessId !== ws.business.id) return { error: "That account is already connected to another business on Seseo." };
    if (!existing) {
      const { assertChannelAllowed } = await import("@/lib/billing/core");
      try {
        await assertChannelAllowed(ws.business.id, kind);
      } catch (e) {
        return { error: e instanceof Error ? e.message : "Your plan doesn't include this channel." };
      }
    }
    const once: Array<{ label: string; value: string }> = [];
    const prior = existing ? contextOf(existing).secrets : {};
    const secrets: Record<string, string> = { ...prior, ...typed };
    for (const k of spec.required) if (!secrets[k]) return { error: "Paste the access token." };
    if (kind === "email" && !secrets.inboundToken) secrets.inboundToken = randomBytes(24).toString("base64url");
    if (kind === "telegram" && !secrets.webhookSecret) secrets.webhookSecret = randomBytes(24).toString("base64url");

    const row = existing
      ? (
          await db
            .update(schema.channels)
            .set({ name, secrets: seal(JSON.stringify(secrets)), config: { ...(existing.config as object), ...config }, status: "active", lastError: null })
            .where(eq(schema.channels.id, existing.id))
            .returning()
        )[0]
      : (await db.insert(schema.channels).values({ businessId: ws.business.id, kind, name, externalId, secrets: seal(JSON.stringify(secrets)), config }).returning())[0];

    if (kind === "email" && (!prior.inboundToken || !existing)) {
      once.push({ label: "Inbound email webhook (paste into Postmark, Mailgun, SendGrid or Resend)", value: `${env.appUrl}/api/webhooks/email/${row.id}?token=${secrets.inboundToken}` });
    }
    if (kind === "telegram" && (!prior.webhookSecret || !existing)) {
      const hook = `${env.appUrl}/api/webhooks/telegram/${row.id}`;
      once.push({
        label: "Open this once in your browser to point the bot at Seseo (put your bot token in place of <BOT_TOKEN>)",
        value: `https://api.telegram.org/bot<BOT_TOKEN>/setWebhook?url=${encodeURIComponent(hook)}&secret_token=${secrets.webhookSecret}`,
      });
    }
    await audit({ accountId: ws.account.id, businessId: ws.business.id, actor: ws.user.id, action: existing ? "channel.update" : "channel.connect", target: row.id, detail: { kind } });
    revalidatePath("/app/channels");
    return { ok: existing ? `${ADAPTERS[kind].label} updated.` : `${ADAPTERS[kind].label} connected.`, once };
  });
}

export async function setChannelStatus(form: FormData) {
  const ws = await authorize("channels.manage");
  const ch = await ownChannel(ws.business.id, str(form, "id", 60));
  const status = form.get("status") === "paused" ? "paused" : "active";
  await db.update(schema.channels).set({ status, ...(status === "active" ? { lastError: null } : {}) }).where(eq(schema.channels.id, ch.id));
  await audit({ businessId: ws.business.id, actor: ws.user.id, action: `channel.${status === "paused" ? "pause" : "resume"}`, target: ch.id });
  revalidatePath("/app/channels");
}

export async function deleteChannel(form: FormData) {
  const ws = await authorize("channels.manage");
  const ch = await ownChannel(ws.business.id, str(form, "id", 60));
  await db.delete(schema.channels).where(eq(schema.channels.id, ch.id));
  await audit({ accountId: ws.account.id, businessId: ws.business.id, actor: ws.user.id, action: "channel.delete", target: ch.id, detail: { kind: ch.kind, name: ch.name } });
  revalidatePath("/app/channels");
}

export async function saveWebchat(_: FormState, form: FormData): Promise<FormState> {
  return guard(async () => {
    const ws = await authorize("channels.manage");
    const ch = await ownChannel(ws.business.id, str(form, "id", 60));
    if (ch.kind !== "webchat") return { error: "That isn't a website chat." };
    const color = str(form, "color", 9);
    if (color && !/^#[0-9a-fA-F]{6}$/.test(color)) return { error: "Colour must look like #1D4ED8." };
    const origins: string[] = [];
    for (const o of lines(str(form, "allowedOrigins", 4000)).slice(0, 20)) {
      try {
        const u = new URL(o);
        if (!["https:", "http:"].includes(u.protocol)) throw new Error();
        origins.push(u.origin);
      } catch {
        return { error: `"${o}" is not a website address. Use the form https://www.example.com` };
      }
    }
    const config = { ...(ch.config as object), color: color || "#1D4ED8", greeting: str(form, "greeting", 300), title: str(form, "title", 80), allowedOrigins: origins };
    await db.update(schema.channels).set({ config, name: str(form, "name", 80) || ch.name }).where(eq(schema.channels.id, ch.id));
    revalidatePath("/app/channels");
    return { ok: "Saved. The chat bubble picks this up on the next page load." };
  });
}

// ---------------------------------------------------------------- integrations

export async function createApiKey(_: OnceState, form: FormData): Promise<OnceState> {
  return guard(async () => {
    const ws = await authorize("integrations.manage");
    const name = str(form, "name", 80);
    const scopes = form.getAll("scopes").map(String);
    if (!name) return { error: "Name the key after the software that will use it, like \"EJO 100\"." };
    if (!scopes.length) return { error: "Tick at least one permission." };
    const { key, row } = await issueKey(ws.business.id, name, scopes);
    await audit({ accountId: ws.account.id, businessId: ws.business.id, actor: ws.user.id, action: "api_key.create", target: row.id, detail: { name, scopes: row.scopes } });
    revalidatePath("/app/integrations");
    return { ok: "Key created. Copy it now: it will not be shown again.", once: [{ label: `API key for ${name}`, value: key }] };
  });
}

export async function revokeApiKey(form: FormData) {
  const ws = await authorize("integrations.manage");
  const id = str(form, "id", 60);
  await db.update(schema.apiKeys).set({ revokedAt: new Date() }).where(and(eq(schema.apiKeys.id, id), eq(schema.apiKeys.businessId, ws.business.id), isNull(schema.apiKeys.revokedAt)));
  await audit({ accountId: ws.account.id, businessId: ws.business.id, actor: ws.user.id, action: "api_key.revoke", target: id });
  revalidatePath("/app/integrations");
}

export async function addWebhook(_: OnceState, form: FormData): Promise<OnceState> {
  return guard(async () => {
    const ws = await authorize("integrations.manage");
    const url = str(form, "url", 1000);
    const events = form.getAll("events").map(String).filter((e) => (EVENT_TYPES as readonly string[]).includes(e));
    if (!events.length) return { error: "Tick at least one event." };
    const problem = await checkWebhookUrl(url, { allowLocal: process.env.NODE_ENV !== "production" });
    if (problem) return { error: problem };
    const secret = `whsec_${randomBytes(24).toString("base64url")}`;
    const [row] = await db.insert(schema.webhookEndpoints).values({ businessId: ws.business.id, url, events, secret: seal(secret) }).returning({ id: schema.webhookEndpoints.id });
    await audit({ accountId: ws.account.id, businessId: ws.business.id, actor: ws.user.id, action: "webhook.create", target: row.id, detail: { url, events } });
    revalidatePath("/app/integrations");
    return { ok: "Webhook added. Copy the signing secret now: it will not be shown again.", once: [{ label: "Signing secret", value: secret }] };
  });
}

export async function toggleWebhook(form: FormData) {
  const ws = await authorize("integrations.manage");
  const id = str(form, "id", 60);
  const active = form.get("active") === "1";
  await db
    .update(schema.webhookEndpoints)
    .set({ active, ...(active ? { failures: 0 } : {}) })
    .where(and(eq(schema.webhookEndpoints.id, id), eq(schema.webhookEndpoints.businessId, ws.business.id)));
  await audit({ businessId: ws.business.id, actor: ws.user.id, action: active ? "webhook.enable" : "webhook.disable", target: id });
  revalidatePath("/app/integrations");
}

export async function deleteWebhook(form: FormData) {
  const ws = await authorize("integrations.manage");
  const id = str(form, "id", 60);
  await db.delete(schema.webhookEndpoints).where(and(eq(schema.webhookEndpoints.id, id), eq(schema.webhookEndpoints.businessId, ws.business.id)));
  await audit({ businessId: ws.business.id, actor: ws.user.id, action: "webhook.delete", target: id });
  revalidatePath("/app/integrations");
}

// ---------------------------------------------------------------- content

function parseMedia(s: string) {
  const out: Array<{ url: string; type: "image" | "video" }> = [];
  for (const l of lines(s).slice(0, 10)) {
    const [u, t] = l.split(/\s+/);
    try {
      // Platforms fetch media themselves: only public https links work.
      if (new URL(u).protocol !== "https:") continue;
    } catch {
      continue;
    }
    const type = t === "video" || t === "image" ? t : /\.(mp4|mov|m4v|webm)(\?|$)/i.test(u) ? "video" : "image";
    out.push({ url: u, type });
  }
  return out;
}

export async function savePost(_: FormState, form: FormData): Promise<FormState> {
  return guard(async () => {
    const ws = await authorize("content.edit");
    const caption = str(form, "caption", 5000);
    const media = parseMedia(str(form, "media", 6000));
    if (!caption && !media.length) return { error: "Write a caption or add a picture or video." };
    const wanted = form.getAll("channelIds").map(String);
    const chans = await db.select().from(schema.channels).where(eq(schema.channels.businessId, ws.business.id));
    const channelIds = chans.filter((c) => wanted.includes(c.id) && ADAPTERS[c.kind as ChannelKind]?.capabilities.publish).map((c) => c.id);
    if (!channelIds.length) return { error: "Pick at least one place to post." };
    const needsMedia = chans.filter((c) => channelIds.includes(c.id) && (c.kind === "instagram" || c.kind === "tiktok"));
    if (needsMedia.length && !media.length) return { error: `${needsMedia.map((c) => ADAPTERS[c.kind as ChannelKind].label).join(" and ")} posts need a picture or a video.` };
    if (chans.some((c) => channelIds.includes(c.id) && c.kind === "tiktok") && !media.some((m) => m.type === "video")) return { error: "TikTok posts need a video." };
    const day = str(form, "day", 10);
    const time = str(form, "time", 5) || "10:00";
    let scheduledAt: Date | null = null;
    if (day) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^\d{2}:\d{2}$/.test(time)) return { error: "Pick a date and time." };
      scheduledAt = zonedToUtc(day, time, ws.business.timezone);
      if (scheduledAt.getTime() < Date.now() - 5 * 60_000) return { error: "That time has passed. Pick a later time, or use Publish now." };
      if (!can(ws.role, "content.publish")) return { error: "Your role can save drafts but not schedule them. Leave the date empty, and someone with publishing rights can schedule it." };
    }
    const productId = str(form, "productId", 60) || null;
    if (productId) {
      const [p] = await db.select({ id: schema.products.id }).from(schema.products).where(and(eq(schema.products.id, productId), eq(schema.products.businessId, ws.business.id)));
      if (!p) return { error: "That product was not found." };
    }
    const values = {
      caption,
      media,
      channelIds,
      productId,
      scheduledAt,
      status: scheduledAt ? "scheduled" : "draft",
      mode: str(form, "mode") === "remind" ? "remind" : "auto",
      campaign: str(form, "campaign", 80) || null,
    };
    const editing = str(form, "postId", 60);
    if (editing) {
      // Only posts that haven't gone out can change; results start over.
      const [u] = await db
        .update(schema.posts)
        .set({ ...values, results: {} })
        .where(and(eq(schema.posts.id, editing), eq(schema.posts.businessId, ws.business.id), sql`${schema.posts.status} in ('draft','scheduled','failed')`))
        .returning({ id: schema.posts.id });
      if (!u) return { error: "This post can no longer be changed (it is publishing or already out)." };
      await audit({ businessId: ws.business.id, actor: ws.user.id, action: "post.edit", target: editing });
      revalidatePath("/app/content");
      return { ok: scheduledAt ? "Saved and scheduled." : "Saved as a draft." };
    }
    await db.insert(schema.posts).values({ businessId: ws.business.id, createdBy: "human", ...values });
    revalidatePath("/app/content");
    return { ok: scheduledAt ? "Scheduled." : "Saved as a draft. Use Publish now when you're ready." };
  });
}

/** A caption from the product's facts: the language model when available, a simple template otherwise. */
export async function draftCaption(productId: string, note: string): Promise<{ caption?: string; error?: string }> {
  try {
    const ws = await authorize("content.edit");
    const [p] = productId ? await db.select().from(schema.products).where(and(eq(schema.products.id, productId), eq(schema.products.businessId, ws.business.id))) : [];
    const cur = ws.business.currency;
    const facts = p
      ? { name: p.name, price: formatMoney(p.price, cur), category: p.category, description: p.description.slice(0, 600), attributes: p.attributes, instalmentMonths: p.instalmentMonths, inStock: p.stock === null ? undefined : p.stock > 0 }
      : null;
    const fallback = p
      ? `✨ ${p.name}${p.category ? ` · ${p.category}` : ""}\n\n${p.description.slice(0, 200) || "Now available."}\n\n💰 ${formatMoney(p.price, cur)}${p.instalmentMonths ? ` · pay small small over ${p.instalmentMonths} months` : ""}\n\n📩 Send us a DM or WhatsApp to order today. ${ws.business.name}`
      : `${note ? `${note.slice(0, 200)}\n\n` : ""}📩 Send us a message to order from ${ws.business.name} today. Quick answers, secure payment, fast delivery.`;
    if (!llmAvailable()) return { caption: fallback };
    const r = await chat({
      system:
        "You write short social media captions for Nigerian businesses (Instagram, Facebook, TikTok, LinkedIn). Plain, warm, a little lively, at most 3 emojis, end with a call to send a message. Use ONLY the facts given; never invent prices, stock or offers. Return the caption text only.",
      messages: [{ role: "user", content: JSON.stringify({ business: ws.business.name, industry: ws.business.industry, product: facts, note: note.slice(0, 300) || undefined }) }],
      fast: true,
      maxTokens: 300,
    });
    return { caption: textOf(r.content).trim().slice(0, 2200) || fallback };
  } catch (e) {
    return { error: msg(e) };
  }
}

export async function publishNow(form: FormData) {
  const ws = await authorize("content.publish");
  const id = str(form, "id", 60);
  const [p] = await db
    .update(schema.posts)
    .set({ status: "scheduled", scheduledAt: new Date() })
    .where(and(eq(schema.posts.id, id), eq(schema.posts.businessId, ws.business.id), sql`${schema.posts.status} in ('draft','scheduled','failed','partly_published')`))
    .returning({ id: schema.posts.id });
  if (p) {
    await enqueue("post.publish", { postId: p.id }, { businessId: ws.business.id, dedupeKey: `post:${p.id}` });
    await audit({ businessId: ws.business.id, actor: ws.user.id, action: "post.publish_now", target: p.id });
  }
  revalidatePath("/app/content");
}

export async function deletePost(form: FormData) {
  const ws = await authorize("content.edit");
  await db.delete(schema.posts).where(and(eq(schema.posts.id, str(form, "id", 60)), eq(schema.posts.businessId, ws.business.id), sql`${schema.posts.status} <> 'publishing'`));
  revalidatePath("/app/content");
}

// ---------------------------------------------------------------- ads and segments

export async function createSegment(_: FormState, form: FormData): Promise<FormState> {
  return guard(async () => {
    const ws = await authorize("ads.edit");
    const name = str(form, "name", 80);
    if (!name) return { error: "Name the group." };
    const minRaw = str(form, "minValue", 40);
    const minValue = minRaw ? parseMoney(minRaw) : 0;
    if (minValue === null) return { error: "Minimum spend must be a number in naira." };
    const lastSeenDays = Math.floor(num(form, "lastSeenDays"));
    if (!Number.isFinite(lastSeenDays) || lastSeenDays < 0 || lastSeenDays > 3650) return { error: "Last seen must be a number of days." };
    const rule: SegmentRule = {
      stage: form.getAll("stage").map(String).filter((s) => ["lead", "prospect", "customer", "vip", "lost"].includes(s)),
      tags: list(str(form, "tags", 400)).slice(0, 10),
      ...(minValue ? { minValue } : {}),
      ...(lastSeenDays ? { lastSeenDays } : {}),
      consentOnly: form.get("consentOnly") === "on",
    };
    await db.insert(schema.segments).values({ businessId: ws.business.id, name, rule });
    const [c] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.contacts).where(segmentWhere(ws.business.id, rule));
    revalidatePath("/app/ads");
    return { ok: `Saved "${name}": ${c?.n ?? 0} customers match today.` };
  });
}

export async function deleteSegment(form: FormData) {
  const ws = await authorize("ads.edit");
  await db.delete(schema.segments).where(and(eq(schema.segments.id, str(form, "id", 60)), eq(schema.segments.businessId, ws.business.id)));
  revalidatePath("/app/ads");
}

export async function createCampaign(_: FormState, form: FormData): Promise<FormState> {
  return guard(async () => {
    const ws = await authorize("ads.edit");
    const name = str(form, "name", 120);
    if (!name) return { error: "Name the campaign." };
    const objective = ["messages", "retarget", "traffic"].includes(str(form, "objective")) ? str(form, "objective") : "messages";
    const dailyBudget = parseMoney(str(form, "dailyBudget", 40));
    if (!dailyBudget) return { error: "Type a daily budget in naira, like 5000." };
    const productId = str(form, "productId", 60) || null;
    const segmentId = str(form, "segmentId", 60) || null;
    if (productId) {
      const [p] = await db.select({ id: schema.products.id }).from(schema.products).where(and(eq(schema.products.id, productId), eq(schema.products.businessId, ws.business.id)));
      if (!p) return { error: "That product was not found." };
    }
    if (segmentId) {
      const [s] = await db.select({ id: schema.segments.id }).from(schema.segments).where(and(eq(schema.segments.id, segmentId), eq(schema.segments.businessId, ws.business.id)));
      if (!s) return { error: "That customer group was not found." };
    }
    if (objective === "retarget" && !segmentId) return { error: "Retargeting needs a customer group." };
    const creative = await draftCreative(ws.business.id, productId, objective);
    await db.insert(schema.adCampaigns).values({ businessId: ws.business.id, name, objective, productId, segmentId, dailyBudget, currency: ws.business.currency, creative, status: "awaiting_approval" });
    await audit({ businessId: ws.business.id, actor: ws.user.id, action: "ads.campaign.create", detail: { name, dailyBudget } });
    revalidatePath("/app/ads");
    return { ok: "Drafted. Check the wording below, then a person with approval rights can launch it." };
  });
}

export async function approveCampaign(_: FormState, form: FormData): Promise<FormState> {
  return guard(async () => {
    const ws = await authorize("ads.approve");
    const id = str(form, "id", 60);
    const [c] = await db.select().from(schema.adCampaigns).where(and(eq(schema.adCampaigns.id, id), eq(schema.adCampaigns.businessId, ws.business.id)));
    if (!c) return { error: "Campaign not found." };
    if (c.status === "active") return { error: "It is already running." };
    try {
      await launchCampaign(c.id, ws.user.id);
    } catch (e) {
      await db.update(schema.adCampaigns).set({ status: "error" }).where(eq(schema.adCampaigns.id, c.id));
      revalidatePath("/app/ads");
      return { error: `Could not launch: ${msg(e)}` };
    }
    await audit({ accountId: ws.account.id, businessId: ws.business.id, actor: ws.user.id, action: "ads.campaign.approve", target: c.id, detail: { dailyBudget: c.dailyBudget } });
    revalidatePath("/app/ads");
    return { ok: "Approved and launched." };
  });
}

export async function pauseCampaign(form: FormData) {
  const ws = await authorize("ads.edit");
  const [c] = await db.select().from(schema.adCampaigns).where(and(eq(schema.adCampaigns.id, str(form, "id", 60)), eq(schema.adCampaigns.businessId, ws.business.id)));
  if (!c) return;
  const campaignId = (c.externalIds as { campaignId?: string }).campaignId;
  const token = businessKeys(ws.business).metaAdsToken;
  if (campaignId) {
    await platformFetch(`https://graph.facebook.com/${env.graphVersion}/${campaignId}`, { body: { status: "PAUSED" }, headers: { authorization: `Bearer ${token ?? ""}` } }).catch((e) => console.error("[ads.pause]", e));
  }
  await db.update(schema.adCampaigns).set({ status: "paused" }).where(eq(schema.adCampaigns.id, c.id));
  await audit({ businessId: ws.business.id, actor: ws.user.id, action: "ads.campaign.pause", target: c.id });
  revalidatePath("/app/ads");
}

// ---------------------------------------------------------------- team

const hashToken = (t: string) => createHash("sha256").update(t).digest("hex");

async function ownerCount(accountId: string) {
  const [r] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.memberships).where(and(eq(schema.memberships.accountId, accountId), eq(schema.memberships.role, "owner")));
  return r?.n ?? 0;
}

export async function changeRole(_: FormState, form: FormData): Promise<FormState> {
  return guard(async () => {
    const ws = await authorize("team.manage");
    const userId = str(form, "userId", 60);
    const role = str(form, "role", 20);
    if (!isRole(role)) return { error: "Pick a role." };
    const [m] = await db.select().from(schema.memberships).where(and(eq(schema.memberships.accountId, ws.account.id), eq(schema.memberships.userId, userId)));
    if (!m) return { error: "That person is not on this account." };
    if ((role === "owner" || m.role === "owner") && ws.role !== "owner") return { error: "Only an owner can make or change an owner." };
    if (m.role === "owner" && role !== "owner" && (await ownerCount(ws.account.id)) <= 1) return { error: "The account needs at least one owner." };
    await db.update(schema.memberships).set({ role }).where(and(eq(schema.memberships.accountId, ws.account.id), eq(schema.memberships.userId, userId)));
    await audit({ accountId: ws.account.id, actor: ws.user.id, action: "team.role", target: userId, detail: { from: m.role, to: role } });
    revalidatePath("/app/team");
    return { ok: "Role changed" };
  });
}

export async function removeMember(_: FormState, form: FormData): Promise<FormState> {
  return guard(async () => {
    const ws = await authorize("team.manage");
    const userId = str(form, "userId", 60);
    if (userId === ws.user.id) return { error: "You can't remove yourself." };
    const [m] = await db.select().from(schema.memberships).where(and(eq(schema.memberships.accountId, ws.account.id), eq(schema.memberships.userId, userId)));
    if (!m) return { error: "That person is not on this account." };
    if (m.role === "owner" && ws.role !== "owner") return { error: "Only an owner can remove an owner." };
    if (m.role === "owner" && (await ownerCount(ws.account.id)) <= 1) return { error: "The account needs at least one owner." };
    await db.delete(schema.memberships).where(and(eq(schema.memberships.accountId, ws.account.id), eq(schema.memberships.userId, userId)));
    await audit({ accountId: ws.account.id, actor: ws.user.id, action: "team.remove", target: userId });
    revalidatePath("/app/team");
    return { ok: "Removed" };
  });
}

export async function inviteMember(_: OnceState, form: FormData): Promise<OnceState> {
  return guard(async () => {
    const ws = await authorize("team.manage");
    const email = str(form, "email", 200).toLowerCase();
    const role = str(form, "role", 20);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { error: "Type a valid email address." };
    if (!isRole(role)) return { error: "Pick a role." };
    if (role === "owner" && ws.role !== "owner") return { error: "Only an owner can invite another owner." };
    const existing = await findUserByEmail(email);
    if (existing) {
      const [m] = await db.select().from(schema.memberships).where(and(eq(schema.memberships.accountId, ws.account.id), eq(schema.memberships.userId, existing.id)));
      if (m) return { error: "That person is already on the team." };
    }
    const token = randomBytes(24).toString("base64url");
    await db.insert(schema.invites).values({ accountId: ws.account.id, email, role, tokenHash: hashToken(token), expiresAt: new Date(Date.now() + 7 * 86400_000) });
    await audit({ accountId: ws.account.id, actor: ws.user.id, action: "team.invite", detail: { email, role } });
    revalidatePath("/app/team");
    return { ok: `Invite ready for ${email}. Send them this link (it works once, for 7 days).`, once: [{ label: "Invite link", value: `${env.appUrl}/invite/${token}` }] };
  });
}

export async function revokeInvite(form: FormData) {
  const ws = await authorize("team.manage");
  await db.delete(schema.invites).where(and(eq(schema.invites.id, str(form, "id", 60)), eq(schema.invites.accountId, ws.account.id), isNull(schema.invites.acceptedAt)));
  revalidatePath("/app/team");
}

/** Public: someone opens an invite link, sets a name and password (or confirms theirs) and joins. */
export async function acceptInvite(_: FormState, form: FormData): Promise<FormState> {
  if (!(await rateLimit(`invite:${await clientKey()}`, 20, 15 * 60_000, { failClosed: true }))) return { error: "Too many attempts. Try again in 15 minutes." };
  const token = str(form, "token", 200);
  const [inv] = await db.select().from(schema.invites).where(eq(schema.invites.tokenHash, hashToken(token)));
  if (!inv || inv.acceptedAt) return { error: "This invite has already been used or does not exist." };
  if (inv.expiresAt < new Date()) return { error: "This invite has expired. Ask for a new one." };
  const password = String(form.get("password") ?? "");
  let user = await findUserByEmail(inv.email);
  if (user) {
    if (!(await checkPassword(password, user.passwordHash))) return { error: "You already have a Seseo account: type its password to join." };
  } else {
    const name = str(form, "name", 120);
    if (name.length < 2) return { error: "Your name, please." };
    const pw = passwordProblem(password);
    if (pw) return { error: pw };
    [user] = await db.insert(schema.users).values({ email: inv.email, name, passwordHash: await hashPassword(password) }).returning();
  }
  // Mark used first, so the same link can't be accepted twice at once.
  const [claimed] = await db
    .update(schema.invites)
    .set({ acceptedAt: new Date() })
    .where(and(eq(schema.invites.id, inv.id), isNull(schema.invites.acceptedAt)))
    .returning({ id: schema.invites.id });
  if (!claimed) return { error: "This invite has already been used." };
  await db.insert(schema.memberships).values({ userId: user.id, accountId: inv.accountId, role: isRole(inv.role) ? inv.role : "agent" }).onConflictDoNothing();
  await startSession(user);
  await audit({ accountId: inv.accountId, actor: user.id, action: "team.join", detail: { role: inv.role } });
  redirect("/app");
}

// ---------------------------------------------------------------- settings

const CURRENCIES = ["NGN", "GHS", "KES", "ZAR", "USD", "GBP", "EUR"];

export async function saveBusiness(_: FormState, form: FormData): Promise<FormState> {
  return guard(async () => {
    const ws = await authorize("business.manage");
    const name = str(form, "name", 120);
    if (name.length < 2) return { error: "Name the business." };
    const industry = str(form, "industry", 40) || ws.business.industry;
    const currency = str(form, "currency", 3).toUpperCase();
    const timezone = str(form, "timezone", 60);
    if (!CURRENCIES.includes(currency)) return { error: "Pick a currency." };
    try {
      new Intl.DateTimeFormat("en", { timeZone: timezone });
    } catch {
      return { error: "Pick a time zone." };
    }
    const brandColor = str(form, "brandColor", 9);
    if (brandColor && !/^#[0-9a-fA-F]{6}$/.test(brandColor)) return { error: "Brand colour must look like #1D4ED8." };
    const logoUrl = str(form, "logoUrl", 500);
    if (logoUrl && !/^https:\/\//.test(logoUrl)) return { error: "The logo address must start with https://" };
    await db
      .update(schema.businesses)
      .set({ name, industry, currency, timezone, brandColor: brandColor || null, logoUrl: logoUrl || null, updatedAt: new Date() })
      .where(eq(schema.businesses.id, ws.business.id));
    await audit({ accountId: ws.account.id, businessId: ws.business.id, actor: ws.user.id, action: "business.update" });
    revalidatePath("/app", "layout");
    return { ok: "Saved" };
  });
}

export async function saveBrief(_: FormState, form: FormData): Promise<FormState> {
  return guard(async () => {
    const ws = await authorize("business.manage");
    const waRaw = str(form, "whatsapp", 30);
    const whatsapp = waRaw ? normalizePhone(waRaw) : null;
    if (waRaw && !whatsapp) return { error: "That WhatsApp number doesn't look right. Use the form 0803 123 4567 or +234…" };
    const email = str(form, "email", 200).toLowerCase();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { error: "Type a valid email address." };
    const hour = Math.floor(num(form, "hour", 7));
    if (!Number.isFinite(hour) || hour < 0 || hour > 23) return { error: "Pick an hour from 0 to 23." };
    const template = str(form, "template", 120);
    await db
      .update(schema.businesses)
      .set({ briefTo: { ...(whatsapp ? { whatsapp } : {}), ...(email ? { email } : {}), ...(template ? { template } : {}) }, briefHour: hour })
      .where(eq(schema.businesses.id, ws.business.id));
    await audit({ businessId: ws.business.id, actor: ws.user.id, action: "business.brief" });
    revalidatePath("/app/settings");
    return { ok: "Saved. The next brief goes out at that hour." };
  });
}

const KEY_FIELDS = ["paystackSecret", "flutterwaveSecret", "flutterwaveHash", "metaAdsToken", "metaAdAccountId", "metaDatasetId"] as const;

/** Payment and ads keys, sealed. A blank field keeps the saved value; tick "remove" to clear one. */
export async function saveKeys(_: FormState, form: FormData): Promise<FormState> {
  return guard(async () => {
    const ws = await authorize("business.manage");
    const keys = { ...businessKeys(ws.business) };
    const changed: string[] = [];
    for (const k of KEY_FIELDS) {
      const v = str(form, k, 2000);
      if (form.get(`clear_${k}`) === "on") {
        delete keys[k];
        changed.push(`-${k}`);
      } else if (v) {
        if (k === "paystackSecret" && !/^sk_(live|test)_/.test(v)) return { error: "A Paystack secret key starts with sk_live_ or sk_test_." };
        if (k === "flutterwaveSecret" && !/^FLWSECK/.test(v)) return { error: "A Flutterwave secret key starts with FLWSECK." };
        keys[k] = k === "metaAdAccountId" ? v.replace(/^act_/, "") : v;
        changed.push(k);
      }
    }
    if (!changed.length) return { ok: "Nothing changed." };
    await db.update(schema.businesses).set({ secrets: seal(JSON.stringify(keys)), updatedAt: new Date() }).where(eq(schema.businesses.id, ws.business.id));
    await audit({ accountId: ws.account.id, businessId: ws.business.id, actor: ws.user.id, action: "business.keys", detail: { changed } });
    revalidatePath("/app/settings");
    return { ok: "Keys saved and locked away." };
  });
}

export async function markPostedAction(form: FormData) {
  const ws = await authorize("content.publish");
  const { markPosted } = await import("@/lib/posts");
  await markPosted(ws.business.id, str(form, "id", 60), str(form, "channelId", 60), str(form, "url", 500) || undefined);
  revalidatePath("/app/content");
}

/** Monthly WhatsApp budget in US dollars (empty = no limit). */
export async function saveWhatsAppBudget(_: FormState, form: FormData): Promise<FormState> {
  return guard(async () => {
    const ws = await authorize("business.manage");
    const raw = str(form, "budget", 20).replace(/[$,\s]/g, "");
    if (raw && !/^\d+(\.\d{1,2})?$/.test(raw)) return { error: "Enter the budget in US dollars, e.g. 50." };
    const micros = raw ? Math.round(Number(raw) * 1_000_000) : null;
    await db.update(schema.businesses).set({ waBudgetMicros: micros, waBudgetAlerted: null }).where(eq(schema.businesses.id, ws.business.id));
    await audit({ businessId: ws.business.id, actor: ws.user.id, action: "whatsapp.budget", detail: { usd: raw || null } });
    revalidatePath("/app/settings");
    return { ok: raw ? `Budget set to US$${raw} a month.` : "No WhatsApp budget limit." };
  });
}
