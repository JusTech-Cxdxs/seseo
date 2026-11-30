import { and, eq, gt, lt } from "drizzle-orm";
import { db, schema } from "@/db";
import { open, seal } from "@/lib/secret-box";
import { exchangeLinkedInCode, listAdminOrgs, saveLinkedInChannels, type LinkedInTokens } from "./linkedin";
import { ChannelError } from "./types";

const PICK_MINUTES = 15;

/**
 * After LinkedIn's sign-in: one Page is connected at once; several wait (tokens sealed) for the owner to
 * tick which ones to connect. Returns the pending id in that case.
 */
export async function finishLinkedInSignIn(businessId: string, userId: string, code: string) {
  const t = await exchangeLinkedInCode(code);
  const orgs = await listAdminOrgs(t.accessToken);
  if (!orgs.length) throw new ChannelError("Your LinkedIn account is not an administrator of any company Page. Ask a Page admin to add you, then try again.", false, "no_pages");
  if (orgs.length === 1) return { ...(await saveLinkedInChannels(businessId, t, orgs)), pick: null };
  await db.delete(schema.linkedinPending).where(lt(schema.linkedinPending.expiresAt, new Date()));
  const [p] = await db
    .insert(schema.linkedinPending)
    .values({ businessId, userId, secrets: seal(JSON.stringify(t)), orgs, expiresAt: new Date(Date.now() + PICK_MINUTES * 60_000) })
    .returning({ id: schema.linkedinPending.id });
  return { done: [], problems: [], pick: p.id };
}

/** The waiting Page list, only for the business and person who signed in. */
export async function pendingLinkedIn(id: string, businessId: string, userId: string) {
  const [p] = await db
    .select()
    .from(schema.linkedinPending)
    .where(and(eq(schema.linkedinPending.id, id), eq(schema.linkedinPending.businessId, businessId), eq(schema.linkedinPending.userId, userId), gt(schema.linkedinPending.expiresAt, new Date())));
  return p ?? null;
}

export async function connectPendingLinkedIn(id: string, businessId: string, userId: string, orgIds: string[]) {
  const p = await pendingLinkedIn(id, businessId, userId);
  if (!p) throw new Error("That LinkedIn sign-in has expired. Press Continue with LinkedIn again.");
  const chosen = p.orgs.filter((o) => orgIds.includes(o.id));
  if (!chosen.length) throw new Error("Tick at least one Page.");
  const t = JSON.parse(open(p.secrets) || "{}") as LinkedInTokens;
  const r = await saveLinkedInChannels(businessId, t, chosen);
  await db.delete(schema.linkedinPending).where(eq(schema.linkedinPending.id, p.id));
  return r;
}
