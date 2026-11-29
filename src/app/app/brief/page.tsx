import { desc, eq } from "drizzle-orm";
import Link from "next/link";
import { db, schema } from "@/db";
import { ActionForm, Submit } from "@/components/forms";
import { CHANNEL_META, Empty, Money, PageHeader, Stat } from "@/components/ui";
import { buildBriefNow } from "@/lib/actions/crm";
import { requireWorkspace } from "@/lib/auth";
import type { BriefFigures } from "@/lib/brief";
import { formatLocal, localDay } from "@/lib/time";

export const metadata = { title: "Money brief" };

export default async function BriefPage({ searchParams }: { searchParams: Promise<{ day?: string }> }) {
  const ws = await requireWorkspace("brief.read");
  const sp = await searchParams;
  const tz = ws.business.timezone;
  const briefs = await db
    .select()
    .from(schema.briefs)
    .where(eq(schema.briefs.businessId, ws.business.id))
    .orderBy(desc(schema.briefs.day))
    .limit(14);
  const brief = (sp.day && briefs.find((b) => b.day === sp.day)) || briefs[0];
  const f = brief ? (brief.figures as BriefFigures) : null;
  const cur = f?.currency ?? ws.business.currency;
  const change = f && f.collectedPrev ? Math.round(((f.collected - f.collectedPrev) / f.collectedPrev) * 100) : null;
  const isToday = brief && brief.createdAt && localDay(brief.createdAt, tz) === localDay(new Date(), tz);

  return (
    <div className="mx-auto max-w-6xl">
      <PageHeader
        title="Money brief"
        subtitle={brief ? `What happened on ${brief.day}${isToday ? "" : " (not built today yet)"} and what needs you now.` : "Your daily summary of money in, money owed and chats that need you."}
        actions={
          <ActionForm action={buildBriefNow} className="flex flex-col items-end gap-2">
            <Submit pending="Building…">☀️ Build now</Submit>
          </ActionForm>
        }
      />

      {!brief || !f ? (
        <Empty title="No brief yet">Press “Build now” to see yesterday’s money, or wait for tomorrow morning at {ws.business.briefHour}:00.</Empty>
      ) : (
        <div className="grid gap-6 lg:grid-cols-[1fr_280px]">
          <div className="space-y-6">
            <section className="card p-5" aria-labelledby="narrative-h">
              <h2 id="narrative-h" className="text-xs font-semibold tracking-wide text-ink-3 uppercase">The brief for {brief.day}</h2>
              <p className="mt-3 whitespace-pre-wrap text-[15px] leading-relaxed" data-testid="brief-narrative">{brief.narrative}</p>
              <p className="mt-3 text-xs text-ink-3">
                Built {formatLocal(brief.createdAt, tz)}
                {brief.deliveredTo.length ? ` · sent to ${brief.deliveredTo.join(", ")}` : ""}
              </p>
            </section>

            <section aria-labelledby="money-h">
              <h2 id="money-h" className="mb-3 font-display text-lg font-bold">Money</h2>
              <div className="grid grid-cols-2 gap-3 md:grid-cols-3" data-testid="brief-figures">
                <Stat
                  label="Collected"
                  value={<Money v={f.collected} currency={cur} compact />}
                  tone="ok"
                  hint={
                    <>
                      Same day last week: <Money v={f.collectedPrev} currency={cur} compact />
                      {change !== null ? ` (${change >= 0 ? "+" : ""}${change}%)` : ""}
                    </>
                  }
                  href="/app/sales?tab=payments"
                />
                <Stat label="Still to collect" value={<Money v={f.pipeline} currency={cur} compact />} tone="brand" hint={`${f.newOrders} new order${f.newOrders === 1 ? "" : "s"}`} href="/app/sales" />
                <Stat
                  label="Overdue instalments"
                  value={f.overdueInstalments.count}
                  tone={f.overdueInstalments.count ? "bad" : "default"}
                  hint={<Money v={f.overdueInstalments.amount} currency={cur} />}
                  href="/app/sales"
                />
                <Stat
                  label="Transfers waiting"
                  value={f.pendingTransfers}
                  tone={f.pendingTransfers ? "warn" : "default"}
                  hint="Check your bank, then confirm"
                  href="/app/sales?tab=transfers"
                />
                <Stat
                  label="Best seller"
                  value={f.topProducts[0]?.name ?? "—"}
                  hint={f.topProducts[0] ? <>{f.topProducts[0].qty} sold · <Money v={f.topProducts[0].revenue} currency={cur} compact /></> : "No sales yesterday"}
                />
                <Stat
                  label="Top source"
                  value={f.topSource?.label ?? "—"}
                  hint={f.topSource ? <Money v={f.topSource.revenue} currency={cur} compact /> : "Where most money came from"}
                />
              </div>
            </section>

            <section aria-labelledby="chats-h">
              <h2 id="chats-h" className="mb-3 font-display text-lg font-bold">Customers and chats</h2>
              <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
                <Stat
                  label="Conversations"
                  value={f.conversations}
                  hint={
                    Object.keys(f.byChannel).length
                      ? Object.entries(f.byChannel).map(([k, v]) => `${CHANNEL_META[k]?.label ?? k} ${v}`).join(" · ")
                      : `${f.newCustomers} new customer${f.newCustomers === 1 ? "" : "s"}`
                  }
                />
                <Stat label="Handled by the agent" value={`${f.aiHandledPercent}%`} tone="brand" hint="Of replies sent" />
                <Stat label="Need a person" value={f.needsHuman} tone={f.needsHuman ? "warn" : "ok"} hint="Open them in the inbox" href="/app" />
                <Stat label="Bookings today" value={f.bookingsToday} hint={f.noShows ? `${f.noShows} no-show yesterday` : `${f.bookingsYesterday} booked yesterday`} href="/app/bookings" />
                <Stat
                  label="Birthdays today"
                  value={f.birthdaysToday.length}
                  hint={f.birthdaysToday.length ? f.birthdaysToday.slice(0, 3).join(", ") + (f.birthdaysToday.length > 3 ? "…" : "") : "None today"}
                />
                <Stat label="Follow-ups due" value={f.followUpsDue} hint="Today" href="/app/follow-ups" />
              </div>
            </section>
          </div>

          <aside className="card h-fit p-4" aria-labelledby="past-h">
            <h2 id="past-h" className="text-xs font-semibold tracking-wide text-ink-3 uppercase">Last 14 briefs</h2>
            <ul className="mt-2 divide-y divide-line text-sm" data-testid="brief-history">
              {briefs.map((b) => {
                const bf = b.figures as BriefFigures;
                const active = b.id === brief.id;
                return (
                  <li key={b.id}>
                    <Link
                      href={`/app/brief?day=${b.day}`}
                      aria-current={active ? "page" : undefined}
                      className={`flex items-center justify-between gap-2 rounded-lg px-2 py-2 ${active ? "bg-brand-soft text-brand" : "hover:bg-panel-2"}`}
                    >
                      <span>{b.day}</span>
                      <span className="font-semibold"><Money v={bf.collected ?? 0} currency={bf.currency ?? cur} compact /></span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </aside>
        </div>
      )}
    </div>
  );
}
