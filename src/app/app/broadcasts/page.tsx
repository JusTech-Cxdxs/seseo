import { and, asc, desc, eq, inArray } from "drizzle-orm";
import Link from "next/link";
import { db, schema } from "@/db";
import { ActionForm, Submit } from "@/components/forms";
import { ChannelBadge, Empty, PageHeader, Status, timeAgo } from "@/components/ui";
import { saveBroadcast } from "@/lib/actions/distribution";
import { requireWorkspace } from "@/lib/auth";
import { BROADCAST_KINDS, DEFAULT_FREQUENCY_CAP } from "@/lib/broadcasts";
import { ADAPTERS, type ChannelKind } from "@/lib/channels";

export const metadata = { title: "Broadcasts" };
export const dynamic = "force-dynamic";

type Stats = { included?: number; counts?: Record<string, number>; error?: string };

export default async function BroadcastsPage() {
  const ws = await requireWorkspace("ads.edit");
  const biz = ws.business;
  const [list, channels, segments] = await Promise.all([
    db.select().from(schema.broadcasts).where(eq(schema.broadcasts.businessId, biz.id)).orderBy(desc(schema.broadcasts.createdAt)).limit(100),
    db.select().from(schema.channels).where(and(eq(schema.channels.businessId, biz.id), inArray(schema.channels.kind, [...BROADCAST_KINDS]))),
    db.select().from(schema.segments).where(eq(schema.segments.businessId, biz.id)).orderBy(asc(schema.segments.name)),
  ]);
  const chById = new Map(channels.map((c) => [c.id, c]));
  const segName = new Map(segments.map((s) => [s.id, s.name]));

  return (
    <div className="mx-auto max-w-6xl">
      <PageHeader title="Broadcasts" subtitle="One message to many customers on WhatsApp, email or SMS. Only customers who agreed to marketing receive it (NDPA), at most a few times a week." />
      <div className="grid gap-6 lg:grid-cols-[1fr_420px]">
        <section aria-labelledby="list-h" className="min-w-0">
          <h2 id="list-h" className="mb-2 font-bold">Your broadcasts</h2>
          {list.length ? (
            <ul className="space-y-3" data-testid="broadcast-list">
              {list.map((b) => {
                const st = (b.stats ?? {}) as Stats;
                const ch = b.channelId ? chById.get(b.channelId) : undefined;
                const c = st.counts ?? {};
                const reached = (c.sent ?? 0) + (c.delivered ?? 0) + (c.read ?? 0) + (c.replied ?? 0);
                return (
                  <li key={b.id} className="card p-4">
                    <Link href={`/app/broadcasts/${b.id}`} className="flex flex-wrap items-center gap-2" data-testid="broadcast-item">
                      <span className="font-semibold">{b.name}</span>
                      <Status s={b.status} />
                      {ch ? <ChannelBadge kind={ch.kind} /> : null}
                      <span className="ml-auto text-xs text-ink-3">{b.scheduledAt && b.status === "scheduled" ? `goes ${timeAgo(b.scheduledAt)}` : timeAgo(b.createdAt)}</span>
                    </Link>
                    <p className="mt-1 text-xs text-ink-2">
                      {b.segmentId ? (segName.get(b.segmentId) ?? "Removed group") : "All customers"}
                      {b.templateName ? ` · template ${b.templateName}` : ""}
                      {st.counts ? ` · ${reached} reached, ${c.replied ?? 0} replied` : ""}
                      {st.error ? ` · ${st.error}` : ""}
                    </p>
                  </li>
                );
              })}
            </ul>
          ) : (
            <Empty title="No broadcasts yet">Write one on the right. You&apos;ll see who gets it, who doesn&apos;t and why, and what it costs before anything is sent.</Empty>
          )}
        </section>

        <aside>
          <section className="card p-5" aria-labelledby="new-h">
            <h2 id="new-h" className="mb-3 text-lg font-bold">New broadcast</h2>
            {channels.length ? (
              <ActionForm action={saveBroadcast} className="space-y-3">
                <div>
                  <label className="label" htmlFor="b-name">Name (only your team sees it)</label>
                  <input id="b-name" name="name" className="input" placeholder="December new arrivals" required />
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <label className="label" htmlFor="b-ch">Send on</label>
                    <select id="b-ch" name="channelId" className="input">
                      {channels.map((c) => (
                        <option key={c.id} value={c.id}>{ADAPTERS[c.kind as ChannelKind].label} · {c.name}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="label" htmlFor="b-seg">To</label>
                    <select id="b-seg" name="segmentId" className="input" defaultValue="">
                      <option value="">All customers</option>
                      {segments.map((s) => (
                        <option key={s.id} value={s.id}>{s.name}</option>
                      ))}
                    </select>
                  </div>
                </div>
                <fieldset className="space-y-3 rounded-xl border border-line p-3">
                  <legend className="px-1 text-xs font-semibold text-ink-2">WhatsApp template (WhatsApp only)</legend>
                  <div className="grid gap-3 sm:grid-cols-[1fr_80px]">
                    <div>
                      <label className="label" htmlFor="b-tpl">Approved template name</label>
                      <input id="b-tpl" name="templateName" className="input font-mono text-xs" placeholder="new_arrivals" />
                    </div>
                    <div>
                      <label className="label" htmlFor="b-lang">Language</label>
                      <input id="b-lang" name="templateLanguage" className="input" defaultValue="en" />
                    </div>
                  </div>
                  <div>
                    <label className="label" htmlFor="b-params">Template variables, one per line ({"{{1}}"}, {"{{2}}"}…)</label>
                    <textarea id="b-params" name="templateParams" rows={3} className="input font-mono text-xs" placeholder={"{{first_name}}\n{{last_product|our new collection}}"} />
                  </div>
                  <div>
                    <label className="label" htmlFor="b-cat">Billed by WhatsApp as</label>
                    <select id="b-cat" name="templateCategory" className="input" defaultValue="marketing">
                      <option value="marketing">Marketing</option>
                      <option value="utility">Utility</option>
                    </select>
                  </div>
                </fieldset>
                <div>
                  <label className="label" htmlFor="b-subject">Email subject (email only)</label>
                  <input id="b-subject" name="subject" className="input" placeholder="Something new for you, {{first_name}}" />
                </div>
                <div>
                  <label className="label" htmlFor="b-body">Message (email and SMS; shown in the chat for WhatsApp)</label>
                  <textarea id="b-body" name="body" rows={5} className="input" placeholder={"Hi {{first_name}}, the new collection is in! Since you loved {{last_product}}, we kept one aside for you in {{city}}."} />
                  <p className="mt-1 text-xs text-ink-3">
                    Personalise with {"{{first_name}}"}, {"{{last_product}}"}, {"{{city}}"}; set a fallback like {"{{city|Lagos}}"}. Email and SMS end with &quot;Reply STOP&quot;.
                  </p>
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div>
                    <label className="label" htmlFor="b-cap">Max marketing messages per customer per week</label>
                    <input id="b-cap" name="frequencyCap" type="number" min={1} max={14} defaultValue={DEFAULT_FREQUENCY_CAP} className="input" />
                  </div>
                  <div>
                    <label className="label" htmlFor="b-rate">Messages per second</label>
                    <input id="b-rate" name="ratePerSecond" type="number" min={1} max={80} defaultValue={20} className="input" />
                  </div>
                </div>
                <label className="flex items-start gap-2 text-sm">
                  <input type="checkbox" name="allowPartial" className="mt-1" /> If the WhatsApp budget doesn&apos;t cover everyone, send to as many as it allows
                </label>
                <Submit pending="Checking the audience…">Check audience and cost</Submit>
              </ActionForm>
            ) : (
              <p className="text-sm text-ink-2">Connect WhatsApp, email or SMS under <Link href="/app/channels" className="text-brand underline">Channels</Link> to send broadcasts.</p>
            )}
          </section>
        </aside>
      </div>
    </div>
  );
}
