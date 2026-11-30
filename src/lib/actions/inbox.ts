"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { publish } from "@/lib/realtime/publish";
import { db, schema } from "@/db";
import { authorize } from "@/lib/auth";
import { audit } from "@/lib/audit";
import { approveDraft, discardDraft, sendMessage, setMode } from "@/lib/conversations";
import { enqueue } from "@/lib/queue";
import type { FormState } from "./auth";

async function ownConversation(businessId: string, id: string) {
  const [c] = await db.select().from(schema.conversations).where(and(eq(schema.conversations.id, id), eq(schema.conversations.businessId, businessId)));
  if (!c) throw new Error("Conversation not found");
  return c;
}

/** A person writes. Writing takes the chat over from the agent until "Hand back to agent". */
export async function reply(_: FormState, form: FormData): Promise<FormState> {
  const ws = await authorize("inbox.reply");
  const id = String(form.get("conversationId"));
  const text = String(form.get("text") ?? "").trim();
  if (!text) return { error: "Write a message first." };
  if (text.length > 4000) return { error: "That message is too long." };
  const conv = await ownConversation(ws.business.id, id);
  await setMode(conv.id, "human", ws.user.id);
  await sendMessage(conv.id, { text }, { author: "human", userId: ws.user.id });
  await db.update(schema.conversations).set({ status: "waiting_customer" }).where(eq(schema.conversations.id, conv.id));
  revalidatePath(`/app/c/${id}`);
  return { ok: "Sent" };
}

export async function takeOver(form: FormData) {
  const ws = await authorize("inbox.reply");
  const conv = await ownConversation(ws.business.id, String(form.get("conversationId")));
  await setMode(conv.id, "human", ws.user.id);
  await audit({ businessId: ws.business.id, actor: ws.user.id, action: "conversation.take_over", target: conv.id });
  revalidatePath(`/app/c/${conv.id}`);
}

export async function handBack(form: FormData) {
  const ws = await authorize("inbox.reply");
  const conv = await ownConversation(ws.business.id, String(form.get("conversationId")));
  await setMode(conv.id, "ai");
  await db.update(schema.conversations).set({ status: "open", handoffReason: null, priority: 0 }).where(eq(schema.conversations.id, conv.id));
  await publish(conv.businessId, "conversation.updated", { c: conv.id, status: "open" });
  // If the customer is waiting on an answer, let the agent pick it up now.
  await enqueue("agent.reply", { conversationId: conv.id }, { businessId: ws.business.id, lockKey: `conv:${conv.id}`, dedupeKey: `reply:${conv.id}` });
  await audit({ businessId: ws.business.id, actor: ws.user.id, action: "conversation.hand_back", target: conv.id });
  revalidatePath(`/app/c/${conv.id}`);
}

export async function closeConversation(form: FormData) {
  const ws = await authorize("inbox.reply");
  const conv = await ownConversation(ws.business.id, String(form.get("conversationId")));
  await db.update(schema.conversations).set({ status: "closed", unread: 0 }).where(eq(schema.conversations.id, conv.id));
  await publish(conv.businessId, "conversation.updated", { c: conv.id, status: "closed" });
  revalidatePath("/app");
}

export async function addNote(_: FormState, form: FormData): Promise<FormState> {
  const ws = await authorize("inbox.read");
  const conv = await ownConversation(ws.business.id, String(form.get("conversationId")));
  const body = String(form.get("body") ?? "").trim().slice(0, 2000);
  if (!body) return { error: "Write a note." };
  await db.insert(schema.notes).values({ businessId: ws.business.id, conversationId: conv.id, userId: ws.user.id, body });
  revalidatePath(`/app/c/${conv.id}`);
  return { ok: "Note saved" };
}

/** Teach the agent from a real chat: the answer a person gave becomes a learned answer once approved. */
export async function saveAsAnswer(form: FormData) {
  const ws = await authorize("agent.train");
  const msg = await db.select().from(schema.messages).where(and(eq(schema.messages.id, String(form.get("messageId"))), eq(schema.messages.businessId, ws.business.id)));
  if (!msg[0]) return;
  await db.insert(schema.knowledge).values({ businessId: ws.business.id, title: String(form.get("title") ?? "Answer from a chat").slice(0, 120) || "Answer from a chat", body: msg[0].body, origin: "learned", approved: false });
  revalidatePath("/app/agent");
}

/** Outside WhatsApp's 24-hour window only an approved template can open the conversation again. */
export async function sendTemplate(_: FormState, form: FormData): Promise<FormState> {
  const ws = await authorize("inbox.reply");
  const conv = await ownConversation(ws.business.id, String(form.get("conversationId")));
  const name = String(form.get("template") ?? "").trim();
  if (!/^[a-z0-9_]{1,512}$/.test(name)) return { error: "Pick an approved template." };
  const params = String(form.get("params") ?? "")
    .split("\n")
    .map((x) => x.trim())
    .filter(Boolean)
    .slice(0, 10);
  const language = String(form.get("language") ?? "en").trim() || "en";
  await setMode(conv.id, "human", ws.user.id);
  await sendMessage(conv.id, { text: `[template ${name}] ${params.join(" · ")}`.trim(), template: { name, language, params } }, { author: "human", userId: ws.user.id });
  revalidatePath(`/app/c/${conv.id}`);
  return { ok: "Template sent" };
}

export async function assign(form: FormData) {
  const ws = await authorize("inbox.assign");
  const conv = await ownConversation(ws.business.id, String(form.get("conversationId")));
  const userId = String(form.get("userId") ?? "");
  const allowed = await db.select({ userId: schema.memberships.userId }).from(schema.memberships).where(eq(schema.memberships.accountId, ws.account.id));
  if (userId && !allowed.some((a) => a.userId === userId)) return;
  await db.update(schema.conversations).set({ assigneeId: userId || null }).where(eq(schema.conversations.id, conv.id));
  await publish(conv.businessId, "conversation.updated", { c: conv.id, assigned: !!userId });
  await audit({ businessId: ws.business.id, actor: ws.user.id, action: "conversation.assign", target: conv.id, detail: { to: userId || null } });
  revalidatePath(`/app/c/${conv.id}`);
}


/** Approve the agent's draft as written, or after editing it. */
export async function approveDraftAction(form: FormData) {
  const ws = await authorize("inbox.reply");
  const text = String(form.get("text") ?? "").slice(0, 4000);
  const m = await approveDraft(String(form.get("messageId")), ws.business.id, ws.user.id, text || undefined);
  if (m) {
    await audit({ businessId: ws.business.id, actor: ws.user.id, action: m.edited ? "draft.edit_and_send" : "draft.approve", target: m.id });
    revalidatePath(`/app/c/${m.conversationId}`);
  }
}

export async function discardDraftAction(form: FormData) {
  const ws = await authorize("inbox.reply");
  const m = await discardDraft(String(form.get("messageId")), ws.business.id, ws.user.id);
  if (m) {
    await audit({ businessId: ws.business.id, actor: ws.user.id, action: "draft.discard", target: m.id });
    revalidatePath(`/app/c/${m.conversationId}`);
  }
}
