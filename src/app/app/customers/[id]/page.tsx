import { and, desc, eq, isNull } from "drizzle-orm";
import Link from "next/link";
import { notFound } from "next/navigation";
import { db, schema } from "@/db";
import { possibleDuplicates } from "@/lib/memory";
import { ActionForm, Submit } from "@/components/forms";
import { ChannelBadge, Money, PageHeader, Status, timeAgo } from "@/components/ui";
import { deleteFact, eraseCustomer, mergeCustomer, planFollowUp, refreshSummary, saveFact, saveTags, setConsent, updateCustomer } from "@/lib/actions/crm";
import { requireWorkspace } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { addDays, formatLocal, localDay } from "@/lib/time";

export const metadata = { title: "Customer" };

const STAGES = ["lead", "prospect", "customer", "vip", "lost"];
const LANGS: Record<string, string> = { en: "English", pcm: "Pidgin", yo: "Yoruba", ha: "Hausa", ig: "Igbo", fr: "French" };
const FACT_KINDS = ["preference", "personal", "budget", "intent", "objection", "family", "business", "date", "other"];

function Section({ title, id, children, testid }: { title: string; id: string; children: React.ReactNode; testid?: string }) {
  return (
    <section className="card p-4" aria-labelledby={id} data-testid={testid}>
      <h2 id={id} className="mb-3 text-xs font-semibold tracking-wide text-ink-3 uppercase">{title}</h2>
      {children}
    </section>
  );
}

export default async function CustomerPage({ params }: { params: Promise<{ id: string }> }) {
  const ws = await requireWorkspace("customers.read");
  const { id } = await params;
  const biz = ws.business.id;
  const [contact] = await db.select().from(schema.contacts).where(and(eq(schema.contacts.id, id), eq(schema.contacts.businessId, biz), isNull(schema.contacts.deletedAt)));
  if (!contact) notFound();

  const [identities, facts, conversations, orders, payments, bookings, followUps] = await Promise.all([
    db.select().from(schema.contactIdentities).where(and(eq(schema.contactIdentities.contactId, id), eq(schema.contactIdentities.businessId, biz))),
    db.select().from(schema.contactFacts).where(and(eq(schema.contactFacts.contactId, id), eq(schema.contactFacts.businessId, biz))).orderBy(desc(schema.contactFacts.createdAt)),
    db
      .select({ c: schema.conversations, kind: schema.channels.kind, channelName: schema.channels.name })
      .from(schema.conversations)
      .innerJoin(schema.channels, eq(schema.channels.id, schema.conversations.channelId))
      .where(and(eq(schema.conversations.contactId, id), eq(schema.conversations.businessId, biz)))
      .orderBy(desc(schema.conversations.lastMessageAt))
      .limit(50),
    db.select().from(schema.orders).where(and(eq(schema.orders.contactId, id), eq(schema.orders.businessId, biz))).orderBy(desc(schema.orders.createdAt)).limit(50),
    db.select().from(schema.payments).where(and(eq(schema.payments.contactId, id), eq(schema.payments.businessId, biz))).orderBy(desc(schema.payments.createdAt)).limit(50),
    db
      .select({ b: schema.bookings, typeName: schema.bookingTypes.name })
      .from(schema.bookings)
      .innerJoin(schema.bookingTypes, eq(schema.bookingTypes.id, schema.bookings.typeId))
      .where(and(eq(schema.bookings.contactId, id), eq(schema.bookings.businessId, biz)))
      .orderBy(desc(schema.bookings.startsAt))
      .limit(50),
    db.select().from(schema.followUps).where(and(eq(schema.followUps.contactId, id), eq(schema.followUps.businessId, biz))).orderBy(desc(schema.followUps.dueAt)).limit(50),
  ]);

  const duplicates = await possibleDuplicates(biz, id);
  const tz = ws.business.timezone;
  const cur = ws.business.currency;
  const edit = can(ws.role, "customers.edit");
  const consentLabel = contact.marketingConsent === true ? "Agreed" : contact.marketingConsent === false ? "Declined" : "Not asked";
  const tomorrow = addDays(localDay(new Date(), tz), 1);

  return (
    <div className="mx-auto max-w-6xl">
      <p className="mb-2 text-sm"><Link href="/app/customers" className="text-ink-3 hover:text-brand">← Customers</Link></p>
      <PageHeader
        title={contact.name ?? contact.phone ?? contact.email ?? "Customer"}
        subtitle={`${contact.phone ?? "No phone"}${contact.email ? ` · ${contact.email}` : ""} · first seen ${formatLocal(contact.createdAt, tz)}`}
        actions={
          <>
            <Status s={contact.stage} />
            <span className="chip bg-panel-2 text-ink-2">Spent <Money v={contact.lifetimeValue} currency={cur} /></span>
            {identities.map((i) => <ChannelBadge key={i.id} kind={i.channelKind} />)}
          </>
        }
      />

      <div className="grid gap-4 lg:grid-cols-[1fr_1fr]">
        <div className="space-y-4">
          <Section title="Details" id="details-h">
            <ActionForm action={updateCustomer} className="grid gap-3 sm:grid-cols-2">
              <input type="hidden" name="contactId" value={contact.id} />
              <div className="sm:col-span-2">
                <label htmlFor="c-name" className="label">Name</label>
                <input id="c-name" name="name" defaultValue={contact.name ?? ""} className="input" disabled={!edit} maxLength={120} />
              </div>
              <div>
                <label htmlFor="c-phone" className="label">Phone</label>
                <input id="c-phone" name="phone" defaultValue={contact.phone ?? ""} className="input" inputMode="tel" disabled={!edit} />
              </div>
              <div>
                <label htmlFor="c-email" className="label">Email</label>
                <input id="c-email" name="email" type="email" defaultValue={contact.email ?? ""} className="input" disabled={!edit} />
              </div>
              <div>
                <label htmlFor="c-city" className="label">City</label>
                <input id="c-city" name="city" defaultValue={contact.city ?? ""} className="input" disabled={!edit} />
              </div>
              <div>
                <label htmlFor="c-bday" className="label">Birthday</label>
                <input id="c-bday" name="birthday" type="date" defaultValue={contact.birthday ?? ""} className="input" disabled={!edit} />
                {contact.birthday?.startsWith("1900-") ? <p className="mt-1 text-xs text-ink-3">Year not known</p> : null}
              </div>
              <div>
                <label htmlFor="c-stage" className="label">Stage</label>
                <select id="c-stage" name="stage" defaultValue={contact.stage} className="input" disabled={!edit}>
                  {STAGES.map((s) => <option key={s} value={s}>{s}</option>)}
                </select>
              </div>
              <div>
                <label htmlFor="c-lang" className="label">Language</label>
                <select id="c-lang" name="language" defaultValue={contact.language ?? "en"} className="input" disabled={!edit}>
                  {Object.entries(LANGS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </select>
              </div>
              <div className="sm:col-span-2">
                <label htmlFor="c-summary" className="label">Summary</label>
                <textarea id="c-summary" name="summary" rows={3} defaultValue={contact.summary ?? ""} className="input" disabled={!edit} maxLength={1000} />
              </div>
              {edit ? <div className="sm:col-span-2"><Submit>Save details</Submit></div> : null}
            </ActionForm>
          </Section>

          <Section title="Offers & news (marketing consent)" id="consent-h">
            <p className="text-sm">
              Now: <strong data-testid="consent-state">{consentLabel}</strong>
              {contact.consentAt ? <span className="text-ink-3"> · since {formatLocal(contact.consentAt, tz)}</span> : null}
            </p>
            <p className="mt-1 text-xs text-ink-3">Replies to their questions never need consent. Broadcasts, birthday and win-back messages do.</p>
            {edit ? (
              <form action={setConsent} className="mt-3 flex flex-wrap gap-2">
                <input type="hidden" name="contactId" value={contact.id} />
                <button name="consent" value="yes" className={contact.marketingConsent === true ? "btn-primary" : "btn-ghost"} aria-pressed={contact.marketingConsent === true}>They agreed</button>
                <button name="consent" value="no" className={contact.marketingConsent === false ? "btn-primary" : "btn-ghost"} aria-pressed={contact.marketingConsent === false}>They said no</button>
                <button name="consent" value="unknown" className={contact.marketingConsent === null ? "btn-primary" : "btn-ghost"} aria-pressed={contact.marketingConsent === null}>Not asked</button>
              </form>
            ) : null}
          </Section>

          <Section title="Tags" id="tags-h">
            {edit ? (
              <ActionForm action={saveTags} className="flex flex-wrap items-end gap-2">
                <input type="hidden" name="contactId" value={contact.id} />
                <div className="min-w-0 flex-1">
                  <label htmlFor="c-tags" className="label">Tags, separated by commas</label>
                  <input id="c-tags" name="tags" defaultValue={contact.tags.join(", ")} className="input" placeholder="fleet, abuja, referral" />
                </div>
                <Submit className="btn-ghost">Save tags</Submit>
              </ActionForm>
            ) : (
              <div className="flex flex-wrap gap-1">{contact.tags.length ? contact.tags.map((t) => <span key={t} className="chip bg-panel-2 text-ink-2">{t}</span>) : <span className="text-sm text-ink-3">No tags</span>}</div>
            )}
          </Section>

          <Section title="What the agent remembers" id="facts-h" testid="customer-facts">
            <ul className="space-y-2">
              {facts.length ? (
                facts.map((f) => (
                  <li key={f.id} className="rounded-xl bg-panel-2 p-2" data-testid="fact-row">
                    {edit ? (
                      <div className="flex flex-wrap items-end gap-2">
                        <ActionForm action={saveFact} className="flex min-w-0 flex-1 flex-wrap items-end gap-2">
                          <input type="hidden" name="contactId" value={contact.id} />
                          <input type="hidden" name="factId" value={f.id} />
                          <input type="hidden" name="kind" value={f.kind} />
                          <div className="min-w-[8rem] flex-1">
                            <label htmlFor={`fl-${f.id}`} className="sr-only">What it is</label>
                            <input id={`fl-${f.id}`} name="label" defaultValue={f.label} className="input py-1.5" maxLength={60} />
                          </div>
                          <div className="min-w-[8rem] flex-[2]">
                            <label htmlFor={`fv-${f.id}`} className="sr-only">Detail</label>
                            <input id={`fv-${f.id}`} name="value" defaultValue={f.value} className="input py-1.5" maxLength={300} />
                          </div>
                          <Submit className="btn-ghost px-3 py-1.5">Save</Submit>
                        </ActionForm>
                        <form action={deleteFact}>
                          <input type="hidden" name="contactId" value={contact.id} />
                          <input type="hidden" name="factId" value={f.id} />
                          <button className="btn-ghost px-3 py-1.5 text-bad" aria-label={`Delete ${f.label}`}>Delete</button>
                        </form>
                      </div>
                    ) : (
                      <div className="flex justify-between gap-2 text-sm"><span className="text-ink-3">{f.label}</span><span className="font-medium">{f.value}</span></div>
                    )}
                    <p className="mt-1 text-[11px] text-ink-3">{f.kind} · added by {f.addedBy === "ai" ? "the agent" : f.addedBy} · {timeAgo(f.createdAt)}</p>
                  </li>
                ))
              ) : (
                <li className="text-sm text-ink-3">Nothing yet. The agent learns as they chat.</li>
              )}
            </ul>
            {edit ? (
              <ActionForm action={saveFact} className="mt-4 grid gap-2 border-t border-line pt-4 sm:grid-cols-[1fr_1fr_2fr_auto] sm:items-end" resetOnOk>
                <input type="hidden" name="contactId" value={contact.id} />
                <div>
                  <label htmlFor="nf-kind" className="label">Kind</label>
                  <select id="nf-kind" name="kind" className="input" defaultValue="preference">
                    {FACT_KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
                  </select>
                </div>
                <div>
                  <label htmlFor="nf-label" className="label">What it is</label>
                  <input id="nf-label" name="label" className="input" placeholder="Favourite colour" maxLength={60} />
                </div>
                <div>
                  <label htmlFor="nf-value" className="label">Detail</label>
                  <input id="nf-value" name="value" className="input" placeholder="White" maxLength={300} />
                </div>
                <Submit className="btn-primary">Add</Submit>
              </ActionForm>
            ) : null}
            <p className="mt-2 text-xs text-ink-3">Health, religion, tribe, politics, PINs and card numbers are never saved.</p>
          </Section>
        </div>

        <div className="space-y-4">
          <Section title="Conversations" id="conv-h">
            <ul className="divide-y divide-line text-sm" data-testid="customer-timeline">
              {conversations.length ? (
                conversations.map(({ c, kind, channelName }) => (
                  <li key={c.id}>
                    <Link href={`/app/c/${c.id}`} className="flex items-center gap-3 py-2 hover:text-brand">
                      <ChannelBadge kind={kind} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate">{c.lastPreview ?? channelName}</span>
                        <span className="text-xs text-ink-3">{channelName}{c.kind === "comment" ? " · comments" : ""} · {timeAgo(c.lastMessageAt)}</span>
                      </span>
                      <Status s={c.status} />
                    </Link>
                  </li>
                ))
              ) : (
                <li className="py-2 text-ink-3">No conversations yet.</li>
              )}
            </ul>
          </Section>

          <Section title="Orders" id="orders-h">
            <ul className="space-y-2 text-sm">
              {orders.length ? (
                orders.map((o) => (
                  <li key={o.id} className="flex flex-wrap items-center justify-between gap-2">
                    <span>
                      <span className="font-semibold">{o.reference}</span>
                      <span className="block text-xs text-ink-3">{o.items.map((i) => `${i.qty}× ${i.name}`).join(", ")} · {formatLocal(o.createdAt, tz)}</span>
                    </span>
                    <span className="flex items-center gap-2"><Money v={o.paid} currency={o.currency} compact /> / <Money v={o.total} currency={o.currency} compact /><Status s={o.status} /></span>
                  </li>
                ))
              ) : (
                <li className="text-ink-3">No orders yet.</li>
              )}
            </ul>
          </Section>

          <Section title="Payments" id="payments-h">
            <ul className="space-y-2 text-sm">
              {payments.length ? (
                payments.map((p) => (
                  <li key={p.id} className="flex flex-wrap items-center justify-between gap-2">
                    <span>{p.reference}<span className="block text-xs text-ink-3">{p.provider} · {formatLocal(p.paidAt ?? p.createdAt, tz)}</span></span>
                    <span className="flex items-center gap-2"><Money v={p.amount} currency={p.currency} /><Status s={p.status} /></span>
                  </li>
                ))
              ) : (
                <li className="text-ink-3">No payments yet.</li>
              )}
            </ul>
          </Section>

          <Section title="Bookings" id="bookings-h">
            <ul className="space-y-2 text-sm">
              {bookings.length ? (
                bookings.map(({ b, typeName }) => (
                  <li key={b.id} className="flex flex-wrap items-center justify-between gap-2">
                    <span>{typeName}<span className="block text-xs text-ink-3">{formatLocal(b.startsAt, tz)} · {b.reference}</span></span>
                    <Status s={b.status} />
                  </li>
                ))
              ) : (
                <li className="text-ink-3">No bookings yet.</li>
              )}
            </ul>
          </Section>

          <Section title="Follow-ups" id="fu-h">
            <ul className="space-y-2 text-sm">
              {followUps.length ? (
                followUps.map((f) => (
                  <li key={f.id} className="rounded-xl bg-panel-2 p-2">
                    <div className="flex items-center justify-between gap-2"><span className="font-medium">{f.kind.replace(/_/g, " ")} · {formatLocal(f.dueAt, tz)}</span><Status s={f.status} /></div>
                    <p className="mt-1 text-ink-2">{f.brief}</p>
                    {f.result ? <p className="mt-1 text-xs text-ink-3">{f.result}</p> : null}
                  </li>
                ))
              ) : (
                <li className="text-ink-3">Nothing planned.</li>
              )}
            </ul>
            {edit ? (
              <ActionForm action={planFollowUp} className="mt-4 grid gap-2 border-t border-line pt-4 sm:grid-cols-2" resetOnOk>
                <input type="hidden" name="contactId" value={contact.id} />
                <input type="hidden" name="cancelOnReply" value="on" />
                <div>
                  <label htmlFor="pf-kind" className="label">Kind</label>
                  <select id="pf-kind" name="kind" className="input" defaultValue="custom">
                    <option value="custom">custom</option>
                    <option value="nudge">nudge</option>
                    <option value="payment_reminder">payment reminder</option>
                    <option value="after_sale">after sale</option>
                    <option value="reengage">win back (needs consent)</option>
                  </select>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label htmlFor="pf-day" className="label">Day</label>
                    <input id="pf-day" name="day" type="date" defaultValue={tomorrow} className="input" />
                  </div>
                  <div>
                    <label htmlFor="pf-time" className="label">Time</label>
                    <input id="pf-time" name="time" type="time" defaultValue="10:00" className="input" />
                  </div>
                </div>
                <div className="sm:col-span-2">
                  <label htmlFor="pf-brief" className="label">What to say</label>
                  <textarea id="pf-brief" name="brief" rows={2} className="input" placeholder="Ask if they are ready to pick up the Hilux after payday" />
                </div>
                <div className="sm:col-span-2"><Submit className="btn-ghost">Plan follow-up</Submit></div>
              </ActionForm>
            ) : null}
          </Section>

          <Section title="Same person?" id="dupes-h">
            <form action={refreshSummary} className="mb-3">
              <input type="hidden" name="contactId" value={contact.id} />
              <button className="btn-ghost text-xs" disabled={!edit} data-testid="refresh-summary">↻ Rewrite the summary from their chats</button>
            </form>
            {duplicates.length ? (
              <ul className="space-y-2 text-sm" data-testid="duplicates">
                {duplicates.map((d) => (
                  <li key={d.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-panel-2 p-2">
                    <span>
                      <a href={`/app/customers/${d.id}`} className="font-semibold text-brand">{d.name ?? "Unnamed"}</a> {d.phone ?? ""} {d.email ?? ""}
                    </span>
                    {edit ? (
                      <form action={mergeCustomer}>
                        <input type="hidden" name="keepId" value={contact.id} />
                        <input type="hidden" name="mergeId" value={d.id} />
                        <button className="btn-ghost px-2 py-1 text-xs" data-testid="merge">Merge into this record</button>
                      </form>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-ink-3">No other record with the same phone, email or name.</p>
            )}
          </Section>

          <Section title="Their data (NDPA)" id="ndpa-h">
            {can(ws.role, "customers.export") ? (
              <a href={`/app/customers/${contact.id}/data`} className="btn-ghost" data-testid="download-data">⬇ Download this person’s data</a>
            ) : (
              <p className="text-sm text-ink-3">Ask a manager to download this person’s data.</p>
            )}
            {can(ws.role, "customers.delete") ? (
              <details className="mt-4 rounded-xl border border-bad/30 p-3">
                <summary className="cursor-pointer text-sm font-semibold text-bad">Erase this person</summary>
                <p className="mt-2 text-sm text-ink-2">
                  Removes their name, phone, email, birthday, summary, tags, what the agent remembers and their channel handles, and stops any follow-ups. Orders and payments stay, without their name, for your books. This cannot be undone.
                </p>
                <ActionForm action={eraseCustomer} className="mt-3 flex flex-wrap items-end gap-2">
                  <input type="hidden" name="contactId" value={contact.id} />
                  <div>
                    <label htmlFor="erase-confirm" className="label">Type ERASE to confirm</label>
                    <input id="erase-confirm" name="confirm" className="input" autoComplete="off" required pattern="[Ee][Rr][Aa][Ss][Ee]" />
                  </div>
                  <Submit className="btn-danger" pending="Erasing…">Erase this person</Submit>
                </ActionForm>
              </details>
            ) : null}
          </Section>
        </div>
      </div>
    </div>
  );
}
