import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "@/db";
import { api, apiAuth, ApiError } from "@/lib/api-auth";
import { BookingError, cancelBooking, reschedule, setBookingStatus } from "@/lib/bookings";
import { inWindow } from "@/lib/channels";
import { sendMessage } from "@/lib/conversations";
import { formatLocal } from "@/lib/time";

export const dynamic = "force-dynamic";

/** One booking, for the system that holds the workshop calendar (EJO) to check. */
export const GET = api(async (req: Request, { params }: { params: Promise<{ reference: string }> }) => {
  const { businessId } = await apiAuth(req, "bookings:write");
  const { reference } = await params;
  const [b] = await db.select().from(schema.bookings).where(and(eq(schema.bookings.businessId, businessId), eq(schema.bookings.reference, reference)));
  if (!b) throw new ApiError(404, "No such booking.");
  return Response.json({ reference: b.reference, status: b.status, starts_at: b.startsAt, ends_at: b.endsAt, contact_id: b.contactId, notes: b.notes });
});

const body = z.object({
  status: z.enum(["confirmed", "completed", "no_show", "cancelled"]).optional(),
  starts_at: z.string().datetime({ offset: true }).optional(),
  reason: z.string().max(300).optional(),
  /** Tell the customer on their channel (default true). */
  notify_customer: z.boolean().default(true),
});

/**
 * Confirm, move, complete or cancel a booking from another system (EJO's workshop, a call centre).
 * The customer is told on the channel they booked on: inside the 24-hour window as a normal message,
 * otherwise with the channel's "booking_update" template when one is set.
 */
export const PATCH = api(async (req: Request, { params }: { params: Promise<{ reference: string }> }) => {
  const { businessId, actor } = await apiAuth(req, "bookings:write");
  const { reference } = await params;
  const b = body.parse(await req.json());
  if (!b.status && !b.starts_at) throw new ApiError(422, "Send status or starts_at.");
  const [biz] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, businessId));
  try {
    let booking;
    let message: string | null = null;
    if (b.starts_at) {
      const r = await reschedule({ businessId, reference, startsAt: new Date(b.starts_at), by: actor });
      booking = r.booking;
      message = `Your ${r.type.name.toLowerCase()} (${reference}) has been moved to ${formatLocal(r.booking.startsAt, biz.timezone)}.${b.reason ? ` ${b.reason}` : ""} Reply here if that time doesn't work.`;
    }
    if (b.status === "cancelled") {
      booking = await cancelBooking({ businessId, reference, reason: b.reason, by: actor });
      message = `Your booking ${reference} has been cancelled${b.reason ? `: ${b.reason}` : ""}. Reply here and we'll find you a new time.`;
    } else if (b.status) {
      booking = await setBookingStatus({ businessId, reference, status: b.status, by: actor });
      if (b.status === "confirmed" && !b.starts_at) message = `Your booking ${reference} is confirmed for ${formatLocal(booking.startsAt, biz.timezone)}. See you then!`;
    }
    let notified: string | null = null;
    if (b.notify_customer && message && booking?.conversationId) notified = await tellCustomer(booking.conversationId, message, reference);
    return Response.json({ reference, status: booking!.status, starts_at: booking!.startsAt, customer_notified: notified });
  } catch (e) {
    if (e instanceof BookingError) throw new ApiError(e.message === "Booking not found." ? 404 : 409, e.message);
    throw e;
  }
});

async function tellCustomer(conversationId: string, text: string, reference: string) {
  const [conv] = await db.select().from(schema.conversations).where(eq(schema.conversations.id, conversationId));
  const [ch] = conv ? await db.select().from(schema.channels).where(eq(schema.channels.id, conv.channelId)) : [];
  if (!conv || !ch) return null;
  if (inWindow(ch.kind, conv.lastInboundAt)) {
    await sendMessage(conversationId, { text }, { author: "system", meta: { booking: reference } });
    return "message";
  }
  const template = ((ch.config as { templates?: Record<string, string> }).templates ?? {}).booking_update;
  if (!template) return null; // outside the window with no template: nothing may be sent
  await sendMessage(conversationId, { text, template: { name: template, language: "en", params: [text.replace(/\n/g, " ").slice(0, 900)] } }, { author: "system", meta: { booking: reference } });
  return "template";
}
