import type { MascotMood } from "@/components/mascot-svg";

/** What the dashboard does with each live event (kept apart from the React code so it is easy to test). */
export type LiveEvent = { type: string; c?: string; m?: string; [k: string]: unknown };
export type ToastSpec = { title: string; body?: string; href?: string; mood: MascotMood; tone: "info" | "warn" | "ok" };

/** Which pages show what an event changes (others just get the toast). */
export function refreshes(path: string, e: LiveEvent) {
  if (e.type === "typing" || e.type === "ready") return false;
  if (e.type === "resync") return true;
  const inbox = path === "/app" || path.startsWith("/app/c/");
  if (inbox) return !e.type.startsWith("payment.") || !!e.c;
  if (path.startsWith("/app/agent")) return e.type.startsWith("message.") || e.type.startsWith("conversation.") || e.type === "approval.waiting";
  if (path.startsWith("/app/sales")) return e.type.startsWith("payment.");
  if (path.startsWith("/app/welcome")) return e.type === "conversation.created";
  return false;
}

/** The toast for an event, if it deserves one. */
export function toastFor(e: LiveEvent, path: string): ToastSpec | null {
  // The person is testing in the playground: their own test chat should not pop up.
  if (e.pg || (path.startsWith("/app/agent") && e.type !== "payment.paid")) return null;
  const open = e.c ? `/app/c/${e.c}` : "/app";
  switch (e.type) {
    case "conversation.handoff":
      return { title: "A customer needs a person", body: typeof e.reason === "string" ? e.reason : undefined, href: open, mood: "alert", tone: "warn" };
    case "approval.waiting":
      return { title: "A reply is waiting for your approval", body: "The agent drafted a sale or booking.", href: open, mood: "thinking", tone: "info" };
    case "conversation.created":
      return path === `/app/c/${e.c}` ? null : { title: `New chat${typeof e.name === "string" ? ` from ${e.name}` : ""}`, body: typeof e.channel === "string" ? `on ${label(e.channel)}` : undefined, href: open, mood: "wave", tone: "info" };
    case "payment.paid":
      return { title: `Payment received${typeof e.amount === "string" ? `: ${e.amount}` : ""}`, body: typeof e.order === "string" ? `Order ${e.order}` : undefined, href: e.c ? open : "/app/sales", mood: "celebrate", tone: "ok" };
    case "payment.review":
      return { title: "Transfer to confirm", body: typeof e.order === "string" ? `Receipt for order ${e.order}` : undefined, href: "/app/sales?tab=transfers", mood: "alert", tone: "warn" };
    default:
      return null;
  }
}

export const label = (k: string) => ({ whatsapp: "WhatsApp", instagram: "Instagram", messenger: "Messenger", webchat: "your website", tiktok: "TikTok", email: "email", telegram: "Telegram" })[k] ?? k;

