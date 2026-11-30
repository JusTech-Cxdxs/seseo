import { and, desc, eq } from "drizzle-orm";
import Link from "next/link";
import { notFound } from "next/navigation";
import { db, schema } from "@/db";
import type { BroadcastOptions } from "@/db/schema";
import { AutoRefresh } from "@/components/AutoRefresh";
import { ActionForm, Submit } from "@/components/forms";
import { ChannelBadge, Money, PageHeader, Stat, Status, timeAgo } from "@/components/ui";
import { cancelBroadcastAction, deleteBroadcast, refreshBroadcast, sendBroadcast } from "@/lib/actions/distribution";
import { requireWorkspace } from "@/lib/auth";
import { broadcastResults, EXCLUSION_LABELS, previewBroadcast, sampleMessages, validate } from "@/lib/broadcasts";
import { formatLocal, localDay } from "@/lib/time";
import { usd } from "@/lib/whatsapp-costs";

export const metadata = { title: "Broadcast" };
export const dynamic = "force-dynamic";

const COUNTRY: Record<string, string> = { NG: "Nigeria", GH: "Ghana", KE: "Kenya", ZA: "South Africa", GB: "United Kingdom", US: "United States", DEFAULT: "Other countries", EMAIL: "Email" };

export default async function BroadcastPage({ params }: { params: Promise<{ id: string }> }) {
  const ws = await requireWorkspace("ads.edit");
  const { id } = await params;
  const biz = ws.business;
  const [b] = await db.select().from(schema.broadcasts).where(and(eq(schema.broadcasts.id, id), eq(schema.broadcasts.businessId, biz.id)));
  if (!b) notFound();
  const opts = (b.options ?? {}) as BroadcastOptions;
  const editable = b.status === "draft" || b.status === "scheduled";
  const preview = editable ? await previewBroadcast(b) : null;
  const problem = preview ? validate(b, preview) : null;
  const samples = preview ? await sampleMessages(b, preview.included.slice(0, 3).map((i) => i.contact), biz.name) : [];
  const results = editable ? null : await broadcastResults(biz.id, b.id);
  const [channel] = b.channelId ? await db.select().from(schema.channels).where(eq(schema.channels.id, b.channelId)) : [];
  const recipients = editable
    ? []
    : await db
        .select({ r: schema.broadcastRecipients, name: schema.contacts.name, phone: schema.contacts.phone, email: schema.contacts.email })
        .from(schema.broadcastRecipients)
        .innerJoin(schema.contacts, eq(schema.contacts.id, schema.broadcastRecipients.contactId))
        .where(eq(schema.broadcastRecipients.broadcastId, b.id))
        .orderBy(desc(schema.broadcastRecipients.sentAt))
        .limit(200);
  const today = localDay(new Date(), biz.timezone);
  const stats = (b.stats ?? {}) as { excluded?: Record<string, number>; error?: string };

  return (
    <div className="mx-auto max-w-6xl">
      {b.status === "sending" ? <AutoRefresh ms={5000} /> : null}
      <Link href="/app/broadcasts" className="text-sm text-brand">← All broadcasts</Link>
      <PageHeader
        title={b.name}
        subtitle={`${channel ? `${channel.name} · ` : ""}${b.templateName ? `template ${b.templateName} (${opts.templateLanguage ?? "en"}) · ` : ""}at most ${opts.frequencyCap ?? 2} marketing messages per customer per week · ${opts.ratePerSecond ?? 20} per second`}
        actions={
          <span className="flex items-center gap-2">
            {channel ? <ChannelBadge kind={channel.kind} withLabel /> : null}
            <Status s={b.status} />
          </span>
        }
      />
      {stats.error ? <p role="alert" className="mb-4 rounded-xl bg-bad-soft px-3 py-2 text-sm text-bad">{stats.error}</p> : null}

      {preview ? (
        <div className="grid gap-6 lg:grid-cols-[1fr_380px]">
          <section className="min-w-0 space-y-4" aria-labelledby="aud-h">
            <h2 id="aud-h" className="font-bold">Who gets it</h2>
            <div className="grid gap-3 sm:grid-cols-3">
              <Stat label="Will receive it" value={<span data-testid="included-count">{Math.min(preview.included.length, preview.budget.affordable)}</span>} tone="ok" hint={`of ${preview.total} customers in the group`} />
              <Stat label="Left out" value={<span data-testid="excluded-count">{preview.total - preview.included.length}</span>} hint="see why below" />
              <Stat
                label="Estimated cost"
                value={<span data-testid="cost-usd">{usd(preview.cost.micros)}</span>}
                hint={<><Money v={preview.cost.ngnKobo} /> at today&apos;s rate{preview.kind === "whatsapp" ? `, as ${preview.category}` : ""}</>}
              />
            </div>
            <div className="card p-4">
              <h3 className="text-sm font-bold">Left out, and why</h3>
              {Object.keys(preview.excluded).length ? (
                <ul className="mt-2 space-y-1 text-sm" data-testid="exclusions">
                  {Object.entries(preview.excluded).map(([k, n]) => (
                    <li key={k} className="flex justify-between gap-2"><span>{EXCLUSION_LABELS[k] ?? k}</span><strong>{n}</strong></li>
                  ))}
                </ul>
              ) : (
                <p className="mt-2 text-sm text-ink-2">Nobody: everyone in the group agreed to marketing and can be reached.</p>
              )}
              <p className="mt-2 text-xs text-ink-3">Under the NDPA only customers who said yes to marketing get broadcasts. Customers who reply STOP are taken off at once.</p>
            </div>
            {Object.keys(preview.cost.byCountry).length ? (
              <div className="card p-4">
                <h3 className="text-sm font-bold">Cost by country</h3>
                <ul className="mt-2 space-y-1 text-sm">
                  {Object.entries(preview.cost.byCountry).map(([cc, v]) => (
                    <li key={cc} className="flex justify-between gap-2"><span>{COUNTRY[cc] ?? cc} · {v.n}</span><span>{usd(v.micros)}</span></li>
                  ))}
                </ul>
                <p className="mt-2 text-xs text-ink-3">From the WhatsApp rate card per delivered message; Meta bills what is actually delivered.</p>
              </div>
            ) : null}
            {preview.kind === "whatsapp" ? (
              <div className={`card p-4 ${preview.budget.ok ? "" : "ring-2 ring-warn"}`} data-testid="budget">
                <h3 className="text-sm font-bold">WhatsApp budget this month</h3>
                {preview.budget.limit === null ? (
                  <p className="mt-1 text-sm text-ink-2">No budget set ({usd(preview.budget.spent)} spent so far). Set one in Settings → WhatsApp charges.</p>
                ) : (
                  <p className="mt-1 text-sm">
                    {usd(preview.budget.spent)} of {usd(preview.budget.limit)} used; {usd(preview.budget.remaining ?? 0)} left.{" "}
                    {preview.budget.ok ? "This broadcast fits." : `It covers ${preview.budget.affordable} of ${preview.included.length} customers.`}
                  </p>
                )}
              </div>
            ) : null}
            {samples.length ? (
              <div className="card p-4">
                <h3 className="text-sm font-bold">How it reads</h3>
                <ul className="mt-2 space-y-3 text-sm">
                  {samples.map((s) => (
                    <li key={s.contact.id} className="rounded-xl bg-panel-2 p-3" data-testid="sample">
                      <p className="text-xs font-semibold text-ink-3">{s.contact.name ?? s.contact.phone ?? s.contact.email}</p>
                      {s.subject ? <p className="font-semibold">{s.subject}</p> : null}
                      {s.params.length ? <p className="font-mono text-xs">{s.params.map((p, i) => `{{${i + 1}}} = ${p}`).join(" · ")}</p> : null}
                      {s.body ? <p className="whitespace-pre-wrap">{s.body}</p> : null}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </section>
          <aside>
            <section className="card space-y-4 p-5">
              <h2 className="text-lg font-bold">{b.status === "scheduled" ? `Scheduled for ${formatLocal(b.scheduledAt!, biz.timezone)}` : "Send it"}</h2>
              {problem ? <p role="alert" className="rounded-xl bg-warn-soft px-3 py-2 text-sm text-warn" data-testid="problem">{problem}</p> : null}
              <ActionForm action={sendBroadcast} className="space-y-3">
                <input type="hidden" name="id" value={b.id} />
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="label" htmlFor="s-day">Date (empty = now)</label>
                    <input id="s-day" name="day" type="date" min={today} className="input" />
                  </div>
                  <div>
                    <label className="label" htmlFor="s-time">Time</label>
                    <input id="s-time" name="time" type="time" defaultValue="10:00" className="input" />
                  </div>
                </div>
                <Submit pending="Starting…">{problem ? "Try anyway" : "Send or schedule"}</Submit>
              </ActionForm>
              <div className="flex flex-wrap gap-2">
                {b.status === "scheduled" ? (
                  <form action={cancelBroadcastAction}>
                    <input type="hidden" name="id" value={b.id} />
                    <button className="btn-ghost px-3 py-1 text-xs">Cancel</button>
                  </form>
                ) : (
                  <form action={deleteBroadcast}>
                    <input type="hidden" name="id" value={b.id} />
                    <button className="btn-ghost px-3 py-1 text-xs text-bad">Delete draft</button>
                  </form>
                )}
              </div>
            </section>
          </aside>
        </div>
      ) : results ? (
        <div className="space-y-6">
          <section aria-labelledby="res-h">
            <h2 id="res-h" className="mb-2 font-bold">Results</h2>
            <div className="grid gap-3 sm:grid-cols-3 lg:grid-cols-6" data-testid="results">
              <Stat label="Sent" value={results.attempted} hint={results.counts.queued ? `${results.counts.queued} still going` : `${results.counts.skipped} left out`} />
              <Stat label="Delivered" value={`${results.rates.delivered}%`} tone="ok" />
              <Stat label="Read" value={`${results.rates.read}%`} />
              <Stat label="Replied" value={`${results.rates.replied}%`} tone="brand" />
              <Stat label={`Orders in ${results.attribution.days} days`} value={results.attribution.orders} hint={`${results.attribution.buyers} customers`} />
              <Stat label="Money in" value={<Money v={results.attribution.revenue} currency={biz.currency} compact />} tone="ok" hint={`cost ${usd(results.costMicros)}`} />
            </div>
            <p className="mt-2 text-xs text-ink-3">Orders and money count when a customer who received this broadcast ordered within {results.attribution.days} days of it.</p>
            <div className="mt-2 flex gap-2">
              <form action={refreshBroadcast}>
                <input type="hidden" name="id" value={b.id} />
                <button className="btn-ghost px-3 py-1 text-xs">Refresh figures</button>
              </form>
              {b.status === "sending" ? (
                <form action={cancelBroadcastAction}>
                  <input type="hidden" name="id" value={b.id} />
                  <button className="btn-ghost px-3 py-1 text-xs text-bad">Stop sending</button>
                </form>
              ) : null}
            </div>
          </section>
          {stats.excluded && Object.keys(stats.excluded).length ? (
            <section className="card p-4">
              <h3 className="text-sm font-bold">Left out, and why</h3>
              <ul className="mt-2 grid gap-1 text-sm sm:grid-cols-2">
                {Object.entries(stats.excluded).map(([k, n]) => (
                  <li key={k} className="flex justify-between gap-2"><span>{EXCLUSION_LABELS[k] ?? k}</span><strong>{n}</strong></li>
                ))}
              </ul>
            </section>
          ) : null}
          <section className="card overflow-x-auto p-0">
            <table className="w-full text-sm" data-testid="recipients">
              <thead className="text-left text-xs text-ink-3">
                <tr><th className="p-3">Customer</th><th className="p-3">Status</th><th className="p-3">Sent</th><th className="p-3">Chat</th></tr>
              </thead>
              <tbody>
                {recipients.map(({ r, name, phone, email }) => (
                  <tr key={r.id} className="border-t border-line">
                    <td className="p-3">{name ?? phone ?? email ?? "Customer"}</td>
                    <td className="p-3"><Status s={r.status} />{r.reason ? <span className="ml-2 text-xs text-ink-3">{EXCLUSION_LABELS[r.reason] ?? r.reason}</span> : null}</td>
                    <td className="p-3 text-xs text-ink-3">{r.sentAt ? timeAgo(r.sentAt) : ""}</td>
                    <td className="p-3">{r.conversationId ? <Link href={`/app/c/${r.conversationId}`} className="text-brand underline">Open</Link> : null}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        </div>
      ) : null}
    </div>
  );
}
