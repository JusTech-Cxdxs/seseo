import { and, desc, eq } from "drizzle-orm";
import { db, schema } from "@/db";
import { api, apiAuth } from "@/lib/api-auth";

export const dynamic = "force-dynamic";

/** Orders the agent or the team made, for the business's accounting or ERP (EJO, SAP, QuickBooks). */
export const GET = api(async (req: Request) => {
  const { businessId } = await apiAuth(req, "orders:read");
  const q = new URL(req.url).searchParams;
  const status = q.get("status");
  const rows = await db
    .select()
    .from(schema.orders)
    .where(and(eq(schema.orders.businessId, businessId), status ? eq(schema.orders.status, status) : undefined))
    .orderBy(desc(schema.orders.createdAt))
    .limit(Math.min(200, Number(q.get("limit") ?? 50)));
  return Response.json({
    data: rows.map((o) => ({ id: o.id, reference: o.reference, status: o.status, currency: o.currency, total: o.total, paid: o.paid, items: o.items, contact_id: o.contactId, created_at: o.createdAt, schedule: o.schedule, attribution: o.attribution })),
  });
});
