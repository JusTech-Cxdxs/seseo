import { db, schema } from "@/db";

export async function audit(entry: {
  accountId?: string | null;
  businessId?: string | null;
  actor: string;
  action: string;
  target?: string | null;
  detail?: Record<string, unknown>;
}) {
  await db
    .insert(schema.auditLogs)
    .values({ ...entry, detail: entry.detail ?? {} })
    .catch((e) => console.error("[audit]", e));
}
