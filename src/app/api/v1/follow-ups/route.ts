import { z } from "zod";
import { db, schema } from "@/db";
import { api, apiAuth } from "@/lib/api-auth";
import { upsertContact } from "@/lib/contacts";

export const dynamic = "force-dynamic";

const body = z.object({
  contact: z.object({ name: z.string().max(120).optional(), phone: z.string().max(30).optional(), email: z.string().email().optional() }),
  due_at: z.string().datetime({ offset: true }),
  brief: z.string().min(3).max(500),
  fixed_text: z.string().max(2000).optional(),
  template: z.string().max(120).optional(),
});

export const POST = api(async (req: Request) => {
  const { businessId } = await apiAuth(req, "followups:write");
  const b = body.parse(await req.json());
  const contact = await upsertContact(businessId, b.contact);
  const [f] = await db
    .insert(schema.followUps)
    .values({ businessId, contactId: contact.id, kind: "custom", dueAt: new Date(b.due_at), brief: b.brief, fixedText: b.fixed_text ?? null, templateName: b.template ?? null, cancelOn: [], createdBy: "api" })
    .returning({ id: schema.followUps.id });
  return Response.json({ id: f.id }, { status: 201 });
});
