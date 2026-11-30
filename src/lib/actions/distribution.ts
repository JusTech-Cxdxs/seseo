"use server";

import { and, eq, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { db, schema } from "@/db";
import type { BroadcastOptions } from "@/db/schema";
import { audit } from "@/lib/audit";
import { authorize } from "@/lib/auth";
import { BROADCAST_KINDS, BroadcastError, cancelBroadcast, rollupBroadcast, scheduleBroadcast } from "@/lib/broadcasts";
import { planCalendar, repurposePost } from "@/lib/content-calendar";
import { zonedToUtc } from "@/lib/time";
import type { FormState } from "./auth";

/**
 * Server actions for distribution: broadcasts (/app/broadcasts) and the AI content calendar
 * (/app/content). Every action checks the role and touches only the current business.
 */

const str = (f: FormData, k: string, max = 500) => String(f.get(k) ?? "").trim().slice(0, max);
const msg = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong. Please try again.");

// ---------------------------------------------------------------- broadcasts

export async function saveBroadcast(_: FormState, form: FormData): Promise<FormState> {
  let id: string;
  try {
    const ws = await authorize("ads.edit");
    const name = str(form, "name", 120);
    if (!name) return { error: "Name the broadcast (only your team sees it)." };
    const channelId = str(form, "channelId", 60);
    const [ch] = channelId ? await db.select().from(schema.channels).where(and(eq(schema.channels.id, channelId), eq(schema.channels.businessId, ws.business.id))) : [];
    if (!ch || !(BROADCAST_KINDS as readonly string[]).includes(ch.kind)) return { error: "Pick a WhatsApp, email or SMS channel." };
    const segmentId = str(form, "segmentId", 60) || null;
    if (segmentId) {
      const [s] = await db.select({ id: schema.segments.id }).from(schema.segments).where(and(eq(schema.segments.id, segmentId), eq(schema.segments.businessId, ws.business.id)));
      if (!s) return { error: "That customer group was not found." };
    }
    const templateName = str(form, "templateName", 120).replace(/[^a-z0-9_]/gi, "").toLowerCase() || null;
    const body = str(form, "body", 4000);
    if (ch.kind === "whatsapp" && !templateName) return { error: "WhatsApp broadcasts need the name of an approved template from WhatsApp Manager." };
    if (ch.kind !== "whatsapp" && !body) return { error: "Write the message." };
    const cap = Number(str(form, "frequencyCap", 3) || 2);
    const rate = Number(str(form, "ratePerSecond", 3) || 20);
    const options: BroadcastOptions = {
      templateLanguage: str(form, "templateLanguage", 10) || "en",
      templateParams: str(form, "templateParams", 2000).split(/\r?\n/).map((x) => x.trim()).filter(Boolean).slice(0, 10),
      templateCategory: ["marketing", "utility"].includes(str(form, "templateCategory")) ? str(form, "templateCategory") : "marketing",
      subject: str(form, "subject", 200) || undefined,
      frequencyCap: Number.isFinite(cap) ? Math.max(1, Math.min(14, Math.floor(cap))) : 2,
      ratePerSecond: Number.isFinite(rate) ? Math.max(1, Math.min(80, Math.floor(rate))) : 20,
      allowPartial: form.get("allowPartial") === "on",
    };
    const [b] = await db
      .insert(schema.broadcasts)
      .values({ businessId: ws.business.id, name, channelId: ch.id, segmentId, body, templateName, options, status: "draft", createdBy: ws.user.id })
      .returning({ id: schema.broadcasts.id });
    await audit({ businessId: ws.business.id, actor: ws.user.id, action: "broadcast.create", target: b.id });
    id = b.id;
  } catch (e) {
    return { error: msg(e) };
  }
  redirect(`/app/broadcasts/${id}`);
}

export async function sendBroadcast(_: FormState, form: FormData): Promise<FormState> {
  try {
    const ws = await authorize("ads.edit");
    const id = str(form, "id", 60);
    const day = str(form, "day", 10);
    const time = str(form, "time", 5) || "10:00";
    let at: Date | null = null;
    if (day) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^\d{2}:\d{2}$/.test(time)) return { error: "Pick a date and time." };
      at = zonedToUtc(day, time, ws.business.timezone);
      if (at.getTime() < Date.now() - 60_000) return { error: "That time has passed. Pick a later time, or send now." };
    }
    const r = await scheduleBroadcast(ws.business.id, id, at);
    await audit({ businessId: ws.business.id, actor: ws.user.id, action: at ? "broadcast.schedule" : "broadcast.send", target: id, detail: { recipients: r.recipients } });
    revalidatePath(`/app/broadcasts/${id}`);
    revalidatePath("/app/broadcasts");
    return { ok: at ? `Scheduled for ${r.recipients} customers.` : `Sending to ${r.recipients} customers now.` };
  } catch (e) {
    return { error: e instanceof BroadcastError ? e.message : msg(e) };
  }
}

export async function cancelBroadcastAction(form: FormData) {
  const ws = await authorize("ads.edit");
  const id = str(form, "id", 60);
  if (await cancelBroadcast(ws.business.id, id)) await audit({ businessId: ws.business.id, actor: ws.user.id, action: "broadcast.cancel", target: id });
  revalidatePath(`/app/broadcasts/${id}`);
}

export async function deleteBroadcast(form: FormData) {
  const ws = await authorize("ads.edit");
  await db.delete(schema.broadcasts).where(and(eq(schema.broadcasts.id, str(form, "id", 60)), eq(schema.broadcasts.businessId, ws.business.id), sql`${schema.broadcasts.status} in ('draft','cancelled','failed')`));
  revalidatePath("/app/broadcasts");
  redirect("/app/broadcasts");
}

export async function refreshBroadcast(form: FormData) {
  const ws = await authorize("ads.edit");
  const id = str(form, "id", 60);
  const [b] = await db.select({ id: schema.broadcasts.id }).from(schema.broadcasts).where(and(eq(schema.broadcasts.id, id), eq(schema.broadcasts.businessId, ws.business.id)));
  if (b) await rollupBroadcast(b.id);
  revalidatePath(`/app/broadcasts/${id}`);
}

// ---------------------------------------------------------------- content calendar

export async function planContent(_: FormState, form: FormData): Promise<FormState> {
  try {
    const ws = await authorize("content.edit");
    const span = str(form, "span") === "month" ? 30 : 7;
    const start = str(form, "start", 10) || undefined;
    if (start && !/^\d{4}-\d{2}-\d{2}$/.test(start)) return { error: "Pick a start date." };
    const per = Number(str(form, "postsPerWeek", 2) || 4);
    const r = await planCalendar(ws.business.id, { start, days: span, postsPerWeek: Number.isFinite(per) ? per : 4 });
    await audit({ businessId: ws.business.id, actor: ws.user.id, action: "content.plan", detail: { start: r.start, days: r.days, created: r.created.length } });
    revalidatePath("/app/content");
    const occasions = [...new Set(r.slots.filter((s) => s.occasion).map((s) => s.occasion!.name))];
    if (!r.created.length) return { ok: "Those days are already planned. Pick another start date." };
    return { ok: `${r.created.length} draft posts planned${occasions.length ? `, including ${occasions.join(", ")}` : ""}. Review each one, then schedule it.` };
  } catch (e) {
    return { error: msg(e) };
  }
}

export async function repurposeAction(form: FormData) {
  const ws = await authorize("content.edit");
  const id = str(form, "id", 60);
  await repurposePost(ws.business.id, id);
  await audit({ businessId: ws.business.id, actor: ws.user.id, action: "content.repurpose", target: id });
  revalidatePath("/app/content");
}

/** A planned draft that already has a date and places to post goes on the schedule as it is. */
export async function scheduleDraftPost(form: FormData) {
  const ws = await authorize("content.publish");
  const id = str(form, "id", 60);
  const [u] = await db
    .update(schema.posts)
    .set({ status: "scheduled" })
    .where(
      and(
        eq(schema.posts.id, id),
        eq(schema.posts.businessId, ws.business.id),
        eq(schema.posts.status, "draft"),
        sql`${schema.posts.scheduledAt} > now()`,
        sql`jsonb_array_length(${schema.posts.channelIds}) > 0`,
      ),
    )
    .returning({ id: schema.posts.id });
  if (u) await audit({ businessId: ws.business.id, actor: ws.user.id, action: "post.schedule", target: id });
  revalidatePath("/app/content");
}
