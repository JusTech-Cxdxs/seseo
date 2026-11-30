import { and, eq } from "drizzle-orm";
import { db, schema } from "@/db";
import { formatMoney } from "@/lib/money";
import { nextInstalment } from "@/lib/payments/schedule";
import { addDays } from "@/lib/time";
import type { OutboundMessage } from "@/lib/channels";
import type { AgentContext } from "./context";
import { searchKnowledge, searchProducts } from "./context";
import type { Lang } from "./language";
import { runTool, type ToolOutcome } from "./tools";

/**
 * The agent without a language model: clear rules for the common sales moments (greeting, price,
 * booking, buying, paying, hours). Used when no model key is set, when the model is down, and in tests,
 * so the whole journey always works. Every action goes through the same tools as the model.
 */

type Ctx = NonNullable<AgentContext>;
export type Draft = { message: OutboundMessage; tools: Array<{ name: string; ok: boolean }>; outcomes: ToolOutcome[]; handedOff?: boolean };

const GREET: Record<Lang, (agent: string, biz: string, name?: string | null) => string> = {
  en: (a, b, n) => `Hello${n ? ` ${n}` : ""}! I'm ${a} from ${b}. What are you looking for today?`,
  pcm: (a, b, n) => `How far${n ? ` ${n}` : ""}! Na ${a} from ${b}. Wetin you dey find today?`,
  yo: (a, b, n) => `Ẹ n lẹ${n ? ` ${n}` : ""}! ${a} ni mí láti ${b}. Kí ni ẹ ń wá lónìí?`,
  ha: (a, b, n) => `Sannu${n ? ` ${n}` : ""}! Ni ce ${a} daga ${b}. Me kuke nema yau?`,
  ig: (a, b, n) => `Nnọọ${n ? ` ${n}` : ""}! Abụ m ${a} si ${b}. Gịnị ka ị na-achọ taa?`,
  fr: (a, b, n) => `Bonjour${n ? ` ${n}` : ""} ! Je suis ${a} de ${b}. Que recherchez-vous aujourd'hui ?`,
};

const HANDOFF_TEXT: Record<Lang, string> = {
  en: "I'm bringing in a colleague to help you with this. They'll reply here shortly.",
  pcm: "Make I call my colleague make e help you. E go reply you here soon.",
  yo: "Màá pe ẹnìkan nínú àwọn òṣìṣẹ́ wa láti ràn yín lọ́wọ́. Wọn yóò dáhùn níbí láìpẹ́.",
  ha: "Zan kira abokin aiki ya taimake ku. Zai amsa nan ba da daɗewa ba.",
  ig: "Aga m akpọ onye ọrụ ibe m ka o nyere gị aka. Ọ ga-aza ebe a n'oge na-adịghị anya.",
  fr: "Je fais appel à un collègue pour vous aider. Il vous répondra ici très bientôt.",
};

export const handoffText = (lang: Lang) => HANDOFF_TEXT[lang] ?? HANDOFF_TEXT.en;

const has = (text: string, re: RegExp) => re.test(text);

export async function offlineReply(ctx: Ctx, text: string, lang: Lang, buttonId?: string): Promise<Draft> {
  const tools: Draft["tools"] = [];
  const outcomes: ToolOutcome[] = [];
  const call = async (name: string, input: Record<string, unknown>) => {
    const r = await runTool(name, input, ctx);
    tools.push({ name, ok: r.ok });
    outcomes.push(r);
    return r;
  };
  const cur = ctx.business.currency;
  const t = text.toLowerCase();
  const done = (text: string, extra: Partial<OutboundMessage> = {}, handedOff = false): Draft => ({ message: { text, ...extra }, tools, outcomes, handedOff });

  // Buttons we sent earlier.
  const btn = buttonId ?? "";
  const pending = ctx.facts.find((f) => f.label === "Pending booking");
  if (btn.startsWith("slot:")) return bookSlot(btn.slice(5));
  // They picked a time earlier and we asked for their details: book now if we have them.
  if (pending && ctx.contact.name && (ctx.contact.phone || ctx.contact.email)) return bookSlot(pending.value);
  if (btn.startsWith("buy:")) return buy(btn.slice(4), 1);
  if (btn === "human") {
    await call("handoff_to_human", { reason: "Customer tapped 'Talk to a person'", priority: 1 });
    return done(handoffText(lang), {}, true);
  }
  if (btn.startsWith("book:")) return offerSlots(btn.slice(5), ctx.products.find((p) => p.bookingKind === btn.slice(5))?.id);

  // Paying, balances and instalments.
  const lastAsk = ([...ctx.history].reverse().find((m) => m.direction === "out" && m.status !== "draft")?.meta as { ask?: string } | undefined)?.ask;
  const yes = /^(yes|yeah|yep|ok|okay|sure|go ahead|please do|do it|i agree|abeg do am|no wahala)\b/i.test(t.trim());
  const no = /^(no|nope|not now|no thanks|i'?ll pay|don'?t)\b/i.test(t.trim());
  if (btn === "dva:yes" || (lastAsk === "dva" && yes && !btn)) return transfer(true);
  if (btn === "dva:no" || (lastAsk === "dva" && no && !btn)) {
    const open = ctx.orders.find((o) => o.status === "pending" || o.status === "part_paid");
    return open ? payFor(open.reference, undefined, false) : done("No problem! Let me know whenever you're ready to pay.");
  }
  if (btn === "autodebit:yes" || btn === "autodebit:no" || (lastAsk === "autodebit" && (yes || no) && !btn)) {
    const agree = btn ? btn === "autodebit:yes" : yes;
    const r = await call("auto_debit", { agree });
    if (!r.ok) return done(String(r.data));
    const d = r.data as { on: boolean; card?: string };
    return done(d.on ? `Done! We'll charge your ${d.card} on each due date, and remind you a few days before every charge. Reply "stop auto-debit" any time to turn it off.` : "No problem, you'll get a reminder with a payment link before each due date.");
  }
  if (has(t, /\b(stop|cancel|turn off|disable)\b.{0,12}\bauto[- ]?debit\b/)) {
    await call("auto_debit", { agree: false });
    return done("Auto-debit is off. You'll get a reminder with a payment link before each due date.");
  }
  if (has(t, /\b(how much (do|did) i (still )?(owe|remain|have left)|how much (is |do i have )?(left|remaining|outstanding)|(what'?s|what is|check) my (balance|outstanding)|my balance|balance (remaining|left)|wetin (remain|i still owe)|how much remain|statement)\b/)) {
    const r = await call("my_balance", {});
    if (typeof r.data === "string") return done(lang === "pcm" ? "You no owe anything now. Thank you!" : "You don't owe anything right now. Thank you!");
    const d = r.data as { orders: Array<{ statement: string }>; credit: string | null };
    return done([...d.orders.map((o) => o.statement), ...(d.credit ? [`You also have ${d.credit} credit with us.`] : [])].join("\n"));
  }
  if (has(t, /\b((send|give|share|what'?s|what is)( me)? (your|the|una|my)?\s?(account (number|no|details)|acct( no)?|bank details)|account number|pay by (bank )?transfer|(i|make i) (want to|wan|will|go) transfer)\b/)) {
    return transfer(false);
  }
  const later = t.match(/\b(?:can i|could i|make i|i (?:want|wan) to|let me|i go|i will)\s+pay\b.{0,40}?\b(next month|next week|end of (?:the |this )?month|in (\d{1,2}) (days?|weeks?))\b/) ?? t.match(/\b(?:extend|postpone|shift|move)\b.{0,20}\b(?:payment|instalment|installment|due date)\b.{0,30}?\b(next month|next week|end of (?:the |this )?month|in (\d{1,2}) (days?|weeks?))?/);
  if (later) {
    const open = ctx.orders.find((o) => (o.status === "pending" || o.status === "part_paid") && o.schedule.length);
    const next = open ? nextInstalment(open.schedule) : null;
    const when = later[1];
    if (open && next && when) {
      const target = shiftDay(next.due, when, later[2], later[3]);
      const r = await call("request_reschedule", { order_reference: open.reference, new_date: target, reason: `Customer asked: "${text.slice(0, 120)}"` });
      if (r.ok) {
        const d = r.data as { reference: string; newDue: string; amount: string | null };
        return done(`No problem. Your next payment${d.amount ? ` of ${d.amount}` : ""} for order ${d.reference} is now due ${d.newDue}. I'll remind you before then.`);
      }
      await call("handoff_to_human", { reason: `Customer asks to pay later (${when}): ${String(r.data)}`, priority: 1 });
      return done(lang === "pcm" ? "I don hear you. Make I ask my colleague if we fit move the date; dem go reply you here soon." : "I understand. A colleague will check whether we can move the date and reply here shortly.", {}, true);
    }
    if (open) {
      await call("handoff_to_human", { reason: "Customer asks to pay later", priority: 1 });
      return done("I understand. A colleague will check what's possible and reply here shortly.", {}, true);
    }
  }

  // Moving or cancelling an existing booking.
  if (btn.startsWith("move:")) {
    const [ref, iso] = btn.slice(5).split("@");
    const r = await call("reschedule_booking", { reference: ref, starts_at: iso });
    if (!r.ok) return done(String(r.data));
    const d = r.data as { reference: string; type: string; when: string };
    return done(`Done! Your ${d.type.toLowerCase()} (${d.reference}) is now ${d.when}. I'll remind you before the time.`);
  }
  if (btn.startsWith("cancelbk:")) {
    const r = await call("cancel_booking", { reference: btn.slice(9), reason: "customer asked" });
    return done(r.ok ? `Your booking ${btn.slice(9)} is cancelled. Whenever you're ready, just tell me and I'll book a new time.` : String(r.data));
  }
  if (btn.startsWith("resched:") || has(t, /\b(reschedule|re-schedule|move|change|shift|postpone|cancel)\b.{0,30}\b(booking|appointment|test ?drive|visit|service|inspection|fitting|reservation)\b|\b(i (can'?t|cannot|no fit) (come|make it))\b/)) {
    const mine = await call("my_bookings", {});
    const list = Array.isArray(mine.data) ? (mine.data as Array<{ reference: string; type: string; typeKey: string; when: string }>) : [];
    if (!list.length) return done("I can't find an upcoming booking for you. Would you like to book one?");
    const bk = list[0];
    if (has(t, /\bcancel\b/) && !has(t, /\b(reschedule|move|change|shift|postpone)\b/)) {
      return done(`Your ${bk.type.toLowerCase()} is ${bk.when} (${bk.reference}). Would you rather move it to another time, or cancel it?`, {
        buttons: [{ id: `cancelbk:${bk.reference}`, title: "Cancel it" }, { id: `resched:${bk.reference}`, title: "Pick a new time" }],
      });
    }
    const r = await call("check_availability", { booking_type: bk.typeKey });
    const slots = r.ok ? (r.data as { days: Array<{ slots: Array<{ startsAt: string; label: string }> }> }).days.flatMap((x) => x.slots).slice(0, 3) : [];
    if (!slots.length) return done("There are no free times in the next few days. A colleague will contact you to arrange one.");
    return done(`Your ${bk.type.toLowerCase()} is ${bk.when}. Which new time suits you?`, { buttons: slots.map((s) => ({ id: `move:${bk.reference}@${s.startsAt}`, title: s.label.slice(0, 20) })) });
  }

  // Free text.
  if (has(t, /\b(test ?drive|book|booking|appointment|schedule a visit|inspection|fitting|reservation|come (and|to) see|visit (the|your) (showroom|shop|office))\b/)) {
    const wanted = searchProducts(ctx.products, text, 1)[0];
    const type =
      ctx.bookingTypes.find((bt) => t.includes(bt.key.replace(/_/g, " ")) || t.includes(bt.name.toLowerCase())) ??
      ctx.bookingTypes.find((bt) => bt.key === wanted?.bookingKind) ??
      ctx.bookingTypes[0];
    if (type) return offerSlots(type.key, wanted?.id);
  }

  const qty = Number(t.match(/\b(\d{1,3})\s*(?:units?|pieces?|pcs|of them|x)?\b/)?.[1] ?? 1);
  if (has(t, /\b(i('| a)?ll take|i want to (buy|order|pay)|i wan buy|buy now|place (an )?order|send (me )?(the )?(payment|pay) link|how (do|can) i pay|i'?m ready to pay)\b/)) {
    const match = searchProducts(ctx.products, text, 1)[0] ?? (ctx.facts.find((f) => f.label === "Interested in") && ctx.products.find((p) => p.id === ctx.facts.find((f) => f.label === "Interested in")!.value));
    const open = ctx.orders.find((o) => o.status === "pending" || o.status === "part_paid");
    if (!match && open) return payFor(open.reference);
    if (match) return buy(match.id, qty > 0 && qty < 1000 ? qty : 1);
  }

  if (has(t, /^(hi|hello|hey|good (morning|afternoon|evening)|how far|bawo|ẹ n lẹ|sannu|kedu|nnoo|bonjour|morning|evening)\b/) && t.split(/\s+/).length <= 5) {
    const cats = [...new Set(ctx.products.map((p) => p.category).filter(Boolean))].slice(0, 3) as string[];
    return done(GREET[lang](ctx.playbook.agentName, ctx.business.name, ctx.contact.name?.split(" ")[0]) + (cats.length ? ` We have ${cats.join(", ")} and more.` : ""));
  }

  if (has(t, /\b(thank|thanks|thank you|nagode|daalu|ẹ ṣé|e se|merci|tanks)\b/)) return done(lang === "pcm" ? "You welcome! Anything else, just holla." : "You're welcome! I'm here if you need anything else.");

  if (has(t, /\b(open|opening|close|closing|hours|time do you|address|location|where (are|is) (you|una|your)|directions)\b/)) {
    const pb = ctx.playbook;
    return done(`We're open ${pb.businessHours}.${pb.address ? ` You'll find us at ${pb.address}.` : ""}`);
  }

  const products = searchProducts(ctx.products, text, 3);
  if (products.length) {
    await call("search_catalogue", { query: text });
    await call("remember_fact", { label: "Interested in", value: products[0].id, kind: "intent" });
    const lines = products.map((p) => `• ${p.name}: ${formatMoney(p.price, cur)}${p.stock === 0 ? " (out of stock)" : ""}`);
    const first = products[0];
    const soldOut = first.stock === 0;
    const alternative = soldOut ? ctx.products.find((p) => p.id !== first.id && p.category === first.category && p.stock !== 0) : undefined;
    const buttons = [
      ...(soldOut ? (alternative ? [{ id: `buy:${alternative.id}`, title: `Buy ${alternative.name}`.slice(0, 20) }] : []) : [{ id: `buy:${first.id}`, title: "Buy now" }]),
      ...(first.bookingKind && ctx.bookingTypes.some((b) => b.key === first.bookingKind) ? [{ id: `book:${first.bookingKind}`, title: ctx.bookingTypes.find((b) => b.key === first.bookingKind)!.name.slice(0, 20) }] : []),
      { id: "human", title: "Talk to a person" },
    ];
    const detail = Object.entries(first.attributes).slice(0, 3).map(([k, v]) => `${k}: ${v}`).join(", ");
    const ask = soldOut
      ? `\n\n${first.name} is out of stock right now.${alternative ? ` ${alternative.name} is available at ${formatMoney(alternative.price, cur)}.` : ""} A colleague can tell you when it's back.`
      : "\n\nWould you like to go ahead?";
    if (soldOut) await call("remember_fact", { label: "Waiting for stock", value: first.name, kind: "intent" });
    return done(`${lines.join("\n")}${detail ? `\n\n${first.name} — ${detail}.` : ""}${ask}`, { buttons, attachments: first.images[0] ? [{ type: "image", url: first.images[0] }] : undefined });
  }

  const kb = searchKnowledge(ctx.knowledge, text, 1)[0];
  if (kb) {
    tools.push({ name: "search_knowledge", ok: true });
    return done(kb.body);
  }

  return done(
    lang === "pcm" ? "I never too understand. Wetin you wan buy or wetin I fit help you with? You fit also talk to person." : "Sorry, I didn't quite get that. What would you like to buy or know about? You can also talk to a person.",
    { buttons: [{ id: "human", title: "Talk to a person" }] },
  );

  async function bookSlot(slot: string) {
    const [typeKey, iso] = slot.split("@");
    if (!ctx.contact.name || (!ctx.contact.phone && !ctx.contact.email && ctx.channel.kind !== "whatsapp")) {
      await call("remember_fact", { label: "Pending booking", value: slot, kind: "intent" });
      return done(lang === "pcm" ? "Make I hold that time for you. Abeg send your full name and phone number." : "Great choice! To confirm it, please send your full name and phone number.");
    }
    const r = await call("book", { booking_type: typeKey, starts_at: iso, product_id: ctx.facts.find((f) => f.label === "Interested in")?.value });
    if (pending) await forget("Pending booking");
    if (!r.ok) return done(String(r.data));
    const d = r.data as { reference: string; type: string; requirements?: string; location?: string };
    return done(`Booked! Your ${d.type.toLowerCase()} reference is ${d.reference}.${d.requirements ? ` ${d.requirements}` : ""}${d.location ? ` Location: ${d.location}.` : ""} I'll send you a reminder before the time.`);
  }

  async function forget(label: string) {
    await db.delete(schema.contactFacts).where(and(eq(schema.contactFacts.contactId, ctx.contact.id), eq(schema.contactFacts.label, label)));
  }

  async function offerSlots(typeKey: string, productId?: string) {
    if (productId) await call("remember_fact", { label: "Interested in", value: productId, kind: "intent" });
    const r = await call("check_availability", { booking_type: typeKey });
    if (!r.ok) return done(String(r.data));
    const d = r.data as { booking: string; requirements?: string; days: Array<{ slots: Array<{ startsAt: string; label: string }> }> };
    const slots = d.days.flatMap((x) => x.slots).slice(0, 3);
    if (!slots.length) return done(`There are no free ${d.booking.toLowerCase()} times in the next few days. A colleague will contact you to arrange one.`);
    return done(`Here are the next free times for a ${d.booking.toLowerCase()}. Which suits you?${d.requirements ? ` (${d.requirements})` : ""}`, {
      buttons: slots.map((s) => ({ id: `slot:${typeKey}@${s.startsAt}`, title: s.label.slice(0, 20) })),
    });
  }

  async function buy(productId: string, n: number) {
    const o = await call("create_order", { items: [{ product_id: productId, qty: n }] });
    if (!o.ok) return done(String(o.data));
    const ref = (o.data as { reference: string }).reference;
    return payFor(ref, (o.data as { total: string }).total);
  }

  /** Paying by transfer: the customer's own account number when the business offers them, else its bank account. */
  async function transfer(consent: boolean) {
    const r = await call("pay_by_transfer", consent ? { consent: true } : {});
    if (!r.ok) return done(String(r.data));
    const d = r.data as { askConsent?: boolean; personalAccount?: boolean; pending?: boolean; bank?: string; accountNumber?: string; accountName?: string; amount?: string; orderReference?: string; narration?: string };
    if (d.askConsent) {
      return done(
        `I can create a personal account number just for you, so your transfers for order ${d.orderReference} (${d.amount}) are matched automatically and you get a receipt here, no need to send proof. Shall I create it?`,
        { buttons: [{ id: "dva:yes", title: "Yes, create it" }, { id: "dva:no", title: "No, other options" }] },
      );
    }
    if (d.pending) return done(`Your personal account number is being created; I'll send it here shortly. Meanwhile you can pay ${d.amount} with a secure link if you prefer.`);
    if (d.personalAccount) return done(`Please transfer ${d.amount} to your personal account number:\n${d.bank}\n${d.accountNumber}\n${d.accountName ?? ""}\n\nIt's matched to order ${d.orderReference} automatically and you'll get a receipt here. No need to send proof.`.replace(/\n\n\n/g, "\n\n"));
    return done(`Please transfer ${d.amount} to ${d.bank}, ${d.accountNumber} (${d.accountName}) with ${d.narration} as the narration, and send the receipt here.`);
  }

  async function payFor(ref: string, total?: string, offerAccount = true) {
    const methods = ctx.playbook.payments.providers;
    const parts: string[] = [];
    let extra: Partial<OutboundMessage> = {};
    if (methods.some((m) => m !== "transfer")) {
      const l = await call("send_payment_link", { order_reference: ref });
      if (!l.ok) {
        await call("handoff_to_human", { reason: String(l.data), priority: 2 });
        return done(`${String(l.data)} ${handoffText(lang)}`, {}, true);
      }
      const d = l.data as { link: string; amount: string };
      parts.push(`Pay ${d.amount} securely here: ${d.link}`);
    }
    if (methods.includes("transfer") && offerAccount && ctx.collections?.virtualAccounts) {
      const r = await call("pay_by_transfer", { order_reference: ref });
      const d = (r.data ?? {}) as { askConsent?: boolean; personalAccount?: boolean; bank?: string; accountNumber?: string; accountName?: string; amount?: string; narration?: string };
      if (r.ok && d.personalAccount) parts.push(`${parts.length ? "Or transfer" : "Please transfer"} ${d.amount} to your personal account number ${d.accountNumber} (${d.bank}). It's matched automatically, no receipt needed.`);
      else if (r.ok && d.askConsent) {
        parts.push(`${parts.length ? "Or" : "To pay"} by transfer: I can create a personal account number just for you, so transfers are matched automatically. Shall I?`);
        extra = { buttons: [{ id: "dva:yes", title: "Yes, create it" }, { id: "dva:no", title: "No, other options" }] };
      } else if (r.ok && d.accountNumber) parts.push(`${parts.length ? "Or transfer" : "Please transfer"} ${d.amount} to ${d.bank}, ${d.accountNumber} (${d.accountName}) with ${ref} as the narration, and send the receipt here.`);
    } else if (methods.includes("transfer")) {
      const bt = await call("bank_transfer_details", { order_reference: ref });
      if (bt.ok) {
        const d = bt.data as { bank: string; accountNumber: string; accountName: string; amount: string };
        parts.push(`${parts.length ? "Or transfer" : "Please transfer"} ${d.amount} to ${d.bank}, ${d.accountNumber} (${d.accountName}) with ${ref} as the narration, and send the receipt here.`);
      }
    }
    if (!parts.length) {
      await call("handoff_to_human", { reason: "No payment method set up", priority: 2 });
      return done(handoffText(lang), {}, true);
    }
    return done(`Your order ${ref}${total ? ` comes to ${total}` : ""}.\n\n${parts.join("\n\n")}`, extra);
  }
}

/** "next month", "next week", "end of the month", "in 10 days" → a day after the current due date. */
export function shiftDay(due: string, when: string, n?: string, unit?: string) {
  if (/next week/.test(when)) return addDays(due, 7);
  if (/^in /.test(when) && n) return addDays(due, Number(n) * (/week/.test(unit ?? "") ? 7 : 1));
  const d = new Date(`${due}T12:00:00Z`);
  if (/end of/.test(when)) return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0, 12)).toISOString().slice(0, 10);
  const target = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, 12));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0, 12)).getUTCDate();
  target.setUTCDate(Math.min(d.getUTCDate(), last));
  return target.toISOString().slice(0, 10);
}
