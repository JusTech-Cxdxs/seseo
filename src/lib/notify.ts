import { and, desc, eq } from "drizzle-orm";
import nodemailer from "nodemailer";
import { db, schema } from "@/db";
import { adapter, contextOf, inWindow } from "@/lib/channels";
import { normalizePhone } from "@/lib/phone";
import { env } from "@/lib/env";
import { platformFetch } from "@/lib/channels/http";

/**
 * Messages to the business owner (money brief, urgent hand-overs): by WhatsApp from the business's own
 * number, using an approved utility template since the owner may not have written in the last 24 hours,
 * and by email.
 */
/**
 * WhatsApp template parameters may not contain line breaks, tabs or more than four spaces in a row, and
 * are limited in length: the multi-line brief is flattened into one line for the template version.
 */
export function templateParam(text: string, max = 1000) {
  const flat = text
    .split(/\r?\n+/)
    .map((l) => l.trim())
    .filter(Boolean)
    .join(" | ")
    .replace(/\t/g, " ")
    .replace(/ {4,}/g, "   ");
  return flat.length > max ? flat.slice(0, max - 1).replace(/\s+\S*$/, "") + "…" : flat;
}

/** Has the owner written to this business's WhatsApp in the last 24 hours? Then a free normal message can go. */
async function ownerInWindow(businessId: string, ownerPhone: string) {
  const phone = normalizePhone(ownerPhone);
  if (!phone) return false;
  const [c] = await db
    .select({ lastInboundAt: schema.conversations.lastInboundAt })
    .from(schema.conversations)
    .innerJoin(schema.contacts, eq(schema.contacts.id, schema.conversations.contactId))
    .innerJoin(schema.channels, eq(schema.channels.id, schema.conversations.channelId))
    .where(and(eq(schema.conversations.businessId, businessId), eq(schema.contacts.phone, phone), eq(schema.channels.kind, "whatsapp")))
    .orderBy(desc(schema.conversations.lastInboundAt))
    .limit(1);
  return !!c && inWindow("whatsapp", c.lastInboundAt);
}

export async function notifyOwner(businessId: string, subject: string, text: string, opts: { link?: string } = {}) {
  const [biz] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, businessId));
  const to = (biz?.briefTo ?? {}) as { whatsapp?: string; email?: string; template?: string };
  const sent: string[] = [];
  if (to.whatsapp) {
    const [wa] = await db.select().from(schema.channels).where(and(eq(schema.channels.businessId, businessId), eq(schema.channels.kind, "whatsapp"), eq(schema.channels.status, "active"))).limit(1);
    if (wa) {
      try {
        const full = opts.link ? `${text}\n\n${opts.link}` : text;
        const free = await ownerInWindow(businessId, to.whatsapp);
        await adapter("whatsapp").send(
          contextOf(wa),
          to.whatsapp.replace(/^\+/, ""),
          free
            ? { text: full.slice(0, 4096) }
            : // Outside the window: the approved utility template, with the message flattened into its one parameter.
              { text: full, template: { name: to.template || "money_brief", language: "en", params: [templateParam(full)] } },
        );
        sent.push(`whatsapp:${to.whatsapp}`);
      } catch (e) {
        console.error("[notify] whatsapp", e instanceof Error ? e.message : e);
      }
    }
  }
  if (to.email) {
    try {
      if (env.deliveryMode === "dry-run" || !process.env.SMTP_HOST) {
        await platformFetch("smtp://dry-run", { body: { to: to.email, subject, text } });
      } else {
        const t = nodemailer.createTransport({
          host: process.env.SMTP_HOST,
          port: Number(process.env.SMTP_PORT ?? 587),
          secure: Number(process.env.SMTP_PORT ?? 587) === 465,
          auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD ?? "" } : undefined,
        });
        await t.sendMail({ from: process.env.MAIL_FROM ?? "Seseo <brief@seseo.app>", to: to.email, subject, text: opts.link ? `${text}\n\n${opts.link}` : text });
      }
      sent.push(`email:${to.email}`);
    } catch (e) {
      console.error("[notify] email", e instanceof Error ? e.message : e);
    }
  }
  return sent;
}

/**
 * Phone alerts to the team (Web Push), queued so the request or job that noticed never waits on push
 * services. Types and who receives them: lib/push. Does nothing until VAPID keys are configured.
 */
export async function alertTeam(
  businessId: string,
  type: import("@/lib/push").PushType,
  data: { conversationId?: string; reason?: string; title?: string; body?: string; paymentId?: string; dedupe?: string } = {},
) {
  const { vapidConfig } = await import("@/lib/push");
  if (!vapidConfig()) return null;
  const { enqueue } = await import("@/lib/queue");
  const { dedupe, ...rest } = data;
  return enqueue("push.send", { businessId, type, ...rest }, { businessId, dedupeKey: dedupe ? `push:${dedupe}` : null, maxAttempts: 3 });
}
