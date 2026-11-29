"use server";

import { redirect } from "next/navigation";
import { env } from "@/lib/env";
import { markPaid } from "@/lib/sales";

/** Test checkout only: available while delivery is in dry-run mode (demos, staging, tests). */
export async function payTest(form: FormData) {
  if (env.deliveryMode !== "dry-run") throw new Error("Test payments are switched off.");
  const ref = String(form.get("reference") ?? "");
  await markPaid(ref, { confirmedBy: "test-checkout", providerData: { test: true } });
  redirect(`/pay/${encodeURIComponent(ref)}/done`);
}
