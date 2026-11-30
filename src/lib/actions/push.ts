"use server";

import { revalidatePath } from "next/cache";
import { authorize, currentUser } from "@/lib/auth";
import { deliverToUser, isPushType, removeSubscription, saveSubscription, setPrefs, validSubscription, vapidConfig, type BrowserSubscription } from "@/lib/push";
import type { FormState } from "./auth";

/**
 * Phone alerts: this device's subscription and the person's choices. A person's own settings only, so
 * any signed-in team member may use these.
 */
export async function savePushSubscription(sub: BrowserSubscription, label?: string): Promise<{ ok: boolean; error?: string }> {
  const user = await currentUser();
  if (!user) return { ok: false, error: "Please sign in again." };
  if (!vapidConfig()) return { ok: false, error: "Phone alerts are not set up on this server yet." };
  if (!validSubscription(sub)) return { ok: false, error: "Your browser gave an unexpected subscription." };
  await saveSubscription(user.id, sub, typeof label === "string" ? label : null);
  revalidatePath("/app/notifications");
  return { ok: true };
}

export async function removePushSubscription(endpointOrId: string): Promise<{ ok: boolean }> {
  const user = await currentUser();
  if (!user || typeof endpointOrId !== "string" || endpointOrId.length > 1000) return { ok: false };
  await removeSubscription(user.id, endpointOrId);
  revalidatePath("/app/notifications");
  return { ok: true };
}

export async function removeDevice(form: FormData) {
  await removePushSubscription(String(form.get("id") ?? ""));
}

export async function saveNotificationPrefs(_: FormState, form: FormData): Promise<FormState> {
  const ws = await authorize("inbox.read");
  const prefs: Record<string, boolean> = {};
  for (const k of form.getAll("types")) if (isPushType(String(k))) prefs[String(k)] = true;
  for (const k of form.getAll("known")) if (isPushType(String(k)) && !prefs[String(k)]) prefs[String(k)] = false;
  await setPrefs(ws.user.id, prefs);
  revalidatePath("/app/notifications");
  return { ok: "Saved. You'll get the alerts you ticked." };
}

export async function sendTestPush(): Promise<{ ok: boolean; message: string }> {
  const ws = await authorize("inbox.read");
  const r = await deliverToUser(ws.user.id, { title: "Seso says hello 👋", body: `Alerts from ${ws.business.name} will look like this.`, url: "/app/notifications", tag: "test", type: "test" });
  if ("skipped" in r) return { ok: false, message: r.skipped ?? "Not sent." };
  return r.sent ? { ok: true, message: `Sent to ${r.sent} device${r.sent === 1 ? "" : "s"}.` } : { ok: false, message: "No device of yours accepted it. Turn alerts on again on this device." };
}
