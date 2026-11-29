import { and, eq, or } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "@/db";
import { api, apiAuth, ApiError } from "@/lib/api-auth";
import { upsertContact } from "@/lib/contacts";
import { normalizePhone } from "@/lib/phone";

export const dynamic = "force-dynamic";

const body = z.object({
  name: z.string().max(120).optional(),
  phone: z.string().max(30).optional(),
  email: z.string().email().optional(),
  birthday: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  city: z.string().max(80).optional(),
  tags: z.array(z.string().max(40)).max(20).optional(),
  marketing_consent: z.boolean().optional(),
  facts: z.record(z.string(), z.string().max(300)).optional(),
  external_ref: z.string().max(120).optional(),
  source: z.string().max(60).optional(),
});

/** Create or update a customer. Matched by phone, then email. */
export const POST = api(async (req: Request) => {
  const { businessId } = await apiAuth(req, "contacts:write");
  const b = body.parse(await req.json());
  const c = await upsertContact(businessId, { ...b, marketingConsent: b.marketing_consent, externalRef: b.external_ref, source: b.source ? { system: b.source } : undefined });
  return Response.json({ id: c.id, name: c.name, phone: c.phone, email: c.email, stage: c.stage }, { status: 201 });
});

/** Look a customer up by phone or email, with what Seseo knows about them. */
export const GET = api(async (req: Request) => {
  const { businessId } = await apiAuth(req, "contacts:read");
  const q = new URL(req.url).searchParams;
  const phone = normalizePhone(q.get("phone"));
  const email = q.get("email")?.toLowerCase();
  if (!phone && !email) throw new ApiError(422, "Pass ?phone= or ?email=");
  const [c] = await db
    .select()
    .from(schema.contacts)
    .where(and(eq(schema.contacts.businessId, businessId), or(phone ? eq(schema.contacts.phone, phone) : undefined, email ? eq(schema.contacts.email, email) : undefined)));
  if (!c || c.deletedAt) throw new ApiError(404, "No such customer.");
  const facts = await db.select({ label: schema.contactFacts.label, value: schema.contactFacts.value }).from(schema.contactFacts).where(eq(schema.contactFacts.contactId, c.id));
  return Response.json({ id: c.id, name: c.name, phone: c.phone, email: c.email, stage: c.stage, lifetime_value: c.lifetimeValue, summary: c.summary, tags: c.tags, facts });
});
