"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { db, schema } from "@/db";
import { audit } from "@/lib/audit";
import { authorize } from "@/lib/auth";
import { connectPendingLinkedIn } from "@/lib/channels/linkedin-connect";

/** The owner ticked which of their LinkedIn Pages to connect after "Continue with LinkedIn". */
export async function connectLinkedInPages(form: FormData) {
  const ws = await authorize("channels.manage");
  const pending = String(form.get("pending") ?? "").slice(0, 60);
  const orgIds = form.getAll("org").map(String).filter((x) => /^\d{1,20}$/.test(x));
  let q: URLSearchParams;
  try {
    const r = await connectPendingLinkedIn(pending, ws.business.id, ws.user.id, orgIds);
    await audit({ businessId: ws.business.id, actor: ws.user.id, action: "channel.connect", detail: { kind: "linkedin", connected: r.done, problems: r.problems } });
    q = new URLSearchParams({ connected: r.done.join(", ") || "nothing" });
    if (r.problems.length) q.set("error", r.problems.join("; ").slice(0, 300));
  } catch (e) {
    q = new URLSearchParams({ error: e instanceof Error ? e.message : "Could not connect the Pages." });
  }
  revalidatePath("/app/channels");
  redirect(`/app/channels?${q}`);
}

/** Ad accounts whose Lead Gen Forms should also come in (sponsored lead forms). */
export async function saveLinkedInLeadAccounts(form: FormData) {
  const ws = await authorize("channels.manage");
  const id = String(form.get("id") ?? "").slice(0, 60);
  const ids = [...new Set(String(form.get("sponsoredAccountIds") ?? "").split(/[\s,]+/).map((x) => x.replace(/^urn:li:sponsoredAccount:/, "")).filter((x) => /^\d{1,20}$/.test(x)))].slice(0, 10);
  const [ch] = await db.select().from(schema.channels).where(and(eq(schema.channels.id, id), eq(schema.channels.businessId, ws.business.id), eq(schema.channels.kind, "linkedin")));
  if (!ch) throw new Error("Channel not found");
  await db.update(schema.channels).set({ config: { ...(ch.config as object), sponsoredAccountIds: ids, leadsBlocked: null } }).where(eq(schema.channels.id, ch.id));
  await audit({ businessId: ws.business.id, actor: ws.user.id, action: "channel.update", target: ch.id, detail: { sponsoredAccountIds: ids } });
  revalidatePath("/app/channels");
}
