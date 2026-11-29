import { eq } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "@/db";
import { api, apiAuth } from "@/lib/api-auth";
import { audit } from "@/lib/audit";
import { conversationOn, upsertContact } from "@/lib/contacts";

export const dynamic = "force-dynamic";

/**
 * Tell Seseo something happened in another system, so the agent can act on it:
 *   enquiry           a form on the website: the agent opens the conversation on WhatsApp
 *   vehicle.delivered after-sale check-in a week later
 *   service.due       service reminder
 *   job.completed     "your vehicle is ready"
 *   invoice.due       payment reminder
 *   any other type    stored on the customer's timeline; add follow_up to act on it
 */
const body = z.object({
  type: z.string().min(2).max(60),
  contact: z.object({ name: z.string().max(120).optional(), phone: z.string().max(30).optional(), email: z.string().email().optional() }),
  message: z.string().max(4000).optional(),
  data: z.record(z.string(), z.unknown()).default({}),
  reference: z.string().max(80).optional(),
  follow_up: z.object({ after_minutes: z.number().int().min(0).max(525_600), brief: z.string().max(500) }).optional(),
});

const DEFAULTS: Record<string, { afterMinutes: number; kind: string; brief: (d: Record<string, unknown>, msg?: string) => string }> = {
  enquiry: { afterMinutes: 0, kind: "custom", brief: (d, msg) => `They sent an enquiry on the website${d.product ? ` about ${d.product}` : ""}${msg ? `: "${msg.slice(0, 300)}"` : ""}. Introduce yourself, thank them, and help them take the next step.` },
  "vehicle.delivered": { afterMinutes: 7 * 1440, kind: "after_sale", brief: (d) => `Ask how they are enjoying their ${d.model ?? "vehicle"}, and remind them of the first free service.` },
  "service.due": { afterMinutes: 0, kind: "custom", brief: (d) => `Their ${d.model ?? "vehicle"} is due for a service${d.due ? ` on ${d.due}` : ""}. Offer to book it.` },
  "job.completed": { afterMinutes: 0, kind: "custom", brief: (d) => `Their ${d.model ?? "vehicle"} is ready for collection${d.reference ? ` (job ${d.reference})` : ""}.` },
  "invoice.due": { afterMinutes: 0, kind: "payment_reminder", brief: (d) => `Remind them that invoice ${d.reference ?? ""} is due${d.amount ? ` (${d.amount})` : ""}.` },
};

export const POST = api(async (req: Request) => {
  const { businessId, actor } = await apiAuth(req, "events:write");
  const b = body.parse(await req.json());
  const contact = await upsertContact(businessId, { ...b.contact, source: { system: "api", event: b.type } });
  const def = DEFAULTS[b.type];
  const plan = b.follow_up ? { afterMinutes: b.follow_up.after_minutes, kind: "custom", brief: () => b.follow_up!.brief } : def;
  let followUpId: string | null = null;
  if (plan) {
    const conv = contact.phone ? await conversationOn(businessId, contact.id, "whatsapp") : contact.email ? await conversationOn(businessId, contact.id, "email") : null;
    const [channel] = conv ? await db.select().from(schema.channels).where(eq(schema.channels.id, conv.channelId)) : [];
    const templates = ((channel?.config as { templates?: Record<string, string> })?.templates ?? {}) as Record<string, string>;
    const [f] = await db
      .insert(schema.followUps)
      .values({
        businessId,
        contactId: contact.id,
        conversationId: conv?.id ?? null,
        kind: plan.kind,
        dueAt: new Date(Date.now() + plan.afterMinutes * 60_000),
        brief: plan.brief(b.data, b.message),
        templateName: b.type === "enquiry" ? (templates.first_contact ?? null) : null,
        cancelOn: b.type === "enquiry" ? ["replied"] : [],
        relatedId: b.reference ?? null,
        createdBy: "api",
      })
      .returning({ id: schema.followUps.id });
    followUpId = f.id;
  }
  await audit({ businessId, actor, action: `event.${b.type}`, target: contact.id, detail: { reference: b.reference, data: b.data } });
  return Response.json({ ok: true, contact_id: contact.id, follow_up_id: followUpId }, { status: 202 });
});
