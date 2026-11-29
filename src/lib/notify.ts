import { and, eq } from "drizzle-orm";
import nodemailer from "nodemailer";
import { db, schema } from "@/db";
import { adapter, contextOf } from "@/lib/channels";
import { env } from "@/lib/env";
import { platformFetch } from "@/lib/channels/http";

/**
 * Messages to the business owner (money brief, urgent hand-overs): by WhatsApp from the business's own
 * number, using an approved utility template since the owner may not have written in the last 24 hours,
 * and by email.
 */
export async function notifyOwner(businessId: string, subject: string, text: string) {
  const [biz] = await db.select().from(schema.businesses).where(eq(schema.businesses.id, businessId));
  const to = (biz?.briefTo ?? {}) as { whatsapp?: string; email?: string; template?: string };
  const sent: string[] = [];
  if (to.whatsapp) {
    const [wa] = await db.select().from(schema.channels).where(and(eq(schema.channels.businessId, businessId), eq(schema.channels.kind, "whatsapp"), eq(schema.channels.status, "active"))).limit(1);
    if (wa) {
      try {
        await adapter("whatsapp").send(contextOf(wa), to.whatsapp.replace(/^\+/, ""), {
          text,
          // The template has one body parameter that carries the whole brief.
          template: { name: to.template || "money_brief", language: "en", params: [text.slice(0, 1000)] },
        });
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
        await t.sendMail({ from: process.env.MAIL_FROM ?? "Seseo <brief@seseo.app>", to: to.email, subject, text });
      }
      sent.push(`email:${to.email}`);
    } catch (e) {
      console.error("[notify] email", e instanceof Error ? e.message : e);
    }
  }
  return sent;
}
