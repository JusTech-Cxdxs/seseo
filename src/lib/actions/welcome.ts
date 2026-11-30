"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { authorize } from "@/lib/auth";
import { dismissOnboarding, isStep, markStep } from "@/lib/welcome";

/** The guided setup: tick or untick a step by hand, close the guide, or bring it back. */
export async function toggleStep(form: FormData) {
  const ws = await authorize("agent.train");
  const key = String(form.get("step") ?? "");
  if (!isStep(key)) return;
  await markStep(ws.business.id, key, form.get("done") !== "0");
  revalidatePath("/app/welcome");
  revalidatePath("/app");
}

export async function closeGuide() {
  const ws = await authorize("agent.train");
  await dismissOnboarding(ws.business.id, true);
  revalidatePath("/app", "layout");
  redirect("/app");
}

export async function reopenGuide() {
  const ws = await authorize("agent.train");
  await dismissOnboarding(ws.business.id, false);
  revalidatePath("/app", "layout");
  redirect("/app/welcome");
}
