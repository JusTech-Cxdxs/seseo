import { and, eq } from "drizzle-orm";
import { notFound, redirect } from "next/navigation";
import { db, schema } from "@/db";
import { Mascot } from "@/components/Mascot";
import { payPlatformTest } from "@/lib/actions/billing";
import { requireWorkspace } from "@/lib/auth";
import { env } from "@/lib/env";
import { formatMoney } from "@/lib/money";

export const dynamic = "force-dynamic";
export const metadata = { title: "Pay Seseo", robots: { index: false } };

/** The test checkout for Seseo's own invoices (dry-run only), like /pay/<ref> for businesses' customers. */
export default async function PlatformTestCheckout({ params }: { params: Promise<{ ref: string }> }) {
  const ws = await requireWorkspace("billing.manage");
  const ref = decodeURIComponent((await params).ref);
  const [inv] = await db.select().from(schema.platformInvoices).where(and(eq(schema.platformInvoices.reference, ref), eq(schema.platformInvoices.accountId, ws.account.id)));
  if (!inv) notFound();
  if (inv.status === "paid") redirect("/app/billing?paid=1");
  const test = env.deliveryMode === "dry-run";
  return (
    <div className="grid place-items-center py-10">
      <div className="card w-full max-w-md p-6 text-center">
        <Mascot size={72} className="mx-auto" />
        <p className="mt-4 text-sm text-ink-3">Pay Seseo · invoice {inv.number}</p>
        <p className="mt-1 font-display text-4xl font-extrabold" data-testid="pay-amount">{formatMoney(inv.total)}</p>
        <p className="mt-2 text-sm text-ink-2">{inv.description}</p>
        {test ? (
          <form action={payPlatformTest} className="mt-6">
            <input type="hidden" name="reference" value={inv.reference} />
            <button className="btn-primary w-full" data-testid="pay-test">Pay now (test mode)</button>
            <p className="mt-2 text-xs text-ink-3">Test mode: no money moves, and a test card is saved. Live payments open Paystack.</p>
          </form>
        ) : (
          <p className="mt-6 text-sm text-ink-2">This test page is switched off. Pay from Billing.</p>
        )}
      </div>
    </div>
  );
}
