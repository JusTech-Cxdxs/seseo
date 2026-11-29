import { and, asc, desc, eq, inArray } from "drizzle-orm";
import Link from "next/link";
import { db, schema } from "@/db";
import { ActionForm, Submit } from "@/components/forms";
import { Empty, PageHeader, Status } from "@/components/ui";
import { cancelFollowUp, planFollowUp, sendFollowUpNow } from "@/lib/actions/crm";
import { requireWorkspace } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { addDays, formatLocal, localDay } from "@/lib/time";

export const metadata = { title: "Follow-ups" };

const TABS = [
  { key: "pending", label: "Coming up", statuses: ["pending"] },
  { key: "sent", label: "Sent", statuses: ["sent"] },
  { key: "skipped", label: "Skipped or stopped", statuses: ["skipped", "cancelled", "failed"] },
] as const;

const KIND_LABEL: Record<string, string> = {
  nudge: "Nudge",
  booking_reminder: "Booking reminder",
  payment_reminder: "Payment reminder",
  after_sale: "After sale",
  birthday: "Birthday",
  reengage: "Win back",
  custom: "Custom",
};

export default async function FollowUpsPage({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  const ws = await requireWorkspace("customers.read");
  const sp = await searchParams;
  const tab = TABS.find((t) => t.key === sp.tab) ?? TABS[0];
  const tz = ws.business.timezone;
  const edit = can(ws.role, "customers.edit");
  const f = schema.followUps;
  const rows = await db
    .select({ f, name: schema.contacts.name, phone: schema.contacts.phone })
    .from(f)
    .innerJoin(schema.contacts, eq(schema.contacts.id, f.contactId))
    .where(and(eq(f.businessId, ws.business.id), inArray(f.status, [...tab.statuses])))
    .orderBy(tab.key === "pending" ? asc(f.dueAt) : desc(f.dueAt))
    .limit(200);
  const now = Date.now();

  return (
    <div className="mx-auto max-w-6xl">
      <PageHeader title="Follow-ups" subtitle="Messages the agent will send later: reminders, payment nudges, after-sale check-ins and birthdays." />

      <nav className="mb-4 flex flex-wrap gap-2" aria-label="Follow-up status">
        {TABS.map((t) => (
          <Link key={t.key} href={`/app/follow-ups?tab=${t.key}`} aria-current={tab.key === t.key ? "page" : undefined} className={tab.key === t.key ? "btn-primary" : "btn-ghost"}>
            {t.label}
          </Link>
        ))}
      </nav>

      <div className="grid gap-6 lg:grid-cols-[1fr_320px]">
        <section aria-label={tab.label}>
          {rows.length ? (
            <ul className="space-y-2" data-testid="follow-ups">
              {rows.map(({ f: x, name, phone }) => {
                const late = x.status === "pending" && x.dueAt.getTime() < now;
                return (
                  <li key={x.id} className="card p-4" data-testid="follow-up-row">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <p className="flex flex-wrap items-center gap-2 font-semibold">
                          <Link href={`/app/customers/${x.contactId}`} className="hover:text-brand">{name ?? phone ?? "Customer"}</Link>
                          <span className="chip bg-panel-2 text-ink-2">{KIND_LABEL[x.kind] ?? x.kind}</span>
                          <Status s={x.status} />
                        </p>
                        <p className={`text-xs ${late ? "text-warn" : "text-ink-3"}`}>
                          {x.status === "pending" ? (late ? "Going out now · was due " : "Due ") : ""}
                          {formatLocal(x.dueAt, tz)}
                          {x.createdBy === "human" ? " · planned by the team" : x.createdBy === "ai" ? " · planned by the agent" : ""}
                          {x.cancelOn.length ? ` · stops if they ${x.cancelOn.join(" or ")}` : ""}
                        </p>
                        <p className="mt-2 text-sm text-ink-2">{x.fixedText ?? x.brief}</p>
                        {x.result ? <p className="mt-1 text-xs text-ink-3">Result: {x.result}</p> : null}
                      </div>
                      {edit && x.status === "pending" ? (
                        <div className="flex flex-wrap gap-2">
                          {!late ? (
                            <form action={sendFollowUpNow}>
                              <input type="hidden" name="followUpId" value={x.id} />
                              <button className="btn-ghost px-3 py-1.5 text-xs" data-testid="send-now">Send now</button>
                            </form>
                          ) : null}
                          <form action={cancelFollowUp}>
                            <input type="hidden" name="followUpId" value={x.id} />
                            <button className="btn-ghost px-3 py-1.5 text-xs text-bad" data-testid="cancel-follow-up">Cancel</button>
                          </form>
                        </div>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            <Empty title={tab.key === "pending" ? "Nothing planned" : "Nothing here yet"}>
              {tab.key === "pending" ? "The agent plans follow-ups as it chats. You can plan one yourself too." : "Follow-ups move here once they go out or are stopped."}
            </Empty>
          )}
        </section>

        {edit ? (
          <aside className="card h-fit p-4" aria-labelledby="plan-h">
            <h2 id="plan-h" className="font-display text-lg font-bold">Plan a follow-up</h2>
            <ActionForm action={planFollowUp} className="mt-3 space-y-3" resetOnOk>
              <div>
                <label htmlFor="pf-phone" className="label">Customer’s phone</label>
                <input id="pf-phone" name="phone" className="input" inputMode="tel" required placeholder="0803 123 4567" />
              </div>
              <div>
                <label htmlFor="pf-kind" className="label">Kind</label>
                <select id="pf-kind" name="kind" className="input" defaultValue="custom">
                  <option value="custom">Custom</option>
                  <option value="nudge">Nudge</option>
                  <option value="payment_reminder">Payment reminder</option>
                  <option value="after_sale">After sale</option>
                  <option value="reengage">Win back (needs consent)</option>
                  <option value="birthday">Birthday (needs consent)</option>
                </select>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label htmlFor="pf-day" className="label">Day</label>
                  <input id="pf-day" name="day" type="date" min={localDay(new Date(), tz)} defaultValue={addDays(localDay(new Date(), tz), 1)} className="input" />
                </div>
                <div>
                  <label htmlFor="pf-time" className="label">Time</label>
                  <input id="pf-time" name="time" type="time" defaultValue="10:00" className="input" />
                </div>
              </div>
              <div>
                <label htmlFor="pf-brief" className="label">What to say</label>
                <textarea id="pf-brief" name="brief" rows={3} className="input" required placeholder="Check if they got their salary and are ready to pay the balance" />
              </div>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" name="fixed" /> Send these exact words (don’t let the agent rewrite)
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" name="cancelOnReply" defaultChecked /> Don’t send if they message first
              </label>
              <Submit className="btn-primary w-full">Plan it</Submit>
            </ActionForm>
          </aside>
        ) : null}
      </div>
    </div>
  );
}
