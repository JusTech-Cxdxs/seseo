import { and, eq, gt, sql } from "drizzle-orm";
import { publish } from "@/lib/realtime/publish";
import { db, schema } from "@/db";
import { chat, llmAvailable, textOf, type ContentBlock, type LlmMessage } from "@/lib/ai/llm";
import { adapter } from "@/lib/channels";
import { bumpUsage, handoff, sendMessage, voidDraft } from "@/lib/conversations";
import { env } from "@/lib/env";
import { enqueue } from "@/lib/queue";
import { redact } from "@/lib/redact";
import { loadContext } from "./context";
import { checkReply, containsSecrets, looksLikeInjection, MAX_LENGTH, needsHuman, offTopic, SCOPE_REPLY, SECRETS_WARNING } from "./guardrails";
import { needsApproval, readPlaybook } from "./playbook";
import { detectLanguage } from "./language";
import { handoffText, offlineReply, type Draft } from "./offline";
import { systemPrompt } from "./prompt";
import { runTool, TOOL_DEFS, type ToolOutcome } from "./tools";
import { receiptFromMessage } from "@/lib/sales";
import { customerText, decideVoice, queueTranscripts, transcriptOf, TYPE_IT_TEXT } from "@/lib/voice";

const RECEIPT_TEXT: Record<string, (ref: string) => string> = {
  en: (r) => `Thank you! We've received your receipt for order ${r}. Our team will confirm the transfer with the bank and let you know shortly.`,
  pcm: (r) => `Thank you! We don collect your receipt for order ${r}. Our team go confirm am with bank and tell you soon.`,
  yo: (r) => `Ẹ ṣé! A ti gba ìwé ẹ̀rí ìsanwó yín fún àṣẹ ${r}. Àwọn òṣìṣẹ́ wa yóò jẹ́rìí rẹ̀ pẹ̀lú báńkì láìpẹ́.`,
  ha: (r) => `Na gode! Mun karɓi shaidar biyan ku na oda ${r}. Ma'aikatanmu za su tabbatar da banki nan ba da jimawa ba.`,
  ig: (r) => `Daalụ! Anyị natara akwụkwọ ịkwụ ụgwọ gị maka ọda ${r}. Ndị ọrụ anyị ga-akwado ya na ụlọ akụ n'oge na-adịghị anya.`,
  fr: (r) => `Merci ! Nous avons bien reçu votre reçu pour la commande ${r}. Notre équipe vérifie le virement auprès de la banque.`,
};

/**
 * One agent turn for one conversation: read the new customer messages, decide, act through tools, check
 * the reply against the business rules, then queue it. Runs in the worker as the agent.reply job.
 */
/**
 * One answer to the customer's latest messages. While it works, the dashboard and the website chat show
 * "typing" (a live event at the start, and its end however the run finishes).
 */
export async function runAgent(conversationId: string, opts: { commentId?: string } = {}) {
  const typing = { businessId: "" };
  try {
    return await answer(conversationId, opts, typing);
  } finally {
    if (typing.businessId) await publish(typing.businessId, "typing", { c: conversationId, on: false });
  }
}

async function answer(conversationId: string, opts: { commentId?: string }, typing: { businessId: string }) {
  const ctx = await loadContext(conversationId);
  if (!ctx) return { skipped: "conversation gone" };
  const { conv, business, channel } = ctx;
  if (!business.agentEnabled) return { skipped: "agent switched off for this business" };
  // Platform billing: paused while the account is read-only; above the monthly reply limit every reply waits for approval.
  const { agentGate } = await import("@/lib/billing/core");
  const gate = await agentGate(business.id);
  if (gate.paused) return { skipped: gate.reason };
  if (conv.mode === "human") return { skipped: "a person is handling this chat" };

  // The customer messages since our last reply (drafts nobody approved don't count as replies).
  const lastOut = [...ctx.history].reverse().findIndex((m) => m.direction === "out" && m.status !== "draft" && m.status !== "discarded");
  const pending = (lastOut === -1 ? ctx.history : ctx.history.slice(ctx.history.length - lastOut)).filter((m) => m.direction === "in");
  if (!pending.length) return { skipped: "nothing new" };
  typing.businessId = business.id;
  await publish(business.id, "typing", { c: conversationId, on: true });
  const text = pending.map((m) => customerText(m)).join("\n").trim();
  const buttonId = (pending.at(-1)?.meta as { buttonId?: string } | undefined)?.buttonId;
  const lang = ctx.contact.language && ctx.contact.language !== "en" ? (ctx.contact.language as ReturnType<typeof detectLanguage>) : detectLanguage(text);

  // Voice notes: wait for the transcript, or ask them to type (and hand over after two in a row).
  const voice = decideVoice(pending, ctx.history);
  if (voice.action === "wait") {
    await queueTranscripts(business.id, conversationId, voice.messageIds);
    return { waiting: "transcript" };
  }
  if (voice.action === "handoff") {
    await handoff(conversationId, "Customer is sending voice notes and they can't be transcribed", 1);
    await sendMessage(conversationId, { text: handoffText(lang) }, { author: "ai", meta: { guard: "voice_handoff" } });
    return { handedOff: "voice notes" };
  }
  if (voice.action === "ask_to_type") {
    await sendMessage(conversationId, { text: TYPE_IT_TEXT[lang] ?? TYPE_IT_TEXT.en }, { author: "ai", meta: { guard: "voice_note" } });
    await db.update(schema.conversations).set({ status: "waiting_customer" }).where(eq(schema.conversations.id, conversationId));
    return { askedToType: true };
  }
  const started = Date.now();
  const notes: string[] = [];

  if (containsSecrets(text)) {
    await sendMessage(conversationId, { text: SECRETS_WARNING }, { author: "ai", meta: { guard: "secrets" } });
    notes.push("secrets warning");
  }
  if (looksLikeInjection(text)) notes.push("possible prompt injection");

  // A transfer receipt for an unpaid order: file it for a person to check, tell the customer, stop here.
  const last = pending.at(-1)!;
  const receipt = await receiptFromMessage({ businessId: business.id, contactId: ctx.contact.id, messageId: last.id, text: last.body, attachments: last.attachments });
  if (receipt) {
    const { formatMoney } = await import("@/lib/money");
    await sendMessage(
      conversationId,
      { text: RECEIPT_TEXT[lang]?.(receipt.order.reference) ?? RECEIPT_TEXT.en(receipt.order.reference) },
      { author: "ai", meta: { guard: "transfer_receipt", paymentReference: receipt.payment.reference } },
    );
    const { notifyOwner } = await import("@/lib/notify");
    await notifyOwner(business.id, "Transfer to confirm", `🏦 ${ctx.contact.name ?? "A customer"} sent a transfer receipt for order ${receipt.order.reference} (${formatMoney(receipt.payment.amount, receipt.order.currency)}). Check your bank, then confirm it under Orders & payments → Transfers to confirm.`);
    await db.update(schema.conversations).set({ status: "waiting_customer" }).where(eq(schema.conversations.id, conversationId));
    return { receipt: receipt.payment.reference };
  }

  const human = needsHuman(text, ctx.playbook.handoffKeywords);
  if (human && !buttonId) {
    await handoff(conversationId, human.reason, human.priority);
    if (conv.kind !== "comment") await sendMessage(conversationId, { text: handoffText(lang) }, { author: "ai", meta: { guard: "handoff", reason: human.reason } });
    return { handedOff: human.reason };
  }

  // A newer customer message makes an older unapproved draft stale.
  const stale = await db.execute<{ id: string }>(sql`update messages set status = 'discarded', meta = meta || '{"stale":true}'::jsonb where conversation_id = ${conversationId} and status = 'draft' returning id`);
  for (const r of stale.rows) await voidDraft(r.id);

  // WhatsApp allows business-scoped assistants only: decline general-purpose requests without the model.
  const businessWords = [ctx.business.name, ...ctx.products.flatMap((p) => [p.name, p.category ?? ""]), ...ctx.knowledge.map((k) => k.title)];
  if (!buttonId && offTopic(text, businessWords)) {
    const reply = (SCOPE_REPLY[lang] ?? SCOPE_REPLY.en)(ctx.business.name);
    await sendMessage(conversationId, { text: reply }, { author: "ai", meta: { guard: "out_of_scope" } });
    await db.update(schema.conversations).set({ status: "waiting_customer" }).where(eq(schema.conversations.id, conversationId));
    return { declined: "out of scope" };
  }

  let draft: Draft;
  let model = "rules";
  if (llmAvailable()) {
    try {
      const r = await modelReply(ctx, text, lang);
      draft = r.draft;
      model = r.model;
    } catch (e) {
      console.error("[agent] model failed, using rules", e instanceof Error ? e.message : e);
      notes.push("model unavailable");
      draft = await offlineReply(ctx, text, lang, buttonId);
    }
  } else {
    draft = await offlineReply(ctx, text, lang, buttonId);
  }

  // Final check outside the model.
  const knownAmounts = [
    ...ctx.products.flatMap((p) => [p.price, ...(p.floorPrice ? [p.floorPrice] : [])]),
    ...ctx.orders.flatMap((o) => [o.total, o.paid, o.total - o.paid, o.subtotal, o.discount, ...o.schedule.map((s) => s.amount)]),
    ...ctx.payments.map((p) => p.amount),
    ...draft.outcomes.flatMap((o) => o.amounts ?? []),
  ];
  const allowedHosts = allowedLinkHosts(ctx.playbook.website, draft.outcomes);
  const check = checkReply(draft.message.text, {
    allowedHosts,
    knownAmounts,
    paymentConfirmed: false,
    maxLength: MAX_LENGTH[channel.kind] ?? 1500,
  });
  if (!check.ok) {
    notes.push(`blocked: ${check.reason}`);
    await handoff(conversationId, `Agent reply held back (${check.reason})`, 2);
    await sendMessage(conversationId, { text: handoffText(lang) }, { author: "ai", meta: { guard: check.reason, heldBack: redact(draft.message.text).slice(0, 2000) } });
    return { blocked: check.reason };
  }

  // What this reply created, so a discarded draft can be undone (lib/conversations.ts voidDraft).
  const created: { orders: string[]; bookings: string[]; payments: string[] } = { orders: [], bookings: [], payments: [] };
  draft.tools.forEach((t, i) => {
    const d = (draft.outcomes[i]?.data ?? {}) as { reference?: string; link?: string };
    if (!draft.outcomes[i]?.ok) return;
    if (t.name === "create_order" && d.reference) created.orders.push(d.reference);
    if (t.name === "book" && d.reference) created.bookings.push(d.reference);
    if (t.name === "send_payment_link" && d.link) created.payments.push(d.link);
  });
  const meta = { model, tools: draft.tools, latencyMs: Date.now() - started, lang, notes, created };
  const approval = gate.forceApproval || needsApproval(ctx.playbook, draft.tools.filter((t) => t.ok).map((t) => t.name));
  if (gate.forceApproval) notes.push(gate.reason);
  if (conv.kind === "comment" && opts.commentId) {
    await replyToComment(conversationId, channel.kind, opts.commentId, check.text, ctx.playbook.commentStyle, meta, approval);
  } else if (!draft.handedOff || check.text) {
    await sendMessage(conversationId, { ...draft.message, text: check.text }, { author: "ai", meta: { ...meta, ...(approval ? { awaitingApproval: true } : {}) }, draft: approval });
  }
  if (approval) {
    await bumpUsage(business.id, "aiReplies");
    return { drafted: true, model, tools: draft.tools.map((t) => t.name) };
  }
  await bumpUsage(business.id, "aiReplies");
  await enqueue("contact.summarize", { contactId: ctx.contact.id }, { businessId: business.id, dedupeKey: `summary:${ctx.contact.id}`, runAt: new Date(Date.now() + 10 * 60_000) });
  await db.update(schema.conversations).set({ status: draft.handedOff ? "needs_human" : "waiting_customer" }).where(and(eq(schema.conversations.id, conversationId), eq(schema.conversations.mode, "ai")));
  await planNudge(ctx);
  return { replied: true, model, tools: draft.tools.map((t) => t.name) };
}

function allowedLinkHosts(website: string, outcomes: ToolOutcome[]) {
  const hosts = new Set<string>();
  const add = (u: string) => {
    try {
      hosts.add(new URL(u).hostname.toLowerCase());
    } catch {}
  };
  add(env.appUrl);
  if (website) add(website.startsWith("http") ? website : `https://${website}`);
  for (const o of outcomes) for (const l of o.links ?? []) add(l);
  // The payment pages Paystack and Flutterwave links open on.
  ["checkout.paystack.com", "paystack.com", "paystack.shop", "checkout.flutterwave.com", "flutterwave.com"].forEach((h) => hosts.add(h));
  return [...hosts];
}

/** Comments: a short public reply, and the real answer in a private message (where the platform allows). */
async function replyToComment(conversationId: string, kind: string, commentId: string, text: string, style: string, meta: Record<string, unknown>, draft = false) {
  if (style === "off") return;
  const a = adapter(kind);
  if (!a.privateReply && !a.capabilities.dm) {
    // LinkedIn: no private messages for apps. Answer in public (just the invitation if the business
    // prefers not to answer in public) and invite them to WhatsApp, email or the website.
    const [conv] = await db.select({ businessId: schema.conversations.businessId }).from(schema.conversations).where(eq(schema.conversations.id, conversationId));
    const [biz] = conv ? await db.select({ playbook: schema.businesses.playbook }).from(schema.businesses).where(eq(schema.businesses.id, conv.businessId)) : [];
    const { contactInvite, withInvite } = await import("@/lib/channels/linkedin");
    const invite = conv ? await contactInvite(conv.businessId, readPlaybook(biz?.playbook).website) : "";
    await sendMessage(conversationId, { text: withInvite(style === "dm_only" ? "Thank you!" : text, invite) }, { author: "ai", meta: { ...meta, publicOnly: true }, commentId, draft });
    return;
  }
  if (style !== "dm_only") {
    const pub = style === "reply_only" ? text : "Thank you! We've sent you a message with the details 📩";
    await sendMessage(conversationId, { text: pub }, { author: "ai", meta, commentId, draft });
  }
  if (style !== "reply_only" && a.privateReply) {
    await sendMessage(conversationId, { text }, { author: "ai", meta, commentId, privateReply: true, draft });
  }
}

/** A gentle follow-up if the chat goes quiet without a sale or booking. */
async function planNudge(ctx: NonNullable<Awaited<ReturnType<typeof loadContext>>>) {
  const hours = ctx.playbook.nudgeAfterHours;
  if (!hours || ctx.conv.kind === "comment") return;
  await db.execute(sql`update follow_ups set status = 'cancelled', result = 'replaced' where contact_id = ${ctx.contact.id} and kind = 'nudge' and status = 'pending'`);
  const recentNudges = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.followUps)
    .where(and(eq(schema.followUps.contactId, ctx.contact.id), eq(schema.followUps.kind, "nudge"), eq(schema.followUps.status, "sent"), gt(schema.followUps.dueAt, new Date(Date.now() - 14 * 86400_000))));
  if ((recentNudges[0]?.n ?? 0) >= 2) return; // never more than two nudges in two weeks
  // Inside the messaging window where there is one, so the nudge is a free service message.
  const window = adapter(ctx.channel.kind).windowHours;
  const delay = Math.min(hours, window ? window - 1 : hours);
  await db.insert(schema.followUps).values({
    businessId: ctx.business.id,
    contactId: ctx.contact.id,
    conversationId: ctx.conv.id,
    kind: "nudge",
    dueAt: new Date(Date.now() + delay * 3600_000),
    brief: "They went quiet. Check in kindly, remind them of what they were looking at, and offer to help them decide. One short message.",
    cancelOn: ["replied", "paid", "booked"],
    createdBy: "ai",
  });
}

/** The model's turn, with up to six tool calls. */
async function modelReply(ctx: NonNullable<Awaited<ReturnType<typeof loadContext>>>, text: string, lang: ReturnType<typeof detectLanguage>) {
  const system = systemPrompt(ctx, lang);
  const messages: LlmMessage[] = [];
  for (const m of ctx.history.slice(-16).filter((x) => x.status !== "draft")) {
    const role = m.direction === "in" ? "user" : "assistant";
    const content = m.direction === "in" ? `<customer>${transcriptOf(m) ? `(voice note) ${customerText(m)}` : m.body}</customer>` : m.body;
    const last = messages.at(-1);
    if (last && last.role === role && typeof last.content === "string") last.content += `\n${content}`;
    else messages.push({ role, content });
  }
  if (!messages.length || messages[0].role !== "user") messages.unshift({ role: "user", content: `<customer>${text}</customer>` });
  if (messages.at(-1)?.role !== "user") messages.push({ role: "user", content: `<customer>${text}</customer>` });

  const tools: Draft["tools"] = [];
  const outcomes: ToolOutcome[] = [];
  let handedOff = false;
  let usedModel = "";
  for (let step = 0; step < 6; step++) {
    const r = await chat({ system, messages, tools: TOOL_DEFS, maxTokens: 900 });
    usedModel = r.model;
    await bumpUsage(ctx.business.id, "outbound", r.usage).catch(() => {});
    const uses = r.content.filter((b): b is Extract<ContentBlock, { type: "tool_use" }> => b.type === "tool_use");
    if (!uses.length || r.stopReason !== "tool_use") {
      return { draft: { message: { text: textOf(r.content) }, tools, outcomes, handedOff }, model: usedModel };
    }
    messages.push({ role: "assistant", content: r.content });
    const results: ContentBlock[] = [];
    for (const u of uses) {
      const out = await runTool(u.name, u.input ?? {}, ctx);
      tools.push({ name: u.name, ok: out.ok });
      outcomes.push(out);
      if (out.handedOff) handedOff = true;
      results.push({ type: "tool_result", tool_use_id: u.id, content: JSON.stringify(out.data).slice(0, 6000), is_error: !out.ok });
    }
    messages.push({ role: "user", content: results });
  }
  return { draft: { message: { text: "Let me get a colleague to confirm that for you." }, tools, outcomes, handedOff }, model: usedModel };
}

/** Writes a follow-up message from its brief (model when available, otherwise the brief's own words). */
export async function writeFollowUp(conversationId: string, brief: string) {
  const ctx = await loadContext(conversationId);
  if (!ctx) return null;
  const lang = (ctx.contact.language as ReturnType<typeof detectLanguage>) || "en";
  if (!llmAvailable()) {
    const name = ctx.contact.name?.split(" ")[0];
    return `Hi${name ? ` ${name}` : ""}, it's ${ctx.playbook.agentName} from ${ctx.business.name}. ${brief.replace(/^(Gently remind them|Remind them|Ask|Check in kindly)[^.]*?(about|of)?\s*/i, "Just a reminder about ").replace(/\bthey\b/gi, "you").replace(/\btheir\b/gi, "your")}`.slice(0, 900);
  }
  const r = await chat({
    system: systemPrompt(ctx, lang) + "\n\nWrite ONE short follow-up message to send now. No tools. Output only the message.",
    messages: [{ role: "user", content: `Follow-up brief (from ${ctx.business.name}, not from the customer): ${brief}` }],
    fast: true,
    maxTokens: 300,
  });
  return textOf(r.content);
}
