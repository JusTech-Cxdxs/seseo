import { z } from "zod";
import { api, apiAuth, ApiError } from "@/lib/api-auth";
import { conversationOn, upsertContact } from "@/lib/contacts";
import { sendMessage } from "@/lib/conversations";

export const dynamic = "force-dynamic";

const body = z.object({
  phone: z.string().optional(),
  email: z.string().email().optional(),
  name: z.string().max(120).optional(),
  channel: z.enum(["whatsapp", "email", "sms", "telegram"]).default("whatsapp"),
  text: z.string().min(1).max(4000),
  template: z.object({ name: z.string(), language: z.string().default("en"), params: z.array(z.string()).default([]) }).optional(),
});

/**
 * Send a message to a customer from another system ("Your vehicle is ready for pick-up").
 * On WhatsApp, outside the 24-hour window, pass an approved template.
 */
export const POST = api(async (req: Request) => {
  const { businessId } = await apiAuth(req, "messages:send");
  const b = body.parse(await req.json());
  const contact = await upsertContact(businessId, { phone: b.phone, email: b.email, name: b.name });
  const conv = await conversationOn(businessId, contact.id, b.channel);
  if (!conv) throw new ApiError(409, `No active ${b.channel} channel is connected.`);
  const m = await sendMessage(conv.id, { text: b.text, template: b.template }, { author: "system", meta: { via: "api" } });
  return Response.json({ id: m.id, status: m.status, conversation_id: conv.id }, { status: 202 });
});
