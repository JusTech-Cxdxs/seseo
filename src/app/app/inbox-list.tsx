import { and, desc, eq, ilike, or, sql, type SQL } from "drizzle-orm";
import Link from "next/link";
import { db, schema } from "@/db";
import { ChannelBadge, timeAgo } from "@/components/ui";

const FILTERS = [
  { key: "all", label: "All" },
  { key: "needs_human", label: "Needs you" },
  { key: "approve", label: "To approve" },
  { key: "mine", label: "Mine" },
  { key: "ai", label: "Agent handling" },
  { key: "human", label: "With a person" },
  { key: "comments", label: "Comments" },
  { key: "closed", label: "Closed" },
];

export async function InboxList({ businessId, userId, activeId, filter = "all", channel, q }: { businessId: string; userId?: string; activeId?: string; filter?: string; channel?: string; q?: string }) {
  const c = schema.conversations;
  const where: SQL[] = [eq(c.businessId, businessId)];
  if (filter === "needs_human") where.push(eq(c.status, "needs_human"));
  else if (filter === "approve") where.push(eq(c.status, "awaiting_approval"));
  else if (filter === "mine" && userId) where.push(and(eq(c.assigneeId, userId), sql`${c.status} <> 'closed'`)!);
  else if (filter === "ai") where.push(and(eq(c.mode, "ai"), sql`${c.status} <> 'closed'`)!);
  else if (filter === "human") where.push(and(eq(c.mode, "human"), sql`${c.status} <> 'closed'`)!);
  else if (filter === "comments") where.push(eq(c.kind, "comment"));
  else if (filter === "closed") where.push(eq(c.status, "closed"));
  else where.push(sql`${c.status} <> 'closed'`);
  if (channel) where.push(eq(schema.channels.kind, channel));
  if (q) where.push(or(ilike(schema.contacts.name, `%${q}%`), ilike(schema.contacts.phone, `%${q}%`), ilike(c.lastPreview, `%${q}%`))!);
  const rows = await db
    .select({ c, name: schema.contacts.name, phone: schema.contacts.phone, stage: schema.contacts.stage, kind: schema.channels.kind })
    .from(c)
    .innerJoin(schema.contacts, eq(schema.contacts.id, c.contactId))
    .innerJoin(schema.channels, eq(schema.channels.id, c.channelId))
    .where(and(...where))
    .orderBy(desc(c.priority), desc(c.lastMessageAt))
    .limit(100);
  const qs = (f: string, ch?: string) => `/app?${new URLSearchParams({ ...(f !== "all" ? { f } : {}), ...(ch ? { ch } : {}), ...(q ? { q } : {}) })}`;
  return (
    <div className="card flex h-full min-h-0 flex-col overflow-hidden">
      <form className="border-b border-line p-3" action="/app">
        <label htmlFor="q" className="sr-only">Search chats</label>
        <input id="q" name="q" defaultValue={q} placeholder="Search name, number or message" className="input" />
        {filter !== "all" ? <input type="hidden" name="f" value={filter} /> : null}
      </form>
      <div className="flex gap-1 overflow-x-auto border-b border-line px-3 py-2 text-xs">
        {FILTERS.map((f) => (
          <Link key={f.key} href={qs(f.key, channel)} className={`chip whitespace-nowrap ${filter === f.key ? "bg-brand text-white" : "bg-panel-2 text-ink-2"}`}>
            {f.label}
          </Link>
        ))}
      </div>
      <div className="flex gap-1 overflow-x-auto border-b border-line px-3 py-2">
        <Link href={qs(filter)} className={`chip ${!channel ? "bg-ink text-panel" : "bg-panel-2 text-ink-2"}`}>Every channel</Link>
        {["whatsapp", "instagram", "messenger", "tiktok", "email", "webchat"].map((k) => (
          <Link key={k} href={qs(filter, k)} className={channel === k ? "ring-2 ring-brand rounded-full" : "opacity-80"}>
            <ChannelBadge kind={k} />
          </Link>
        ))}
      </div>
      <ul className="min-h-0 flex-1 overflow-y-auto" data-testid="inbox-list">
        {rows.length === 0 ? <li className="p-6 text-center text-sm text-ink-3">No conversations here.</li> : null}
        {rows.map((r) => (
          <li key={r.c.id}>
            <Link href={`/app/c/${r.c.id}`} className={`flex gap-3 border-b border-line px-4 py-3 transition hover:bg-panel-2 ${activeId === r.c.id ? "bg-brand-soft" : ""}`}>
              <div className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-panel-2 font-display font-bold text-ink-2">{(r.name ?? r.phone ?? "?").slice(0, 1).toUpperCase()}</div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <p className="truncate font-semibold">{r.name ?? r.phone ?? "Visitor"}</p>
                  <ChannelBadge kind={r.kind} />
                  <span className="ml-auto shrink-0 text-xs text-ink-3">{timeAgo(r.c.lastMessageAt)}</span>
                </div>
                <p className="truncate text-sm text-ink-2">{r.c.lastPreview}</p>
                <div className="mt-1 flex gap-1">
                  {r.c.status === "needs_human" ? <span className="chip bg-warn-soft text-warn">needs you</span> : null}
                  {r.c.status === "awaiting_approval" ? <span className="chip bg-ai-soft text-ai">to approve</span> : null}
                  {r.c.mode === "ai" ? <span className="chip bg-ai-soft text-ai">agent</span> : <span className="chip bg-panel-2 text-ink-2">person</span>}
                  {r.c.kind === "comment" ? <span className="chip bg-panel-2 text-ink-2">comment</span> : null}
                  {r.c.unread ? <span className="chip bg-brand text-white">{r.c.unread}</span> : null}
                </div>
              </div>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}
