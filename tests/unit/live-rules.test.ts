import { describe, expect, it } from "vitest";
import { refreshes, toastFor } from "@/components/realtime/live-rules";

describe("what the dashboard does with live events", () => {
  it("re-reads the inbox and threads for chat events, other pages only for their own kind", () => {
    expect(refreshes("/app", { type: "message.created", c: "1" })).toBe(true);
    expect(refreshes("/app/c/1", { type: "message.updated", c: "1" })).toBe(true);
    expect(refreshes("/app", { type: "typing", c: "1", on: true })).toBe(false);
    expect(refreshes("/app/sales", { type: "payment.review" })).toBe(true);
    expect(refreshes("/app/sales", { type: "message.created" })).toBe(false);
    expect(refreshes("/app/settings", { type: "message.created" })).toBe(false);
    expect(refreshes("/app/settings", { type: "resync" })).toBe(true);
  });

  it("toasts hand-overs, approvals, new chats and money, but not the playground or the open chat", () => {
    expect(toastFor({ type: "conversation.handoff", c: "9", reason: "Refund" }, "/app")).toMatchObject({ title: "A customer needs a person", href: "/app/c/9", mood: "alert" });
    expect(toastFor({ type: "approval.waiting", c: "9" }, "/app/brief")?.mood).toBe("thinking");
    expect(toastFor({ type: "conversation.created", c: "9", name: "Ada", channel: "whatsapp" }, "/app")).toMatchObject({ title: "New chat from Ada", body: "on WhatsApp" });
    expect(toastFor({ type: "conversation.created", c: "9" }, "/app/c/9")).toBeNull();
    expect(toastFor({ type: "payment.paid", amount: "₦5,000", order: "SO-1" }, "/app")).toMatchObject({ mood: "celebrate", title: "Payment received: ₦5,000" });
    expect(toastFor({ type: "payment.review", order: "SO-1" }, "/app")?.href).toBe("/app/sales?tab=transfers");
    expect(toastFor({ type: "conversation.handoff", c: "9", pg: true }, "/app")).toBeNull();
    expect(toastFor({ type: "approval.waiting", c: "9" }, "/app/agent")).toBeNull();
    expect(toastFor({ type: "message.created", c: "9" }, "/app")).toBeNull();
  });
});
