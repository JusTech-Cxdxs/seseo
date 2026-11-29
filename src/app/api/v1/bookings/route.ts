import { z } from "zod";
import { api, apiAuth, ApiError } from "@/lib/api-auth";
import { book, BookingError } from "@/lib/bookings";
import { upsertContact } from "@/lib/contacts";

export const dynamic = "force-dynamic";

const body = z.object({
  type: z.string(),
  starts_at: z.string().datetime({ offset: true }),
  contact: z.object({ name: z.string().max(120), phone: z.string().max(30).optional(), email: z.string().email().optional() }),
  notes: z.string().max(1000).optional(),
});

/** Book from another system (a dealership website's test-drive form, a call centre). Reminders follow automatically. */
export const POST = api(async (req: Request) => {
  const { businessId } = await apiAuth(req, "bookings:write");
  const b = body.parse(await req.json());
  const contact = await upsertContact(businessId, b.contact);
  try {
    const r = await book({ businessId, contactId: contact.id, typeKey: b.type, startsAt: new Date(b.starts_at), notes: b.notes, createdBy: "api" });
    return Response.json({ reference: r.booking.reference, starts_at: r.booking.startsAt, ends_at: r.booking.endsAt, status: r.booking.status }, { status: 201 });
  } catch (e) {
    if (e instanceof BookingError) throw new ApiError(409, e.message);
    throw e;
  }
});
