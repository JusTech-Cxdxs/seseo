import { eq } from "drizzle-orm";
import { db, schema } from "@/db";
import { env } from "@/lib/env";
import { normalizePhone } from "@/lib/phone";
import { businessKeys } from "@/lib/sales";
import { AdsError } from "./graph";

export type Business = typeof schema.businesses.$inferSelect;

/**
 * Everything needed to run ads on the business's own Meta ad account. Keys typed in Settings win; the Page
 * and WhatsApp number fall back to the channels the business already connected.
 */
export async function adsAccount(biz: Business) {
  const keys = businessKeys(biz);
  const chans = await db.select().from(schema.channels).where(eq(schema.channels.businessId, biz.id));
  const wa = chans.find((c) => c.kind === "whatsapp");
  const page = chans.find((c) => c.kind === "messenger");
  const ig = chans.find((c) => c.kind === "instagram");
  const waCfg = (wa?.config ?? {}) as { displayNumber?: string; display?: string; wabaId?: string };
  return {
    token: keys.metaAdsToken ?? "",
    accountId: (keys.metaAdAccountId ?? "").replace(/^act_/, ""),
    datasetId: keys.metaDatasetId ?? "",
    pageId: keys.metaPageId || page?.externalId || "",
    whatsappNumber: normalizePhone(keys.whatsappNumber || waCfg.displayNumber || waCfg.display || "") ?? "",
    instagramId: ig?.externalId ?? "",
    wabaId: waCfg.wabaId ?? "",
  };
}
export type AdsAccount = Awaited<ReturnType<typeof adsAccount>>;

/** In live mode the token and ad account are required; dry-run records calls without them. */
export function needAccount(a: AdsAccount) {
  if (env.deliveryMode === "dry-run") return { ...a, accountId: a.accountId || "dry" };
  if (!a.token) throw new AdsError("Add the Meta ads access token under Settings → Payment and ads keys first.");
  if (!a.accountId) throw new AdsError("Add the Meta ad account ID under Settings → Payment and ads keys first.");
  return a;
}
