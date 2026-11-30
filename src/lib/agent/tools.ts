import { and, asc, eq, inArray } from "drizzle-orm";
import { db, schema } from "@/db";
import type { ToolDef } from "@/lib/ai/llm";
import { availability, book, BookingError, cancelBooking, reschedule } from "@/lib/bookings";
import { handoff } from "@/lib/conversations";
import { formatMoney } from "@/lib/money";
import { normalizePhone } from "@/lib/phone";
import { formatLocal } from "@/lib/time";
import { cardLabel, collectionSettings, customerBalance, rescheduleInstalment, setAutoDebit } from "@/lib/payments/collections";
import { amountDueNow, nextInstalment, shortDate } from "@/lib/payments/schedule";
import { requestVirtualAccount, virtualAccountOf } from "@/lib/payments/virtual-accounts";
import { createOrder, paymentLink, SaleError } from "@/lib/sales";
import { allowedFact } from "./memory";
import { searchKnowledge, searchProducts, type AgentContext } from "./context";

/**
 * The agent's tools. Every tool works inside the one business and the one customer of the chat; the
 * model cannot name another business or customer. Business rules are enforced here, not in the prompt.
 */

export const TOOL_DEFS: ToolDef[] = [
  {
    name: "search_catalogue",
    description: "Find products or services by words the customer used. Returns ids, prices and stock. Always use this before quoting a price.",
    input_schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
  },
  {
    name: "search_knowledge",
    description: "Look up the business's own answers: delivery, warranty, financing, opening hours, location, policies.",
    input_schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
  },
  {
    name: "remember_fact",
    description:
      "Save something useful about this customer for future chats: preferences, budget, family or business details they shared, dates that matter, objections. Never health, religion, ethnicity, politics, or any password, PIN, card or account number.",
    input_schema: {
      type: "object",
      properties: {
        label: { type: "string", description: "Short label, e.g. 'Preferred colour', 'Wife', 'Fleet size'" },
        value: { type: "string" },
        kind: { type: "string", enum: ["preference", "personal", "budget", "intent", "objection", "family", "business", "date", "other"] },
      },
      required: ["label", "value"],
    },
  },
  {
    name: "update_customer",
    description: "Save the customer's name, email, phone, birthday (YYYY-MM-DD, use 1900 when the year is unknown) or city when they tell you.",
    input_schema: {
      type: "object",
      properties: { name: { type: "string" }, email: { type: "string" }, phone: { type: "string" }, birthday: { type: "string" }, city: { type: "string" } },
    },
  },
  {
    name: "check_availability",
    description: "Free times for a booking (test drive, visit, appointment...). Use the booking type keys from the context.",
    input_schema: { type: "object", properties: { booking_type: { type: "string" }, from_day: { type: "string", description: "YYYY-MM-DD local" } }, required: ["booking_type"] },
  },
  {
    name: "book",
    description: "Book a slot returned by check_availability, after the customer chose it. Needs the customer's name and a phone or email on record.",
    input_schema: {
      type: "object",
      properties: { booking_type: { type: "string" }, starts_at: { type: "string", description: "ISO time exactly as returned" }, product_id: { type: "string" }, notes: { type: "string" } },
      required: ["booking_type", "starts_at"],
    },
  },
  {
    name: "my_bookings",
    description: "The customer's upcoming bookings with their references. Use before moving or cancelling one.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "reschedule_booking",
    description: "Move the customer's booking to a new free time from check_availability, after they chose it.",
    input_schema: { type: "object", properties: { reference: { type: "string" }, starts_at: { type: "string", description: "ISO time exactly as returned" } }, required: ["reference", "starts_at"] },
  },
  {
    name: "cancel_booking",
    description: "Cancel the customer's booking when they clearly ask to. Offer a new time first.",
    input_schema: { type: "object", properties: { reference: { type: "string" }, reason: { type: "string" } }, required: ["reference"] },
  },
  {
    name: "create_order",
    description: "Create an order once the customer has agreed on items and quantity. Discounts only within the business rules.",
    input_schema: {
      type: "object",
      properties: {
        items: { type: "array", items: { type: "object", properties: { product_id: { type: "string" }, qty: { type: "integer" } }, required: ["product_id", "qty"] } },
        discount_percent: { type: "number" },
        instalment_months: { type: "integer" },
        note: { type: "string" },
      },
      required: ["items"],
    },
  },
  {
    name: "send_payment_link",
    description: "Make a secure payment link for an order (the balance or the next instalment). Put the returned link in your reply.",
    input_schema: { type: "object", properties: { order_reference: { type: "string" } }, required: ["order_reference"] },
  },
  {
    name: "bank_transfer_details",
    description: "The business's bank account for a transfer, with the order reference to use as the narration.",
    input_schema: { type: "object", properties: { order_reference: { type: "string" } }, required: ["order_reference"] },
  },
  {
    name: "pay_by_transfer",
    description:
      "How the customer can pay by bank transfer. Uses their own personal account number when the business offers them (transfers are matched automatically, no receipt needed), otherwise the business's bank account. Creating a personal account number needs the customer's clear yes: call first without consent; if it says to ask, ask them, and only call again with consent=true after they agree.",
    input_schema: {
      type: "object",
      properties: { order_reference: { type: "string", description: "Defaults to their oldest unpaid order" }, consent: { type: "boolean", description: "true only after the customer clearly agreed to a personal account number" } },
    },
  },
  {
    name: "my_balance",
    description: "What the customer still owes on each open order, what they have paid, the next instalment and due date, and any credit. Use for 'how much do I still owe?' or 'what's my balance?'.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "request_reschedule",
    description:
      "The customer asks to pay an instalment later (e.g. 'can I pay the rest next month?'). Moves the next due date only within the business's rules; if it refuses, tell them kindly a person will decide and use handoff_to_human.",
    input_schema: {
      type: "object",
      properties: { order_reference: { type: "string" }, new_date: { type: "string", description: "YYYY-MM-DD the customer asked for" }, reason: { type: "string" } },
      required: ["new_date"],
    },
  },
  {
    name: "auto_debit",
    description: "Record the customer's yes or no to having their saved card charged automatically on each instalment due date. Only when they clearly answer.",
    input_schema: { type: "object", properties: { agree: { type: "boolean" } }, required: ["agree"] },
  },
  {
    name: "schedule_follow_up",
    description: "Plan a message for later, e.g. when the customer says 'after payday' or 'remind me Friday'.",
    input_schema: {
      type: "object",
      properties: { when: { type: "string", description: "ISO date-time" }, brief: { type: "string", description: "What the follow-up should say or ask" } },
      required: ["when", "brief"],
    },
  },
  {
    name: "set_marketing_consent",
    description: "Record whether the customer agrees to receive offers and news. Use only when they clearly say yes or no.",
    input_schema: { type: "object", properties: { agree: { type: "boolean" } }, required: ["agree"] },
  },
  {
    name: "handoff_to_human",
    description: "Pass the chat to a person: when you cannot help, when the customer asks, for complaints, refunds, custom quotes, proformas, fleet deals or anything outside the rules.",
    input_schema: { type: "object", properties: { reason: { type: "string" }, priority: { type: "integer", enum: [1, 2, 3] } }, required: ["reason"] },
  },
];

/** The customer's order by reference, or their oldest unpaid one. */
async function openOrder(businessId: string, contactId: string, ref: string) {
  const rows = await db
    .select()
    .from(schema.orders)
    .where(and(eq(schema.orders.businessId, businessId), eq(schema.orders.contactId, contactId), inArray(schema.orders.status, ["pending", "part_paid"])))
    .orderBy(asc(schema.orders.createdAt));
  return (ref ? rows.find((o) => o.reference === ref.toUpperCase()) : undefined) ?? rows[0] ?? null;
}

export type ToolOutcome = { ok: boolean; data: unknown; /** amounts the reply may quote */ amounts?: number[]; links?: string[]; handedOff?: boolean };

export async function runTool(name: string, input: Record<string, unknown>, ctx: AgentContext & {}): Promise<ToolOutcome> {
  const b = ctx.business;
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  try {
    switch (name) {
      case "search_catalogue": {
        const found = searchProducts(ctx.products, str(input.query), 6);
        return {
          ok: true,
          amounts: found.flatMap((p) => [p.price, ...(p.floorPrice ? [p.floorPrice] : [])]),
          data: found.length
            ? found.map((p) => ({
                id: p.id,
                name: p.name,
                category: p.category,
                price: formatMoney(p.price, b.currency),
                inStock: p.stock === null ? "ask" : p.stock > 0 ? `${p.stock} available` : "out of stock",
                details: Object.entries(p.attributes).slice(0, 8).map(([k, v]) => `${k}: ${v}`).join("; "),
                description: p.description.slice(0, 300),
                image: p.images[0] ?? null,
                bookable: p.bookingKind,
                instalmentsUpTo: p.instalmentMonths ? `${p.instalmentMonths} months` : null,
              }))
            : "Nothing matches. Ask what they need, or hand over if it sounds like something the business may offer.",
        };
      }
      case "search_knowledge": {
        const found = searchKnowledge(ctx.knowledge, str(input.query));
        return { ok: true, data: found.length ? found.map((k) => ({ title: k.title, answer: k.body })) : "No saved answer. Do not guess; offer to have a person confirm." };
      }
      case "remember_fact": {
        const f = { label: str(input.label).slice(0, 60), value: str(input.value).slice(0, 300), kind: str(input.kind) || "other" };
        if (!allowedFact(f)) return { ok: false, data: "Not stored: that kind of detail is not kept." };
        await db
          .insert(schema.contactFacts)
          .values({ businessId: b.id, contactId: ctx.contact.id, ...f, sourceMessageId: ctx.history.at(-1)?.id ?? null })
          .onConflictDoUpdate({ target: [schema.contactFacts.contactId, schema.contactFacts.label], set: { value: f.value, kind: f.kind } });
        return { ok: true, data: "Saved." };
      }
      case "update_customer": {
        const patch: Partial<typeof schema.contacts.$inferInsert> = {};
        if (str(input.name)) patch.name = str(input.name).slice(0, 120);
        if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(str(input.email))) patch.email = str(input.email).toLowerCase();
        const phone = normalizePhone(str(input.phone), b.country);
        if (phone) patch.phone = phone;
        if (/^\d{4}-\d{2}-\d{2}$/.test(str(input.birthday))) patch.birthday = str(input.birthday);
        if (str(input.city)) patch.city = str(input.city).slice(0, 80);
        if (Object.keys(patch).length) await db.update(schema.contacts).set({ ...patch, updatedAt: new Date() }).where(eq(schema.contacts.id, ctx.contact.id));
        Object.assign(ctx.contact, patch);
        return { ok: true, data: `Saved: ${Object.keys(patch).join(", ") || "nothing new"}` };
      }
      case "check_availability": {
        const r = await availability(b.id, str(input.booking_type), str(input.from_day) || undefined, 4);
        return {
          ok: true,
          data: {
            booking: r.type.name,
            requirements: r.type.requirements,
            location: r.type.location ?? ctx.playbook.address,
            days: r.days.map((d) => ({ day: d.day, slots: d.slots.slice(0, 6) })),
          },
        };
      }
      case "book": {
        if (!ctx.contact.name || (!ctx.contact.phone && !ctx.contact.email && ctx.channel.kind !== "whatsapp")) {
          return { ok: false, data: "Ask for their full name and a phone number first, then save them with update_customer." };
        }
        const productId = str(input.product_id) && ctx.products.some((p) => p.id === str(input.product_id)) ? str(input.product_id) : null;
        const r = await book({
          businessId: b.id,
          contactId: ctx.contact.id,
          typeKey: str(input.booking_type),
          startsAt: new Date(str(input.starts_at)),
          productId,
          conversationId: ctx.conv.id,
          notes: str(input.notes) || undefined,
          createdBy: "ai",
          // In approval mode the slot is held but only confirmed when a person approves the reply.
          status: ctx.playbook.replyMode === "auto" ? "confirmed" : "requested",
        });
        return { ok: true, data: { reference: r.booking.reference, type: r.type.name, requirements: r.type.requirements, location: r.type.location ?? ctx.playbook.address } };
      }
      case "my_bookings": {
        const rows = await db
          .select({ b: schema.bookings, type: schema.bookingTypes.name, key: schema.bookingTypes.key })
          .from(schema.bookings)
          .innerJoin(schema.bookingTypes, eq(schema.bookingTypes.id, schema.bookings.typeId))
          .where(and(eq(schema.bookings.contactId, ctx.contact.id), inArray(schema.bookings.status, ["requested", "confirmed"])));
        const upcoming = rows.filter((r) => r.b.startsAt.getTime() > Date.now());
        return { ok: true, data: upcoming.length ? upcoming.map((r) => ({ reference: r.b.reference, type: r.type, typeKey: r.key, when: formatLocal(r.b.startsAt, b.timezone), status: r.b.status })) : "No upcoming bookings." };
      }
      case "reschedule_booking": {
        const r = await reschedule({ businessId: b.id, reference: str(input.reference), startsAt: new Date(str(input.starts_at)), contactId: ctx.contact.id, by: "the customer (via the agent)" });
        return { ok: true, data: { reference: r.booking.reference, type: r.type.name, when: formatLocal(r.booking.startsAt, b.timezone) } };
      }
      case "cancel_booking": {
        const c = await cancelBooking({ businessId: b.id, reference: str(input.reference), reason: str(input.reason) || undefined, contactId: ctx.contact.id, by: "the customer (via the agent)" });
        return { ok: true, data: { reference: c.reference, status: c.status } };
      }
      case "create_order": {
        const items = (Array.isArray(input.items) ? input.items : []).map((i) => ({ productId: str((i as Record<string, unknown>).product_id), qty: Number((i as Record<string, unknown>).qty) || 1 }));
        const o = await createOrder({
          businessId: b.id,
          contactId: ctx.contact.id,
          conversationId: ctx.conv.id,
          items,
          discountPercent: Number(input.discount_percent) || 0,
          instalmentMonths: Number(input.instalment_months) || 0,
          createdBy: "ai",
          note: str(input.note) || undefined,
        });
        return {
          ok: true,
          amounts: [o.subtotal, o.total, o.discount, ...o.schedule.map((s) => s.amount)],
          data: {
            reference: o.reference,
            total: formatMoney(o.total, o.currency),
            discount: o.discount ? formatMoney(o.discount, o.currency) : null,
            schedule: o.schedule.map((s) => `${s.due}: ${formatMoney(s.amount, o.currency)}`),
            next: "Offer the payment options: a secure link, or bank transfer.",
          },
        };
      }
      case "send_payment_link": {
        const r = await paymentLink({ businessId: b.id, orderReference: str(input.order_reference), by: "ai" });
        return { ok: true, amounts: [r.amount, r.order.total], links: [r.payment.linkUrl ?? ""], data: { link: r.payment.linkUrl, amount: formatMoney(r.amount, r.order.currency), reference: r.order.reference } };
      }
      case "bank_transfer_details": {
        const bank = ctx.playbook.payments.bank;
        if (!bank.accountNumber) return { ok: false, data: "No bank account is set up. Offer the payment link, or hand over." };
        const [o] = await db.select().from(schema.orders).where(and(eq(schema.orders.businessId, b.id), eq(schema.orders.reference, str(input.order_reference))));
        if (!o) return { ok: false, data: "Order not found." };
        return {
          ok: true,
          amounts: [amountDueNow(o), o.total - o.paid, o.total],
          data: {
            ...bank,
            amount: formatMoney(amountDueNow(o), o.currency),
            narration: o.reference,
            note: "Ask them to send the transfer receipt here. A person confirms it with the bank; never say it is confirmed yourself.",
          },
        };
      }
      case "pay_by_transfer": {
        const o = await openOrder(b.id, ctx.contact.id, str(input.order_reference));
        if (!o) return { ok: false, data: "No unpaid order. Create the order first." };
        const due = amountDueNow(o);
        const amount = formatMoney(due, o.currency);
        const settings = await collectionSettings(b.id);
        const bank = ctx.playbook.payments.bank;
        const businessBank = bank.accountNumber
          ? { ok: true, amounts: [due, o.total - o.paid, o.total], data: { ...bank, amount, narration: o.reference, note: "Ask them to send the transfer receipt here. A person confirms it with the bank; never say it is confirmed yourself." } }
          : { ok: false, data: "No bank account is set up. Offer the payment link, or hand over." };
        if (!settings.virtualAccounts) return businessBank;
        let va = await virtualAccountOf(b.id, ctx.contact.id);
        if (!va || va.status === "failed") {
          if (input.consent !== true) {
            return {
              ok: true,
              amounts: [due],
              data: {
                askConsent: true,
                say: "Ask whether they'd like a personal account number just for them: transfers to it are matched to their order automatically and they get a receipt, no need to send proof. Wait for a clear yes, then call pay_by_transfer with consent=true.",
                orderReference: o.reference,
                amount,
              },
            };
          }
          va = await requestVirtualAccount({ businessId: b.id, contactId: ctx.contact.id, consentMessageId: ctx.history.filter((m) => m.direction === "in").at(-1)?.id ?? null });
          ctx.virtualAccount = va;
        }
        if (va.status === "active") {
          return {
            ok: true,
            amounts: [due, o.total - o.paid, o.total],
            data: { personalAccount: true, bank: va.bankName, accountNumber: va.accountNumber, accountName: va.accountName, amount, orderReference: o.reference, note: "Their own account number: transfers are matched automatically and a receipt is sent here. No proof needed. Never say a payment arrived." },
          };
        }
        if (va.status === "pending") return { ok: true, amounts: [due], data: { pending: true, say: "Their personal account number is being created and will be sent here shortly. Meanwhile offer the payment link.", amount } };
        // Needs identity checks or failed: the business's own bank account still works.
        return businessBank.ok ? { ...businessBank, data: { ...(businessBank.data as object), personalAccount: false, why: "A personal account number isn't available for them yet." } } : businessBank;
      }
      case "my_balance": {
        const bal = await customerBalance(b.id, ctx.contact.id, b.timezone);
        return {
          ok: true,
          amounts: [bal.owed, bal.credit, ...bal.orders.flatMap((o) => [o.total, o.paid, o.balance, o.dueNow])],
          data: bal.orders.length || bal.credit
            ? { orders: bal.orders.map((o) => ({ reference: o.reference, statement: o.statement })), totalOwed: formatMoney(bal.owed, b.currency), credit: bal.credit ? formatMoney(bal.credit, b.currency) : null }
            : "They owe nothing right now.",
        };
      }
      case "request_reschedule": {
        const o = await openOrder(b.id, ctx.contact.id, str(input.order_reference));
        const next = o ? nextInstalment(o.schedule) : null;
        if (!o || !next) return { ok: false, data: "No unpaid instalment to move. Hand over if they need something else." };
        const updated = await rescheduleInstalment({ businessId: b.id, orderId: o.id, idx: next.idx, newDue: str(input.new_date), reason: str(input.reason) || "Customer asked in chat", actor: "ai", byCustomer: true });
        const n = nextInstalment(updated.schedule);
        return { ok: true, amounts: [n?.amount ?? 0, updated.total - updated.paid], data: { moved: true, reference: o.reference, newDue: n ? shortDate(n.due) : str(input.new_date), amount: n ? formatMoney(n.amount, o.currency) : null } };
      }
      case "auto_debit": {
        const r = await setAutoDebit(b.id, ctx.contact.id, input.agree === true);
        return { ok: true, data: r.on ? { on: true, card: cardLabel(r.card), note: "Tell them we'll remind them before each charge and they can stop it any time." } : { on: false } };
      }
      case "schedule_follow_up": {
        const when = new Date(str(input.when));
        if (Number.isNaN(when.getTime()) || when.getTime() < Date.now() + 10 * 60_000 || when.getTime() > Date.now() + 120 * 86400_000) {
          return { ok: false, data: "Pick a time between 10 minutes and 120 days from now." };
        }
        await db.insert(schema.followUps).values({
          businessId: b.id,
          contactId: ctx.contact.id,
          conversationId: ctx.conv.id,
          kind: "custom",
          dueAt: when,
          brief: str(input.brief).slice(0, 500),
          cancelOn: [],
          createdBy: "ai",
        });
        return { ok: true, data: "Planned." };
      }
      case "set_marketing_consent": {
        await db.update(schema.contacts).set({ marketingConsent: input.agree === true, consentAt: new Date() }).where(eq(schema.contacts.id, ctx.contact.id));
        return { ok: true, data: "Recorded." };
      }
      case "handoff_to_human": {
        await handoff(ctx.conv.id, str(input.reason).slice(0, 300) || "Agent asked for help", Math.min(3, Math.max(1, Number(input.priority) || 1)));
        return { ok: true, handedOff: true, data: "A person has been asked to take over. Tell the customer briefly and kindly; don't promise a time." };
      }
      default:
        return { ok: false, data: `Unknown tool ${name}` };
    }
  } catch (e) {
    if (e instanceof SaleError || e instanceof BookingError) return { ok: false, data: e.message };
    throw e;
  }
}
