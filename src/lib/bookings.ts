import { and, eq, gte, inArray, lt } from "drizzle-orm";
import { db, schema } from "@/db";
import { cancelFollowUps } from "@/lib/conversations";
import { emit } from "@/lib/events";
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
    })
    .returning();
  await cancelFollowUps(input.contactId, "booked");
  // Reminder the day before (or 2 hours before when booked for tomorrow morning).
  const dayBefore = input.startsAt.getTime() - 24 * 3600_000;
  const reminderAt = dayBefore > Date.now() ? dayBefore : input.startsAt.getTime() - 2 * 3600_000;
  if (reminderAt > Date.now()) {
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
  await emit(input.businessId, "booking.created", { bookingId: b.id, reference: b.reference, type: type.key, startsAt: b.startsAt.toISOString(), contactId: input.contactId, productId: b.productId });
  return { booking: b, type };
}

async function tzOf(businessId: string) {
  const [b] = await db.select({ tz: schema.businesses.timezone }).from(schema.businesses).where(eq(schema.businesses.id, businessId));
  return b?.tz ?? "Africa/Lagos";
}
