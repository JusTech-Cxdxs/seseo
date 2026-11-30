import { and, asc, desc, eq } from "drizzle-orm";
import Link from "next/link";
import { notFound } from "next/navigation";
import { db, schema } from "@/db";
import { AutoRefresh } from "@/components/AutoRefresh";
import { TypingIndicator } from "@/components/realtime/RealtimeProvider";
import { ActionForm, Submit } from "@/components/forms";
import { ChannelBadge, Money, Status, timeAgo } from "@/components/ui";
import { addNote, approveDraftAction, assign, closeConversation, discardDraftAction, handBack, reply, sendTemplate, takeOver } from "@/lib/actions/inbox";
import { markRead } from "@/lib/conversations";
import { requireWorkspace } from "@/lib/auth";
import { adapter, inWindow } from "@/lib/channels";
import { formatLocal } from "@/lib/time";
import type { VoiceMeta } from "@/lib/voice";
import { InboxList } from "../../inbox-list";

export const metadata = { title: "Conversation" };

/** The words of a customer's voice note, under the player (lib/voice.ts). */
function VoiceTranscript({ meta }: { meta: VoiceMeta }) {
  if (meta.transcript) return <p className="mt-1 max-w-64 text-xs italic" data-testid="voice-transcript">“{meta.transcript}”</p>;
  if (meta.transcriptStatus === "pending") return <p className="mt-1 text-[11px] opacity-70">Transcribing…</p>;
  if (meta.transcriptStatus === "failed") return <p className="mt-1 text-[11px] opacity-70">No transcript: {meta.transcriptError ?? "transcription failed"}</p>;
  return null;
}

export default async function ConversationPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ f?: string; ch?: string; q?: string }> }) {
  const ws = await requireWorkspace("inbox.read");
  const { id } = await params;
  const sp = await searchParams;
  const [conv] = await db.select().from(schema.conversations).where(and(eq(schema.conversations.id, id), eq(schema.conversations.businessId, ws.business.id)));
  if (!conv) notFound();
  const [[contact], [channel], messages, notes, facts, orders, bookings] = await Promise.all([
    db.select().from(schema.contacts).where(eq(schema.contacts.id, conv.contactId)),
    db.select().from(schema.channels).where(eq(schema.channels.id, conv.channelId)),
    db.select().from(schema.messages).where(eq(schema.messages.conversationId, id)).orderBy(asc(schema.messages.createdAt)).limit(300),
    db.select().from(schema.notes).where(eq(schema.notes.conversationId, id)).orderBy(desc(schema.notes.createdAt)).limit(20),
    db.select().from(schema.contactFacts).where(eq(schema.contactFacts.contactId, conv.contactId)).orderBy(desc(schema.contactFacts.createdAt)),
    db.select().from(schema.orders).where(eq(schema.orders.contactId, conv.contactId)).orderBy(desc(schema.orders.createdAt)).limit(5),
    db.select().from(schema.bookings).where(eq(schema.bookings.contactId, conv.contactId)).orderBy(desc(schema.bookings.startsAt)).limit(5),
  ]);
  if (conv.unread) {
    await db.update(schema.conversations).set({ unread: 0 }).where(eq(schema.conversations.id, id));
    await markRead(id, ws.business.id);
  }
  const team = await db
    .select({ id: schema.users.id, name: schema.users.name })
    .from(schema.memberships)
    .innerJoin(schema.users, eq(schema.users.id, schema.memberships.userId))
    .where(eq(schema.memberships.accountId, ws.account.id));
  const templates = Object.values(((channel.config as { templates?: Record<string, string> }).templates ?? {}) as Record<string, string>).filter(Boolean);
  const open = inWindow(channel.kind, conv.lastInboundAt);
  const a = adapter(channel.kind);
  const tz = ws.business.timezone;
  const cur = ws.business.currency;

  return (
    <div className="grid h-[calc(100dvh-3rem)] gap-4 lg:grid-cols-[320px_1fr] 2xl:grid-cols-[340px_1fr_320px]">
      <AutoRefresh ms={3000} />
      <div className="hidden min-h-0 lg:block">
        <InboxList businessId={ws.business.id} userId={ws.user.id} activeId={id} filter={sp.f ?? "all"} channel={sp.ch} q={sp.q} />
      </div>

      <section className="card flex min-h-0 flex-col overflow-hidden" aria-label="Conversation">
        <header className="flex flex-wrap items-center gap-3 border-b border-line px-4 py-3">
          <Link href="/app" className="btn-ghost px-2 py-1 lg:hidden">←</Link>
          <div className="min-w-[14rem] flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="truncate text-lg font-bold">{contact.name ?? contact.phone ?? "Visitor"}</h1>
              <ChannelBadge kind={channel.kind} withLabel />
              <Status s={conv.status} />
            </div>
            <p className="text-xs text-ink-3">
              {channel.name}
              {conv.kind === "comment" ? " · public comment thread" : ""}
              {a.windowHours ? ` · ${open ? `reply window open` : `outside the ${a.windowHours}h window: templates only`}` : ""}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            {conv.mode === "ai" ? (
              <form action={takeOver}>
                <input type="hidden" name="conversationId" value={id} />
                <button className="btn-ghost" data-testid="take-over">✋ Take over</button>
              </form>
            ) : (
              <form action={handBack}>
                <input type="hidden" name="conversationId" value={id} />
                <button className="btn-primary bg-ai hover:bg-ai" data-testid="hand-back">🤖 Hand back to agent</button>
              </form>
            )}
            <form action={assign} className="flex gap-1">
              <input type="hidden" name="conversationId" value={id} />
              <label htmlFor="assignee" className="sr-only">Assign to</label>
              <select id="assignee" name="userId" defaultValue={conv.assigneeId ?? ""} className="input w-auto py-1.5 text-xs">
                <option value="">Unassigned</option>
                {team.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
              </select>
              <button className="btn-ghost px-2 py-1.5 text-xs" data-testid="assign">Assign</button>
            </form>
            <form action={closeConversation}>
              <input type="hidden" name="conversationId" value={id} />
              <button className="btn-ghost">Close</button>
            </form>
          </div>
        </header>
        <div className="flex flex-wrap gap-x-4 gap-y-1 border-b border-line px-4 py-2 text-xs text-ink-2 2xl:hidden" data-testid="customer-strip">
          <Link href={`/app/customers/${contact.id}`} className="font-semibold text-brand">Customer profile →</Link>
          <span>{contact.stage}</span>
          {facts.slice(0, 4).map((f) => (
            <span key={f.id}>
              {f.label}: <b>{f.value}</b>
            </span>
          ))}
        </div>
        {conv.handoffReason && conv.mode === "human" ? (
          <p className="border-b border-line bg-warn-soft px-4 py-2 text-sm text-warn">The agent passed this chat to a person: {conv.handoffReason}</p>
        ) : null}
        {conv.referral ? (
          <p className="border-b border-line bg-brand-soft px-4 py-2 text-xs text-brand">
            Started from an ad: {(conv.referral as { headline?: string }).headline ?? (conv.referral as { sourceId?: string }).sourceId}
          </p>
        ) : null}

        <ol className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4" data-testid="thread">
          {messages.filter((m) => m.status !== "discarded").map((m) => {
            const mine = m.direction === "out";
            if (m.status === "draft") {
              return (
                <li key={m.id} className="flex justify-end" data-testid="draft">
                  <div className="w-full max-w-[85%] rounded-2xl border-2 border-dashed border-ai bg-ai-soft p-3 text-sm">
                    <p className="mb-2 text-[11px] font-semibold text-ai">🤖 Draft waiting for your approval · {timeAgo(m.createdAt)}</p>
                    <form action={approveDraftAction} className="space-y-2">
                      <input type="hidden" name="messageId" value={m.id} />
                      <label htmlFor={`d-${m.id}`} className="sr-only">Draft reply</label>
                      <textarea id={`d-${m.id}`} name="text" defaultValue={m.body} rows={Math.min(8, Math.max(2, Math.ceil(m.body.length / 60)))} className="input bg-panel" />
                      <div className="flex flex-wrap gap-2">
                        <button className="btn-primary" data-testid="approve-draft">Approve &amp; send</button>
                        <button formAction={discardDraftAction} className="btn-ghost" data-testid="discard-draft">Discard</button>
                      </div>
                    </form>
                  </div>
                </li>
              );
            }
            const meta = m.meta as { tools?: Array<{ name: string; ok: boolean }>; model?: string; guard?: string; followUp?: string; buttons?: Array<{ title: string }> };
            return (
              <li key={m.id} className={`flex ${mine ? "justify-end" : "justify-start"}`}>
                <div className={`max-w-[80%] rounded-2xl px-4 py-2.5 text-sm shadow-sm ${mine ? (m.author === "ai" ? "bg-ai-soft text-ink" : m.author === "system" ? "bg-ok-soft text-ink" : "bg-brand text-white") : "bg-panel-2 text-ink"}`}>
                  <p className="mb-1 text-[11px] font-semibold opacity-70">
                    {mine ? (m.author === "ai" ? "🤖 Agent" : m.author === "system" ? "⚙️ Seseo" : "🧑 Team") : "Customer"} · {timeAgo(m.createdAt)}
                    {mine ? ` · ${m.status}` : ""}
                    {meta.followUp ? ` · follow-up (${meta.followUp})` : ""}
                  </p>
                  {m.attachments.map((at, i) =>
                    at.type === "image" || at.type === "sticker" ? (
                      // eslint-disable-next-line @next/next/no-img-element -- private media served by our own route
                      <img key={i} src={`/app/media/${m.id}?i=${i}`} alt={at.caption ?? "Picture from the customer"} className="mb-1 max-h-64 rounded-xl" loading="lazy" />
                    ) : at.type === "audio" ? (
                      <div key={i} className="mb-1">
                        <audio controls preload="none" src={`/app/media/${m.id}?i=${i}`} className="w-64" />
                        <VoiceTranscript meta={m.meta as VoiceMeta} />
                      </div>
                    ) : at.type === "video" ? (
                      <video key={i} controls preload="none" src={`/app/media/${m.id}?i=${i}`} className="mb-1 max-h-64 rounded-xl" />
                    ) : at.type === "document" ? (
                      <a key={i} href={`/app/media/${m.id}?i=${i}`} className="mb-1 block underline">📄 {at.name ?? "Document"}</a>
                    ) : null,
                  )}
                  {m.body ? <p className="whitespace-pre-wrap break-words">{m.body}</p> : null}
                  {meta.buttons?.length ? (
                    <div className="mt-2 flex flex-wrap gap-1">
                      {meta.buttons.map((b, i) => (
                        <span key={i} className="chip bg-panel text-brand ring-1 ring-line">{b.title}</span>
                      ))}
                    </div>
                  ) : null}
                  {meta.tools?.length ? <p className="mt-1 text-[11px] opacity-70">used: {meta.tools.map((t) => t.name.replace(/_/g, " ")).join(", ")}</p> : null}
                  {m.error ? <p className="mt-1 text-[11px] text-bad">{m.error}</p> : null}
                </div>
              </li>
            );
          })}
        </ol>
        <TypingIndicator conversationId={id} name={((ws.business.playbook ?? {}) as { agentName?: string }).agentName || "Seso"} />

        <div className="border-t border-line p-3">
          {conv.mode === "ai" ? <p className="mb-2 text-xs text-ink-3">The agent is answering. Writing here takes the chat over.</p> : null}
          {!open && channel.kind === "whatsapp" ? (
            <ActionForm action={sendTemplate} className="mb-3 space-y-2 rounded-xl bg-warn-soft p-3" resetOnOk>
              <input type="hidden" name="conversationId" value={id} />
              <p className="text-xs text-warn">The 24-hour window is closed. WhatsApp only allows an approved template until the customer replies. Templates are charged by Meta.</p>
              <div className="flex flex-wrap gap-2">
                <label htmlFor="tpl" className="sr-only">Template</label>
                <input id="tpl" name="template" list="tpl-list" className="input w-48" placeholder="template_name" data-testid="template-name" />
                <datalist id="tpl-list">{templates.map((t) => <option key={t} value={t} />)}</datalist>
                <label htmlFor="tpl-lang" className="sr-only">Language</label>
                <input id="tpl-lang" name="language" defaultValue="en" className="input w-20" />
                <label htmlFor="tpl-params" className="sr-only">Values, one per line</label>
                <textarea id="tpl-params" name="params" rows={1} className="input min-w-[12rem] flex-1" placeholder="Values for {{1}}, {{2}}… one per line" />
                <Submit className="btn-ghost">Send template</Submit>
              </div>
            </ActionForm>
          ) : null}
          <ActionForm action={reply} className="flex items-end gap-2" resetOnOk>
            <input type="hidden" name="conversationId" value={id} />
            <label htmlFor="text" className="sr-only">Message</label>
            <textarea id="text" name="text" rows={2} className="input flex-1 resize-none" placeholder={open || !a.windowHours ? "Write a reply…" : "Outside the reply window: WhatsApp only allows approved templates now"} />
            <Submit>Send</Submit>
          </ActionForm>
        </div>
      </section>

      <aside className="hidden min-h-0 space-y-4 overflow-y-auto 2xl:block" aria-label="Customer">
        <div className="card p-4">
          <p className="text-xs font-semibold text-ink-3 uppercase">Customer</p>
          <Link href={`/app/customers/${contact.id}`} className="mt-1 block font-display text-lg font-bold hover:text-brand">{contact.name ?? "Unknown name"}</Link>
          <dl className="mt-2 space-y-1 text-sm">
            <div className="flex justify-between"><dt className="text-ink-3">Stage</dt><dd><Status s={contact.stage} /></dd></div>
            <div className="flex justify-between"><dt className="text-ink-3">Phone</dt><dd>{contact.phone ?? "—"}</dd></div>
            <div className="flex justify-between"><dt className="text-ink-3">Email</dt><dd className="truncate">{contact.email ?? "—"}</dd></div>
            <div className="flex justify-between"><dt className="text-ink-3">City</dt><dd>{contact.city ?? "—"}</dd></div>
            <div className="flex justify-between"><dt className="text-ink-3">Birthday</dt><dd>{contact.birthday ? contact.birthday.replace(/^1900-/, "") : "—"}</dd></div>
            <div className="flex justify-between"><dt className="text-ink-3">Spent</dt><dd><Money v={contact.lifetimeValue} currency={cur} /></dd></div>
            <div className="flex justify-between"><dt className="text-ink-3">Offers & news</dt><dd>{contact.marketingConsent === true ? "agreed" : contact.marketingConsent === false ? "declined" : "not asked"}</dd></div>
          </dl>
          {contact.summary ? <p className="mt-3 rounded-xl bg-panel-2 p-3 text-sm text-ink-2">{contact.summary}</p> : null}
        </div>
        <div className="card p-4">
          <p className="text-xs font-semibold text-ink-3 uppercase">What the agent remembers</p>
          <ul className="mt-2 space-y-1.5 text-sm" data-testid="facts">
            {facts.length ? facts.map((f) => (
              <li key={f.id} className="flex justify-between gap-2"><span className="text-ink-3">{f.label}</span><span className="text-right font-medium">{f.value}</span></li>
            )) : <li className="text-ink-3">Nothing yet. It learns as they chat.</li>}
          </ul>
        </div>
        <div className="card p-4">
          <p className="text-xs font-semibold text-ink-3 uppercase">Orders</p>
          <ul className="mt-2 space-y-2 text-sm">
            {orders.length ? orders.map((o) => (
              <li key={o.id} className="flex items-center justify-between gap-2"><span>{o.reference}</span><span className="flex items-center gap-2"><Money v={o.total} currency={o.currency} compact /><Status s={o.status} /></span></li>
            )) : <li className="text-ink-3">None yet</li>}
          </ul>
          <p className="mt-3 text-xs font-semibold text-ink-3 uppercase">Bookings</p>
          <ul className="mt-2 space-y-2 text-sm">
            {bookings.length ? bookings.map((b) => (
              <li key={b.id} className="flex justify-between gap-2"><span>{formatLocal(b.startsAt, tz)}</span><Status s={b.status} /></li>
            )) : <li className="text-ink-3">None</li>}
          </ul>
        </div>
        <div className="card p-4">
          <p className="text-xs font-semibold text-ink-3 uppercase">Team notes (never sent)</p>
          <ActionForm action={addNote} className="mt-2 space-y-2" resetOnOk>
            <input type="hidden" name="conversationId" value={id} />
            <textarea name="body" rows={2} className="input" placeholder="Add a note for the team" />
            <Submit className="btn-ghost w-full">Save note</Submit>
          </ActionForm>
          <ul className="mt-3 space-y-2 text-sm">
            {notes.map((n) => <li key={n.id} className="rounded-xl bg-panel-2 p-2">{n.body}<span className="block text-[11px] text-ink-3">{timeAgo(n.createdAt)}</span></li>)}
          </ul>
        </div>
      </aside>
    </div>
  );
}
