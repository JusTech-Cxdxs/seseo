import { and, eq } from "drizzle-orm";
import { db, schema } from "@/db";
import { currentWorkspace } from "@/lib/auth";
import { invoiceDoc, invoiceHtml } from "@/lib/billing/invoice";
import { can } from "@/lib/permissions";

export const dynamic = "force-dynamic";

/** The invoice as a standalone HTML file to keep or print. Owner of the account only. */
export async function GET(_: Request, { params }: { params: Promise<{ id: string }> }) {
  const ws = await currentWorkspace();
  if (!ws?.account || !can(ws.role, "billing.manage")) return new Response("Not found", { status: 404 });
  const { id } = await params;
  const [inv] = await db.select().from(schema.platformInvoices).where(and(eq(schema.platformInvoices.id, id), eq(schema.platformInvoices.accountId, ws.account.id)));
  if (!inv) return new Response("Not found", { status: 404 });
  return new Response(invoiceHtml(invoiceDoc(inv)), {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-disposition": `attachment; filename="seseo-invoice-${inv.number}.html"`,
      "cache-control": "private, no-store",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
    },
  });
}
