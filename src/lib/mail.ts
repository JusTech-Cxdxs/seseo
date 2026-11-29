import nodemailer from "nodemailer";
import { platformFetch } from "@/lib/channels/http";
import { env } from "@/lib/env";

/** Email from Seseo itself (briefs, booking hand-offs). In dry-run, or without SMTP, the mail is recorded instead. */
export async function sendMail(m: { to: string; subject: string; text: string; icalEvent?: { method: string; content: string } }) {
  if (env.deliveryMode === "dry-run" || !process.env.SMTP_HOST) {
    await platformFetch("smtp://dry-run", { body: m });
    return;
  }
  const port = Number(process.env.SMTP_PORT ?? 587);
  const t = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure: port === 465,
    auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD ?? "" } : undefined,
  });
  await t.sendMail({ from: process.env.MAIL_FROM ?? "Seseo <bookings@seseo.app>", to: m.to, subject: m.subject, text: m.text, ...(m.icalEvent ? { icalEvent: { method: m.icalEvent.method, content: m.icalEvent.content, filename: "booking.ics" } } : {}) });
}
