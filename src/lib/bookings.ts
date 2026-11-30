import { and, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { cancelFollowUps } from "@/lib/conversations";
import { emit } from "@/lib/events";
import { enqueue } from "@/lib/queue";
import { reference } from "@/lib/refs";
import { addDays, formatLocal, isoWeekday, localDay, zonedToUtc } from "@/lib/time";

export class BookingError extends Error {}

const DEFAULT_HOURS: Record<string, [string, string]> = { "1": ["09:00", "17:00"], "2": ["09:00", "17:00"], "3": ["09:00", "17:00"], "4": ["09:00", "17:00"], "5": ["09:00", "17:00"], "6": ["10:00", "14:00"] };

/** Free start times for a booking type on a local day (or the next few days). */
export async function availability(businessId: string, typeKey: string, fromDay?: string, days = 3) {
  const [biz] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, businessId));
  const [type] = await db
    .select()
    .from(schema.bookingTypes)
    .where(and(eq(schema.bookingTypes.businessId, businessId), eq(schema.bookingTypes.key, typeKey), eq(schema.bookingTypes.active, true)));
  if (!biz || !type) throw new BookingError(`No "${typeKey}" bookings are set up.`);
  const tz = biz.timezone;
  const today = localDay(new Date(), tz);
  const start = fromDay && fromDay >= today ? fromDay : today;
  const end = addDays(start, days);
  const taken = await db
    .select({ startsAt: schema.bookings.startsAt, endsAt: schema.bookings.endsAt })
    .from(schema.bookings)
    .where(
      and(
        eq(schema.bookings.typeId, type.id),
        inArray(schema.bookings.status, ["requested", "confirmed"]),
        gte(schema.bookings.startsAt, zonedToUtc(start, "00:00", tz)),
        lt(schema.bookings.startsAt, zonedToUtc(end, "00:00", tz)),
      ),
    );
  const hours = Object.keys(type.hours ?? {}).length ? type.hours : DEFAULT_HOURS;
  const out: Array<{ day: string; slots: Array<{ startsAt: string; label: string }> }> = [];
  const soonest = Date.now() + 60 * 60_000; // at least an hour's notice
  for (let i = 0; i < days; i++) {
    const day = addDays(start, i);
    const h = hours[String(isoWeekday(day))];
    if (!h) continue;
    const slots = [];
    for (let t = zonedToUtc(day, h[0], tz).getTime(); t + type.durationMin * 60_000 <= zonedToUtc(day, h[1], tz).getTime(); t += type.durationMin * 60_000) {
      if (t < soonest) continue;
      const overlapping = taken.filter((b) => b.startsAt.getTime() < t + type.durationMin * 60_000 && b.endsAt.getTime() > t).length;
      if (overlapping < type.capacity) slots.push({ startsAt: new Date(t).toISOString(), label: formatLocal(new Date(t), tz) });
    }
    if (slots.length) out.push({ day, slots });
  }
  return { type, timezone: tz, days: out };
}

export async function book(input: {
  businessId: string;
  contactId: string;
  typeKey: string;
  startsAt: Date;
  productId?: string | null;
  conversationId?: string | null;
  notes?: string;
  createdBy: "ai" | "human" | "api";
  /** "requested" while a person still has to approve the agent's reply (approval mode). */
  status?: "confirmed" | "requested";
}) {
  const { type, days } = await availability(input.businessId, input.typeKey, localDay(input.startsAt, (await tzOf(input.businessId))), 1);
  const free = days.flatMap((d) => d.slots).some((s) => new Date(s.startsAt).getTime() === input.startsAt.getTime());
  if (!free) throw new BookingError("That time is not available. Offer another slot from check_availability.");
  const [b] = await db
    .insert(schema.bookings)
    .values({
      businessId: input.businessId,
      reference: reference("BK"),
      typeId: type.id,
      contactId: input.contactId,
      productId: input.productId ?? null,
      conversationId: input.conversationId ?? null,
      startsAt: input.startsAt,
      endsAt: new Date(input.startsAt.getTime() + type.durationMin * 60_000),
      notes: input.notes ?? null,
      createdBy: input.createdBy,
      status: input.status ?? "confirmed",
    })
    .returning();
  await cancelFollowUps(input.contactId, "booked");
    // Day before; for bookings made at short notice, 2 hours before; for same-hour bookings, 30 minutes before.
  const start = input.startsAt.getTime();
  const reminderAt = [start - 24 * 3600_000, start - 2 * 3600_000, start - 30 * 60_000].find((t) => t > Date.now() + 5 * 60_000) ?? 0;
  if (reminderAt) {
    await db.insert(schema.followUps).values({
      businessId: input.businessId,
      contactId: input.contactId,
      conversationId: input.conversationId ?? null,
      kind: "booking_reminder",
      dueAt: new Date(reminderAt),
      brief: `Remind them of their ${type.name} (${b.reference}). ${type.requirements ?? ""} ${type.location ? `Location: ${type.location}.` : ""}`.trim(),
      cancelOn: [],
      relatedId: b.id,
      createdBy: "system",
    });
  }
  if (b.status === "confirmed") await announce(b.id, "created");
  return { booking: b, type };
}

async function tzOf(businessId: string) {
  const [b] = await db.select({ tz: schema.businesses.timezone }).from(schema.businesses).where(eq(schema.businesses.id, businessId));
  return b?.tz ?? "Africa/Lagos";
}

type BookingEvent = "created" | "rescheduled" | "cancelled" | "confirmed" | "completed" | "no_show";

/** Webhook subscribers (EJO, a website) and the booking type's notify address hear about every change. */
export const announceBooking = (bookingId: string, event: BookingEvent) => announce(bookingId, event);

async function announce(bookingId: string, event: BookingEvent) {
  const [b] = await db.select().from(schema.bookings).where(eq(schema.bookings.id, bookingId));
  if (!b) return;
  const [type] = await db.select().from(schema.bookingTypes).where(eq(schema.bookingTypes.id, b.typeId));
  const name = event === "created" ? "booking.created" : event === "cancelled" ? "booking.cancelled" : "booking.updated";
  await emit(b.businessId, name as "booking.created", { bookingId: b.id, reference: b.reference, type: type?.key, status: b.status, event, startsAt: b.startsAt.toISOString(), endsAt: b.endsAt.toISOString(), contactId: b.contactId, productId: b.productId });
  if (type?.notifyEmail) await enqueue("booking.notify", { bookingId: b.id, event }, { businessId: b.businessId, dedupeKey: `bknotify:${b.id}:${event}:${b.startsAt.getTime()}` });
}

/** A person approved the agent's reply that made these bookings: they become confirmed. */
export async function confirmBookings(businessId: string, references: string[]) {
  if (!references.length) return;
  const rows = await db
    .update(schema.bookings)
    .set({ status: "confirmed" })
    .where(and(eq(schema.bookings.businessId, businessId), inArray(schema.bookings.reference, references), eq(schema.bookings.status, "requested")))
    .returning({ id: schema.bookings.id });
  for (const r of rows) await announce(r.id, "created");
}

async function findBooking(businessId: string, ref: string, contactId?: string) {
  const [b] = await db
    .select()
    .from(schema.bookings)
    .where(and(eq(schema.bookings.businessId, businessId), eq(schema.bookings.reference, ref), contactId ? eq(schema.bookings.contactId, contactId) : undefined));
  if (!b) throw new BookingError("Booking not found.");
  return b;
}

/** Move a booking to another free slot; the reminder moves with it. */
export async function reschedule(input: { businessId: string; reference: string; startsAt: Date; contactId?: string; by: string }) {
  const b = await findBooking(input.businessId, input.reference, input.contactId);
  if (!["requested", "confirmed"].includes(b.status)) throw new BookingError(`This booking is ${b.status}; it can't be moved.`);
  const [type] = await db.select().from(schema.bookingTypes).where(eq(schema.bookingTypes.id, b.typeId));
  const { days } = await availability(input.businessId, type.key, localDay(input.startsAt, await tzOf(input.businessId)), 1);
  const free = days.flatMap((d) => d.slots).some((s) => new Date(s.startsAt).getTime() === input.startsAt.getTime());
  if (!free) throw new BookingError("That time is not available. Offer another slot from check_availability.");
  const [moved] = await db
    .update(schema.bookings)
    .set({ startsAt: input.startsAt, endsAt: new Date(input.startsAt.getTime() + type.durationMin * 60_000), remindedAt: null, notes: sql`coalesce(${schema.bookings.notes} || E'\n', '') || ${`Moved by ${input.by}`}` })
    .where(eq(schema.bookings.id, b.id))
    .returning();
  await db.execute(sql`update follow_ups set due_at = ${new Date(Math.max(Date.now() + 60_000, input.startsAt.getTime() - 24 * 3600_000))} where related_id = ${b.id} and kind = 'booking_reminder' and status = 'pending'`);
  await announce(b.id, "rescheduled");
  return { booking: moved, type };
}

export async function cancelBooking(input: { businessId: string; reference: string; reason?: string; contactId?: string; by: string }) {
  const b = await findBooking(input.businessId, input.reference, input.contactId);
  if (b.status === "cancelled") return b;
  const [c] = await db
    .update(schema.bookings)
    .set({ status: "cancelled", notes: sql`coalesce(${schema.bookings.notes} || E'\n', '') || ${`Cancelled by ${input.by}${input.reason ? `: ${input.reason}` : ""}`}` })
    .where(eq(schema.bookings.id, b.id))
    .returning();
  await db.execute(sql`update follow_ups set status = 'cancelled', result = 'booking cancelled' where related_id = ${b.id} and status = 'pending'`);
  await announce(b.id, "cancelled");
  return c;
}

/** Status changes from the team or another system (EJO): confirmed, completed, no-show. */
export async function setBookingStatus(input: { businessId: string; reference: string; status: "confirmed" | "completed" | "no_show"; by: string }) {
  const b = await findBooking(input.businessId, input.reference);
  const [u] = await db.update(schema.bookings).set({ status: input.status }).where(eq(schema.bookings.id, b.id)).returning();
  if (input.status === "no_show") {
    await db.insert(schema.followUps).values({ businessId: b.businessId, contactId: b.contactId, conversationId: b.conversationId, kind: "custom", dueAt: new Date(Date.now() + 2 * 3600_000), brief: "They missed their appointment. Check they are fine and offer them a new time.", cancelOn: ["replied", "booked"], relatedId: b.id, createdBy: "system" });
  }
  await announce(b.id, input.status);
  return u;
}

/** A calendar invite (RFC 5545) so the booking lands in the team's calendar or EJO's mailbox. */
export function icsFor(b: { reference: string; startsAt: Date; endsAt: Date; status: string }, title: string, description: string, location?: string | null, sequence = 0) {
  const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/([,;])/g, "\\$1").replace(/\r?\n/g, "\\n");
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Seseo//Bookings//EN",
    `METHOD:${b.status === "cancelled" ? "CANCEL" : "REQUEST"}`,
    "BEGIN:VEVENT",
    `UID:${b.reference}@seseo`,
    `SEQUENCE:${sequence}`,
    `DTSTAMP:${stamp(new Date())}`,
    `DTSTART:${stamp(b.startsAt)}`,
    `DTEND:${stamp(b.endsAt)}`,
    `SUMMARY:${esc(title)}`,
    `DESCRIPTION:${esc(description)}`,
    ...(location ? [`LOCATION:${esc(location)}`] : []),
    `STATUS:${b.status === "cancelled" ? "CANCELLED" : "CONFIRMED"}`,
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
}

/** The booking.notify job: email the booking type's address with the details and a calendar invite. */
export async function notifyBooking(bookingId: string, event: BookingEvent) {
  const [b] = await db.select().from(schema.bookings).where(eq(schema.bookings.id, bookingId));
  if (!b) return;
  const [[type], [contact], [biz]] = await Promise.all([
    db.select().from(schema.bookingTypes).where(eq(schema.bookingTypes.id, b.typeId)),
    db.select().from(schema.contacts).where(eq(schema.contacts.id, b.contactId)),
    db.select().from(schema.businesses).where(eq(schema.businesses.id, b.businessId)),
  ]);
  if (!type?.notifyEmail) return;
  const [product] = b.productId ? await db.select({ name: schema.products.name }).from(schema.products).where(eq(schema.products.id, b.productId)) : [];
  const when = formatLocal(b.startsAt, biz.timezone);
  const who = contact?.name ?? "Customer";
  const verb = { created: "New", rescheduled: "Moved", cancelled: "Cancelled", confirmed: "Confirmed", completed: "Completed", no_show: "No-show" }[event];
  // The reference in brackets keeps every update on the same support thread in EJO.
  const subject = `[${b.reference}] ${verb} ${type.name.toLowerCase()}: ${who}, ${when}`;
  const text = [
    `${verb} ${type.name.toLowerCase()} booked through Seseo for ${biz.name}.`,
    "",
    `Reference: ${b.reference}`,
    `When: ${when} (${biz.timezone})`,
    `Customer: ${who}`,
    `Phone: ${contact?.phone ?? "not given"}`,
    `Email: ${contact?.email ?? "not given"}`,
    ...(product ? [`Vehicle / product: ${product.name}`] : []),
    ...(b.notes ? [`Notes: ${b.notes}`] : []),
    `Status: ${b.status}`,
    "",
    "Reply to the customer from Seseo's inbox, or change the booking with the Seseo API (PATCH /api/v1/bookings/<reference>).",
  ].join("\n");
  const ics = icsFor(b, `${type.name}: ${who}`, text, type.location, Math.floor((Date.now() - b.createdAt.getTime()) / 1000));
  const { sendMail } = await import("@/lib/mail");
  await sendMail({ to: type.notifyEmail, subject, text, icalEvent: { method: b.status === "cancelled" ? "CANCEL" : "REQUEST", content: ics } });
}
