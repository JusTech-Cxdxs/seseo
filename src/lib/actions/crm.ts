"use server";

import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { db, schema } from "@/db";
import { allowedFact } from "@/lib/agent/memory";
import { readPlaybook } from "@/lib/agent/playbook";
import { authorize } from "@/lib/auth";
import { audit } from "@/lib/audit";
import { book, BookingError } from "@/lib/bookings";
import { buildBrief } from "@/lib/brief";
import { upsertContact } from "@/lib/contacts";
import { sendMessage } from "@/lib/conversations";
import { formatMoney } from "@/lib/money";
import { can } from "@/lib/permissions";
import { normalizePhone } from "@/lib/phone";
import { slugify } from "@/lib/refs";
import { createOrder, markPaid, paymentLink, SaleError } from "@/lib/sales";
import { formatLocal, zonedToUtc } from "@/lib/time";
import type { FormState } from "./auth";

/**
 * Actions behind the brief, customers, sales, bookings and follow-ups pages. Each one checks the
 * person's role first and only ever touches rows of the business they are working in.
 */

const str = (form: FormData, k: string, max = 300) => String(form.get(k) ?? "").trim().slice(0, max);
const STAGES = ["lead", "prospect", "customer", "vip", "lost"];
const FACT_KINDS = ["preference", "personal", "budget", "intent", "objection", "family", "business", "date", "other"];
const FOLLOW_UP_KINDS = ["nudge", "payment_reminder", "after_sale", "birthday", "reengage", "custom"];
const BOOKING_STATUSES = ["requested", "confirmed", "completed", "no_show", "cancelled"];

const fail = (e: unknown): FormState => {
  if (e instanceof SaleError || e instanceof BookingError) return { error: e.message };
  if (e instanceof Error && /phone number or an email|Your role|sign in/i.test(e.message)) return { error: e.message };
  console.error("[crm]", e);
  return { error: "Something went wrong. Please try again." };
};

async function ownContact(businessId: string, id: string) {
  const [c] = await db
    .select()
    .from(schema.contacts)
    .where(and(eq(schema.contacts.id, id), eq(schema.contacts.businessId, businessId), isNull(schema.contacts.deletedAt)));
  if (!c) throw new Error("Customer not found");
  return c;
}

async function contactByPhone(businessId: string, country: string, phoneRaw: string, name?: string) {
  const phone = normalizePhone(phoneRaw, country);
  if (!phone) return null;
  const [c] = await db
    .select()
    .from(schema.contacts)
    .where(and(eq(schema.contacts.businessId, businessId), eq(schema.contacts.phone, phone), isNull(schema.contacts.deletedAt)))
    .limit(1);
  if (c) return c;
  if (!name) return null;
  return upsertContact(businessId, { name, phone }, country);
}

/** The customer's most recent direct chat, to post links and messages into. */
async function latestConversation(businessId: string, contactId: string) {
  const [c] = await db
    .select({ id: schema.conversations.id })
    .from(schema.conversations)
    .where(and(eq(schema.conversations.businessId, businessId), eq(schema.conversations.contactId, contactId), eq(schema.conversations.kind, "dm")))
    .orderBy(desc(schema.conversations.lastMessageAt))
    .limit(1);
  return c?.id ?? null;
}

// ---------------------------------------------------------------- money brief

export async function buildBriefNow(): Promise<FormState> {
  try {
    const ws = await authorize("brief.read");
    await buildBrief(ws.business.id);
    revalidatePath("/app/brief");
    return { ok: "Brief is ready." };
  } catch (e) {
    return fail(e);
  }
}

// ---------------------------------------------------------------- customers

export async function addCustomer(_: FormState, form: FormData): Promise<FormState> {
  try {
    const ws = await authorize("customers.edit");
    const name = str(form, "name", 120);
    const phone = str(form, "phone", 30);
    const email = str(form, "email", 200);
    if (!name) return { error: "Add their name." };
    if (phone && !normalizePhone(phone, ws.business.country)) return { error: "That phone number doesn't look right." };
    const tags = str(form, "tags", 500).split(",").map((t) => t.trim().toLowerCase()).filter(Boolean).slice(0, 20);
    const consent = form.get("consent") === "on";
    const c = await upsertContact(
      ws.business.id,
      { name, phone: phone || undefined, email: email || undefined, tags, ...(consent ? { marketingConsent: true } : {}), source: { channel: "manual", addedBy: ws.user.id } },
      ws.business.country,
    );
    revalidatePath("/app/customers");
    return { ok: `${c.name ?? "Customer"} saved.` };
  } catch (e) {
    return fail(e);
  }
}

export async function updateCustomer(_: FormState, form: FormData): Promise<FormState> {
  try {
    const ws = await authorize("customers.edit");
    const c = await ownContact(ws.business.id, str(form, "contactId"));
    const phoneRaw = str(form, "phone", 30);
    const phone = phoneRaw ? normalizePhone(phoneRaw, ws.business.country) : null;
    if (phoneRaw && !phone) return { error: "That phone number doesn't look right." };
    const email = str(form, "email", 200).toLowerCase() || null;
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { error: "That email doesn't look right." };
    if (!phone && !email) return { error: "Keep a phone number or an email so you can reach them." };
    if (phone && phone !== c.phone) {
      const [dupe] = await db
        .select({ id: schema.contacts.id })
        .from(schema.contacts)
        .where(and(eq(schema.contacts.businessId, ws.business.id), eq(schema.contacts.phone, phone), isNull(schema.contacts.deletedAt), sql`${schema.contacts.id} <> ${c.id}`));
      if (dupe) return { error: "Another customer already has that phone number." };
    }
    const birthday = str(form, "birthday", 10);
    if (birthday && !/^\d{4}-\d{2}-\d{2}$/.test(birthday)) return { error: "Birthday should be a date." };
    const stage = str(form, "stage", 20);
    await db
      .update(schema.contacts)
      .set({
        name: str(form, "name", 120) || null,
        phone,
        email,
        city: str(form, "city", 80) || null,
        birthday: birthday || null,
        language: str(form, "language", 5) || "en",
        stage: STAGES.includes(stage) ? stage : c.stage,
        summary: str(form, "summary", 1000) || null,
        updatedAt: new Date(),
      })
      .where(and(eq(schema.contacts.id, c.id), eq(schema.contacts.businessId, ws.business.id)));
    if (phone && phone !== c.phone) {
      await db
        .insert(schema.contactIdentities)
        .values({ businessId: ws.business.id, contactId: c.id, channelKind: "whatsapp", handle: phone.slice(1), displayName: c.name })
        .onConflictDoNothing();
    }
    revalidatePath(`/app/customers/${c.id}`);
    return { ok: "Saved." };
  } catch (e) {
    return fail(e);
  }
}

export async function setConsent(form: FormData) {
  const ws = await authorize("customers.edit");
  const c = await ownContact(ws.business.id, str(form, "contactId"));
  const v = str(form, "consent");
  const consent = v === "yes" ? true : v === "no" ? false : null;
  await db
    .update(schema.contacts)
    .set({ marketingConsent: consent, consentAt: consent === null ? null : new Date(), updatedAt: new Date() })
    .where(and(eq(schema.contacts.id, c.id), eq(schema.contacts.businessId, ws.business.id)));
  await audit({ businessId: ws.business.id, actor: ws.user.id, action: "contact.consent", target: c.id, detail: { from: c.marketingConsent, to: consent } });
  revalidatePath(`/app/customers/${c.id}`);
}

export async function saveTags(_: FormState, form: FormData): Promise<FormState> {
  try {
    const ws = await authorize("customers.edit");
    const c = await ownContact(ws.business.id, str(form, "contactId"));
    const tags = [...new Set(str(form, "tags", 1000).split(",").map((t) => t.trim().toLowerCase().slice(0, 40)).filter(Boolean))].slice(0, 50);
    await db.update(schema.contacts).set({ tags, updatedAt: new Date() }).where(and(eq(schema.contacts.id, c.id), eq(schema.contacts.businessId, ws.business.id)));
    revalidatePath(`/app/customers/${c.id}`);
    return { ok: "Tags saved." };
  } catch (e) {
    return fail(e);
  }
}

/** Add a fact, or change one (when factId is sent). Sensitive details are refused. */
export async function saveFact(_: FormState, form: FormData): Promise<FormState> {
  try {
    const ws = await authorize("customers.edit");
    const c = await ownContact(ws.business.id, str(form, "contactId"));
    const label = str(form, "label", 100);
    const value = str(form, "value", 400);
    const kind = FACT_KINDS.includes(str(form, "kind", 20)) ? str(form, "kind", 20) : "other";
    if (!label || !value) return { error: "Fill in both what it is and the detail." };
    if (!allowedFact({ label, value })) {
      return { error: "That can't be saved. Seseo never keeps sensitive details like health, religion, tribe, politics or PINs and card numbers, and each fact must be short." };
    }
    const factId = str(form, "factId");
    if (factId) {
      const r = await db
        .update(schema.contactFacts)
        .set({ label, value, kind, addedBy: "person", confidence: 100 })
        .where(and(eq(schema.contactFacts.id, factId), eq(schema.contactFacts.contactId, c.id), eq(schema.contactFacts.businessId, ws.business.id)))
        .returning({ id: schema.contactFacts.id });
      if (!r.length) return { error: "That fact is gone." };
    } else {
      await db
        .insert(schema.contactFacts)
        .values({ businessId: ws.business.id, contactId: c.id, kind, label, value, confidence: 100, addedBy: "person" })
        .onConflictDoUpdate({ target: [schema.contactFacts.contactId, schema.contactFacts.label], set: { value, kind, addedBy: "person", confidence: 100 } });
    }
    revalidatePath(`/app/customers/${c.id}`);
    return { ok: "Saved." };
  } catch (e) {
    if (e instanceof Error && /unique/i.test(e.message)) return { error: "There is already a fact with that name." };
    return fail(e);
  }
}

export async function deleteFact(form: FormData) {
  const ws = await authorize("customers.edit");
  const c = await ownContact(ws.business.id, str(form, "contactId"));
  await db
    .delete(schema.contactFacts)
    .where(and(eq(schema.contactFacts.id, str(form, "factId")), eq(schema.contactFacts.contactId, c.id), eq(schema.contactFacts.businessId, ws.business.id)));
  revalidatePath(`/app/customers/${c.id}`);
}

/** NDPA erasure: remove what identifies the person; keep orders and payments (anonymous) for the books. */
export async function eraseCustomer(_: FormState, form: FormData): Promise<FormState> {
  let ws;
  try {
    ws = await authorize("customers.delete");
    if (str(form, "confirm", 20).toUpperCase() !== "ERASE") return { error: 'Type ERASE to confirm.' };
    const c = await ownContact(ws.business.id, str(form, "contactId"));
    await db.transaction(async (tx) => {
      await tx.delete(schema.contactFacts).where(and(eq(schema.contactFacts.contactId, c.id), eq(schema.contactFacts.businessId, ws!.business.id)));
      await tx.delete(schema.contactIdentities).where(and(eq(schema.contactIdentities.contactId, c.id), eq(schema.contactIdentities.businessId, ws!.business.id)));
      await tx
        .update(schema.followUps)
        .set({ status: "cancelled", result: "customer erased" })
        .where(and(eq(schema.followUps.contactId, c.id), eq(schema.followUps.businessId, ws!.business.id), eq(schema.followUps.status, "pending")));
      await tx
        .update(schema.contacts)
        .set({
          name: "Erased customer",
          phone: null,
          email: null,
          birthday: null,
          summary: null,
          city: null,
          tags: [],
          source: {},
          marketingConsent: null,
          consentAt: null,
          deletedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(and(eq(schema.contacts.id, c.id), eq(schema.contacts.businessId, ws!.business.id)));
    });
    await audit({ accountId: ws.account.id, businessId: ws.business.id, actor: ws.user.id, action: "contact.erase", target: c.id });
  } catch (e) {
    return fail(e);
  }
  revalidatePath("/app/customers");
  redirect("/app/customers?erased=1");
}

// ---------------------------------------------------------------- orders and payments

async function ownPayment(businessId: string, id: string) {
  const [p] = await db.select().from(schema.payments).where(and(eq(schema.payments.id, id), eq(schema.payments.businessId, businessId)));
  if (!p) throw new Error("Payment not found");
  return p;
}

/** A person checked the bank statement: the transfer is in. */
export async function confirmTransfer(form: FormData) {
  const ws = await authorize("payments.confirm");
  const p = await ownPayment(ws.business.id, str(form, "paymentId"));
  if (p.status !== "pending_review") return;
  await markPaid(p.reference, { confirmedBy: ws.user.id });
  await audit({ businessId: ws.business.id, actor: ws.user.id, action: "payment.confirm", target: p.id, detail: { reference: p.reference, amount: p.amount } });
  revalidatePath("/app/sales");
}

export async function rejectTransfer(form: FormData) {
  const ws = await authorize("payments.confirm");
  const p = await ownPayment(ws.business.id, str(form, "paymentId"));
  if (p.status !== "pending_review") return;
  await db
    .update(schema.payments)
    .set({ status: "failed", confirmedBy: ws.user.id, providerData: { ...((p.providerData as object) ?? {}), rejectedBy: ws.user.id, rejectedAt: new Date().toISOString() } })
    .where(and(eq(schema.payments.id, p.id), eq(schema.payments.businessId, ws.business.id)));
  await audit({ businessId: ws.business.id, actor: ws.user.id, action: "payment.reject", target: p.id, detail: { reference: p.reference, amount: p.amount } });
  revalidatePath("/app/sales");
}

export async function newOrder(_: FormState, form: FormData): Promise<FormState> {
  try {
    const ws = await authorize("customers.edit");
    const contact = await contactByPhone(ws.business.id, ws.business.country, str(form, "phone", 30), str(form, "name", 120) || undefined);
    if (!contact) return { error: "No customer with that phone number. Add their name too and we'll create them." };
    const productId = str(form, "productId");
    const qty = Math.floor(Number(str(form, "qty", 6) || 1));
    if (!productId) return { error: "Pick a product." };
    if (!Number.isFinite(qty) || qty < 1) return { error: "Quantity should be 1 or more." };
    const discountPercent = Number(str(form, "discount", 5) || 0);
    if (!Number.isFinite(discountPercent) || discountPercent < 0 || discountPercent > 100) return { error: "Discount should be between 0 and 100%." };
    const pb = readPlaybook(ws.business.playbook);
    if (discountPercent > pb.maxDiscountPercent && !can(ws.role, "payments.confirm")) {
      return { error: `Your role can give up to ${pb.maxDiscountPercent}% discount. Ask a manager for more.` };
    }
    const months = Math.floor(Number(str(form, "months", 3) || 0));
    const order = await createOrder({
      businessId: ws.business.id,
      contactId: contact.id,
      conversationId: await latestConversation(ws.business.id, contact.id),
      items: [{ productId, qty }],
      discountPercent,
      instalmentMonths: months > 0 ? Math.min(months, 36) : undefined,
      createdBy: "human",
      note: str(form, "note", 500) || undefined,
    });
    await audit({ businessId: ws.business.id, actor: ws.user.id, action: "order.create", target: order.id, detail: { reference: order.reference, total: order.total, discountPercent } });
    revalidatePath("/app/sales");
    return { ok: `Order ${order.reference} created: ${formatMoney(order.total, order.currency)}.` };
  } catch (e) {
    return fail(e);
  }
}

/** Make a payment link for the balance (or next instalment) and post it in the customer's chat. */
export async function sendPaymentLink(_: FormState, form: FormData): Promise<FormState> {
  try {
    const ws = await authorize("customers.edit");
    const [order] = await db
      .select()
      .from(schema.orders)
      .where(and(eq(schema.orders.id, str(form, "orderId")), eq(schema.orders.businessId, ws.business.id)));
    if (!order) return { error: "Order not found." };
    const { payment, amount } = await paymentLink({ businessId: ws.business.id, orderReference: order.reference, by: "human" });
    const convId = order.conversationId ?? (await latestConversation(ws.business.id, order.contactId));
    let posted = false;
    if (convId && payment.linkUrl) {
      await sendMessage(
        convId,
        { text: `Here is your payment link for order ${order.reference} (${formatMoney(amount, order.currency)}): ${payment.linkUrl}` },
        { author: "human", userId: ws.user.id, meta: { paymentReference: payment.reference } },
      );
      posted = true;
    }
    await audit({ businessId: ws.business.id, actor: ws.user.id, action: "payment.link", target: payment.id, detail: { order: order.reference, amount } });
    revalidatePath("/app/sales");
    return { ok: posted ? "Link sent to the customer's chat." : `Link ready (no chat to post it in): ${payment.linkUrl}` };
  } catch (e) {
    return fail(e);
  }
}

// ---------------------------------------------------------------- bookings

export async function setBookingStatus(form: FormData) {
  const ws = await authorize("bookings.edit");
  const status = str(form, "status", 20);
  if (!BOOKING_STATUSES.includes(status)) return;
  const [b] = await db
    .select()
    .from(schema.bookings)
    .where(and(eq(schema.bookings.id, str(form, "bookingId")), eq(schema.bookings.businessId, ws.business.id)));
  if (!b || b.status === status) return;
  await db.update(schema.bookings).set({ status }).where(and(eq(schema.bookings.id, b.id), eq(schema.bookings.businessId, ws.business.id)));
  if (status === "cancelled" || status === "no_show") {
    await db
      .update(schema.followUps)
      .set({ status: "cancelled", result: `booking ${status.replace("_", " ")}` })
      .where(and(eq(schema.followUps.businessId, ws.business.id), eq(schema.followUps.relatedId, b.id), eq(schema.followUps.kind, "booking_reminder"), eq(schema.followUps.status, "pending")));
  }
  if (status === "no_show") {
    const [type] = await db.select({ name: schema.bookingTypes.name }).from(schema.bookingTypes).where(eq(schema.bookingTypes.id, b.typeId));
    await db.insert(schema.followUps).values({
      businessId: ws.business.id,
      contactId: b.contactId,
      conversationId: b.conversationId,
      kind: "custom",
      dueAt: new Date(Date.now() + 2 * 3600_000),
      brief: `They missed their ${type?.name ?? "booking"} (${b.reference}) on ${formatLocal(b.startsAt, ws.business.timezone)}. Offer them a new time, kindly and without blame.`,
      cancelOn: ["booked", "replied"],
      relatedId: b.id,
      createdBy: "system",
    });
  }
  const { announceBooking } = await import("@/lib/bookings");
  await announceBooking(b.id, status === "cancelled" ? "cancelled" : status === "no_show" ? "no_show" : status === "completed" ? "completed" : "confirmed");
  await audit({ businessId: ws.business.id, actor: ws.user.id, action: "booking.status", target: b.id, detail: { from: b.status, to: status } });
  revalidatePath("/app/bookings");
}

export async function manualBooking(_: FormState, form: FormData): Promise<FormState> {
  try {
    const ws = await authorize("bookings.edit");
    const typeKey = str(form, "typeKey", 60);
    const slot = str(form, "slot", 40);
    if (!typeKey || !slot) return { error: "Pick the booking type and a time." };
    const startsAt = new Date(slot);
    if (Number.isNaN(startsAt.getTime())) return { error: "Pick a time from the list." };
    const contact = await contactByPhone(ws.business.id, ws.business.country, str(form, "phone", 30), str(form, "name", 120) || undefined);
    if (!contact) return { error: "Add a valid phone number (and their name if they're new)." };
    const { booking } = await book({
      businessId: ws.business.id,
      contactId: contact.id,
      typeKey,
      startsAt,
      conversationId: await latestConversation(ws.business.id, contact.id),
      notes: str(form, "notes", 500) || undefined,
      createdBy: "human",
    });
    await audit({ businessId: ws.business.id, actor: ws.user.id, action: "booking.create", target: booking.id, detail: { reference: booking.reference } });
    revalidatePath("/app/bookings");
    return { ok: `Booked ${booking.reference} for ${formatLocal(booking.startsAt, ws.business.timezone)}.` };
  } catch (e) {
    if (e instanceof BookingError) return { error: "That time is no longer free. Pick another." };
    return fail(e);
  }
}

export async function saveBookingType(_: FormState, form: FormData): Promise<FormState> {
  try {
    const ws = await authorize("bookings.edit");
    const name = str(form, "name", 80);
    if (!name) return { error: "Name the booking type." };
    const durationMin = Math.floor(Number(str(form, "durationMin", 5)));
    const capacity = Math.floor(Number(str(form, "capacity", 5)));
    if (!(durationMin >= 10 && durationMin <= 600)) return { error: "Length should be between 10 and 600 minutes." };
    if (!(capacity >= 1 && capacity <= 100)) return { error: "At the same time should be between 1 and 100." };
    const hours: Record<string, [string, string]> = {};
    for (let d = 1; d <= 7; d++) {
      const from = str(form, `from${d}`, 5);
      const to = str(form, `to${d}`, 5);
      if (!from && !to) continue;
      if (!/^\d{2}:\d{2}$/.test(from) || !/^\d{2}:\d{2}$/.test(to) || from >= to) return { error: "Each open day needs a start time before its end time." };
      hours[String(d)] = [from, to];
    }
    const values = {
      name,
      durationMin,
      capacity,
      hours,
      location: str(form, "location", 200) || null,
      notifyEmail: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(str(form, "notifyEmail", 200)) ? str(form, "notifyEmail", 200).toLowerCase() : null,
      requirements: str(form, "requirements", 300) || null,
      active: form.get("active") === "on",
    };
    const id = str(form, "typeId");
    if (id) {
      const r = await db
        .update(schema.bookingTypes)
        .set(values)
        .where(and(eq(schema.bookingTypes.id, id), eq(schema.bookingTypes.businessId, ws.business.id)))
        .returning({ id: schema.bookingTypes.id });
      if (!r.length) return { error: "Booking type not found." };
    } else {
      const key = slugify(name).replace(/-/g, "_");
      const [exists] = await db
        .select({ id: schema.bookingTypes.id })
        .from(schema.bookingTypes)
        .where(and(eq(schema.bookingTypes.businessId, ws.business.id), eq(schema.bookingTypes.key, key)));
      if (exists) return { error: "There is already a booking type with that name." };
      await db.insert(schema.bookingTypes).values({ businessId: ws.business.id, key, ...values });
    }
    revalidatePath("/app/bookings");
    return { ok: "Saved." };
  } catch (e) {
    return fail(e);
  }
}

// ---------------------------------------------------------------- follow-ups

async function ownFollowUp(businessId: string, id: string) {
  const [f] = await db.select().from(schema.followUps).where(and(eq(schema.followUps.id, id), eq(schema.followUps.businessId, businessId)));
  if (!f) throw new Error("Follow-up not found");
  return f;
}

export async function cancelFollowUp(form: FormData) {
  const ws = await authorize("customers.edit");
  const f = await ownFollowUp(ws.business.id, str(form, "followUpId"));
  if (f.status !== "pending") return;
  await db
    .update(schema.followUps)
    .set({ status: "cancelled", result: "cancelled by a person" })
    .where(and(eq(schema.followUps.id, f.id), eq(schema.followUps.businessId, ws.business.id)));
  revalidatePath("/app/follow-ups");
}

export async function sendFollowUpNow(form: FormData) {
  const ws = await authorize("customers.edit");
  const f = await ownFollowUp(ws.business.id, str(form, "followUpId"));
  if (f.status !== "pending") return;
  await db.update(schema.followUps).set({ dueAt: new Date() }).where(and(eq(schema.followUps.id, f.id), eq(schema.followUps.businessId, ws.business.id)));
  revalidatePath("/app/follow-ups");
}

export async function planFollowUp(_: FormState, form: FormData): Promise<FormState> {
  try {
    const ws = await authorize("customers.edit");
    const contactId = str(form, "contactId");
    const contact = contactId
      ? await ownContact(ws.business.id, contactId)
      : await contactByPhone(ws.business.id, ws.business.country, str(form, "phone", 30));
    if (!contact) return { error: "No customer with that phone number." };
    const kind = str(form, "kind", 30);
    if (!FOLLOW_UP_KINDS.includes(kind)) return { error: "Pick what kind of follow-up this is." };
    const brief = str(form, "brief", 1000);
    if (brief.length < 5) return { error: "Say what the message should be about." };
    const day = str(form, "day", 10);
    const time = str(form, "time", 5) || "10:00";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^\d{2}:\d{2}$/.test(time)) return { error: "Pick a day and time." };
    const dueAt = zonedToUtc(day, time, ws.business.timezone);
    if (dueAt.getTime() < Date.now() - 60_000) return { error: "Pick a time in the future." };
    if (["birthday", "reengage"].includes(kind) && contact.marketingConsent !== true) {
      return { error: "This kind of message needs their marketing consent. Use \"custom\" for a service message, or record their consent first." };
    }
    await db.insert(schema.followUps).values({
      businessId: ws.business.id,
      contactId: contact.id,
      conversationId: await latestConversation(ws.business.id, contact.id),
      kind,
      dueAt,
      brief,
      fixedText: form.get("fixed") === "on" ? brief : null,
      cancelOn: form.get("cancelOnReply") === "on" ? ["replied"] : [],
      createdBy: "human",
    });
    revalidatePath("/app/follow-ups");
    if (contactId) revalidatePath(`/app/customers/${contactId}`);
    return { ok: `Planned for ${formatLocal(dueAt, ws.business.timezone)}.` };
  } catch (e) {
    return fail(e);
  }
}

/** Two records for the same person: everything moves to the one being viewed. */
export async function mergeCustomer(form: FormData) {
  const ws = await authorize("customers.edit");
  const keep = String(form.get("keepId"));
  const other = String(form.get("mergeId"));
  const { mergeContacts } = await import("@/lib/memory");
  await mergeContacts(ws.business.id, keep, other);
  await audit({ businessId: ws.business.id, actor: ws.user.id, action: "customer.merge", target: keep, detail: { merged: other } });
  revalidatePath(`/app/customers/${keep}`);
}

export async function refreshSummary(form: FormData) {
  const ws = await authorize("customers.edit");
  const id = String(form.get("contactId"));
  const [c] = await db.select({ id: schema.contacts.id }).from(schema.contacts).where(and(eq(schema.contacts.id, id), eq(schema.contacts.businessId, ws.business.id)));
  if (!c) return;
  const { summarizeContact } = await import("@/lib/memory");
  await summarizeContact(id);
  revalidatePath(`/app/customers/${id}`);
}
