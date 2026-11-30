import { and, asc, desc, eq, gte, isNull, lt, or } from "drizzle-orm";
import { db, schema } from "@/db";
import { ChannelBadge, Empty, PageHeader, Status } from "@/components/ui";
import { deletePost, draftCaption, markPostedAction, publishNow, savePost } from "@/lib/actions/workspace";
import { requireWorkspace } from "@/lib/auth";
import { ADAPTERS, type ChannelKind } from "@/lib/channels";
import { latestLinkedInStats } from "@/lib/channels/linkedin-sync";
import { formatMoney } from "@/lib/money";
import { can } from "@/lib/permissions";
import { addDays, localDay } from "@/lib/time";
import { ActionForm, Submit } from "@/components/forms";
import { planContent, repurposeAction, scheduleDraftPost } from "@/lib/actions/distribution";
import { specialDaysBetween } from "@/lib/content-calendar";
import { PostForm } from "../_kit/client";

export const metadata = { title: "Posts & schedule" };
export const dynamic = "force-dynamic";

type Post = typeof schema.posts.$inferSelect;
type Channel = typeof schema.channels.$inferSelect;

function dayLabel(day: string, today: string) {
  if (day === today) return "Today";
  if (day === addDays(today, 1)) return "Tomorrow";
  return new Intl.DateTimeFormat("en-NG", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }).format(new Date(`${day}T12:00:00Z`));
}

type PostStats = Awaited<ReturnType<typeof latestLinkedInStats>>["posts"];
const fmt = (v: number) => new Intl.NumberFormat("en-NG").format(v);

function PostCard({ post, channels, tz, canPublish, stats }: { post: Post; channels: Map<string, Channel>; tz: string; canPublish: boolean; stats?: PostStats }) {
  const time = post.scheduledAt ? new Intl.DateTimeFormat("en-NG", { timeZone: tz, hour: "numeric", minute: "2-digit" }).format(post.scheduledAt) : null;
  const done = ["published", "reminder_sent", "publishing"].includes(post.status);
  return (
    <li className="card p-4" data-testid="post-item">
      <div className="flex flex-wrap items-center gap-2">
        {time ? <span className="font-display font-bold">{time}</span> : null}
        <Status s={post.status} />
        {post.mode === "remind" ? <span className="chip bg-ai-soft text-ai">reminder</span> : null}
        {post.createdBy === "ai" && post.campaign?.startsWith("plan:") ? <span className="chip bg-ai-soft text-ai" data-testid="ai-plan">AI plan</span> : null}
        {post.campaign?.startsWith("repurpose:") ? <span className="chip bg-ai-soft text-ai">{post.campaign.split(":")[2]} version</span> : null}
        <span className="ml-auto flex flex-wrap gap-1">
          {post.channelIds.map((id) => {
            const ch = channels.get(id);
            return ch ? <ChannelBadge key={id} kind={ch.kind} /> : null;
          })}
        </span>
      </div>
      <div className="mt-2 flex gap-3">
        {post.media[0] ? (
          post.media[0].type === "image" ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={post.media[0].url} alt="" className="h-16 w-16 shrink-0 rounded-lg object-cover" />
          ) : (
            <span className="grid h-16 w-16 shrink-0 place-items-center rounded-lg bg-panel-2 text-xl" aria-label="Video">🎬</span>
          )
        ) : null}
        <p className="line-clamp-4 min-w-0 flex-1 text-sm whitespace-pre-wrap">{post.caption || <span className="text-ink-3">No caption</span>}</p>
      </div>
      {Object.keys(post.results).length ? (
        <ul className="mt-2 space-y-1 text-xs">
          {Object.entries(post.results).map(([id, r]) => {
            const ch = channels.get(id);
            const st = r.externalId ? stats?.get(`${id}:${r.externalId}`) : undefined;
            return (
              <li key={id} className={r.ok ? "text-ok" : "text-bad"}>
                {ch?.name ?? "Removed channel"}: {r.ok ? (r.externalId === "reminder" ? "reminder sent to you" : "posted") : `failed: ${r.error ?? "unknown error"}`}
                {r.url ? (
                  <>
                    {" "}
                    · <a href={r.url} className="underline" target="_blank" rel="noreferrer">view</a>
                  </>
                ) : null}
                {st ? (
                  <span className="text-ink-2" data-testid="post-stats">
                    {" "}
                    · {fmt(st.impressions)} impressions · {fmt(st.clicks)} clicks · {fmt(st.likes)} likes · {fmt(st.comments)} comments
                  </span>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      <div className="mt-3 flex flex-wrap gap-2">
        {canPublish && !done ? (
          <form action={publishNow}>
            <input type="hidden" name="id" value={post.id} />
            <button className="btn-primary px-3 py-1 text-xs" data-testid="publish-now">{post.status === "failed" || post.status === "partly_published" ? "Try again now" : "Publish now"}</button>
          </form>
        ) : null}
        {canPublish && post.status === "draft" && post.scheduledAt && post.scheduledAt.getTime() > Date.now() && post.channelIds.length ? (
          <form action={scheduleDraftPost}>
            <input type="hidden" name="id" value={post.id} />
            <button className="btn-primary px-3 py-1 text-xs" data-testid="schedule-draft">Schedule as planned</button>
          </form>
        ) : null}
        {post.caption && !post.campaign?.startsWith("repurpose:") ? (
          <form action={repurposeAction}>
            <input type="hidden" name="id" value={post.id} />
            <button className="btn-ghost px-3 py-1 text-xs" data-testid="repurpose">♻️ Versions for each platform</button>
          </form>
        ) : null}
        {["draft", "scheduled", "failed"].includes(post.status) ? (
          <a href={`/app/content?edit=${post.id}`} className="btn-ghost px-3 py-1 text-xs" data-testid="edit-post">Edit</a>
        ) : null}
        {canPublish
          ? Object.entries(post.results)
              .filter(([, r]) => r.ok && r.externalId === "reminder")
              .map(([id]) => (
                <form key={id} action={markPostedAction} className="flex gap-1">
                  <input type="hidden" name="id" value={post.id} />
                  <input type="hidden" name="channelId" value={id} />
                  <label htmlFor={`mp-${post.id}-${id}`} className="sr-only">Link to the post</label>
                  <input id={`mp-${post.id}-${id}`} name="url" placeholder="Link (optional)" className="input w-40 py-1 text-xs" />
                  <button className="btn-ghost px-3 py-1 text-xs" data-testid="mark-posted">Posted on {channels.get(id)?.name ?? "channel"} ✓</button>
                </form>
              ))
          : null}
        {post.status !== "publishing" ? (
          <form action={deletePost}>
            <input type="hidden" name="id" value={post.id} />
            <button className="btn-ghost px-3 py-1 text-xs text-bad">Delete</button>
          </form>
        ) : null}
      </div>
    </li>
  );
}

export default async function ContentPage({ searchParams }: { searchParams: Promise<{ edit?: string }> }) {
  const ws = await requireWorkspace("content.edit");
  const { edit: editId } = await searchParams;
  const biz = ws.business;
  const tz = biz.timezone;
  const [editing] = editId ? await db.select().from(schema.posts).where(and(eq(schema.posts.id, editId), eq(schema.posts.businessId, biz.id))) : [];
  const today = localDay(new Date(), tz);
  const from = new Date(Date.now() - 14 * 86400_000);
  const to = new Date(Date.now() + 31 * 86400_000);
  const [posts, channels, products] = await Promise.all([
    db
      .select()
      .from(schema.posts)
      .where(and(eq(schema.posts.businessId, biz.id), or(isNull(schema.posts.scheduledAt), and(gte(schema.posts.scheduledAt, from), lt(schema.posts.scheduledAt, to)))))
      .orderBy(asc(schema.posts.scheduledAt), desc(schema.posts.createdAt))
      .limit(300),
    db.select().from(schema.channels).where(eq(schema.channels.businessId, biz.id)),
    db.select({ id: schema.products.id, name: schema.products.name, price: schema.products.price }).from(schema.products).where(and(eq(schema.products.businessId, biz.id), eq(schema.products.active, true))).orderBy(asc(schema.products.name)).limit(500),
  ]);
  const byId = new Map(channels.map((c) => [c.id, c]));
  const stats = channels.some((c) => c.kind === "linkedin") ? (await latestLinkedInStats(biz.id)).posts : undefined;
  const publishable = channels.filter((c) => ADAPTERS[c.kind as ChannelKind]?.capabilities.publish && c.status !== "paused");
  const canPublish = can(ws.role, "content.publish");

  const drafts = posts.filter((p) => !p.scheduledAt);
  const dated = posts.filter((p) => p.scheduledAt);
  const upcoming = new Map<string, Post[]>();
  const recent: Post[] = [];
  for (const p of dated) {
    const d = localDay(p.scheduledAt!, tz);
    if (d < today) recent.push(p);
    else upcoming.set(d, [...(upcoming.get(d) ?? []), p]);
  }
  const days = Array.from({ length: 30 }, (_, i) => addDays(today, i));
  const upcomingDates = specialDaysBetween(today, 45).filter((d) => d.kind !== "salary").slice(0, 4);

  return (
    <div className="mx-auto max-w-6xl">
      <PageHeader title="Posts & schedule" subtitle={`Plan posts for the next 30 days. Times are in ${tz.replace("_", " ")}. Comments on them are answered by the agent.`} />

      <div className="grid gap-6 lg:grid-cols-[1fr_400px]">
        <section aria-labelledby="cal-h" className="min-w-0 space-y-6">
          <h2 id="cal-h" className="sr-only">Schedule</h2>
          {drafts.length ? (
            <div>
              <h3 className="mb-2 font-bold">Drafts</h3>
              <ul className="space-y-3">{drafts.map((p) => <PostCard key={p.id} post={p} channels={byId} tz={tz} canPublish={canPublish} stats={stats} />)}</ul>
            </div>
          ) : null}
          <div data-testid="schedule">
            <h3 className="mb-2 font-bold">Next 30 days</h3>
            {upcoming.size ? (
              <ol className="space-y-4">
                {days.map((d) => {
                  const list = upcoming.get(d);
                  if (!list) return null;
                  return (
                    <li key={d}>
                      <p className="mb-2 text-xs font-semibold tracking-wide text-ink-3 uppercase">{dayLabel(d, today)}</p>
                      <ul className="space-y-3">{list.map((p) => <PostCard key={p.id} post={p} channels={byId} tz={tz} canPublish={canPublish} stats={stats} />)}</ul>
                    </li>
                  );
                })}
              </ol>
            ) : (
              <Empty title="Nothing planned yet">Write a post on the right, or pick a product and let the agent draft the caption.</Empty>
            )}
          </div>
          {recent.length ? (
            <div>
              <h3 className="mb-2 font-bold">Last two weeks</h3>
              <ul className="space-y-3">{recent.reverse().map((p) => <PostCard key={p.id} post={p} channels={byId} tz={tz} canPublish={canPublish} stats={stats} />)}</ul>
            </div>
          ) : null}
        </section>

        <aside className="space-y-6">
          <section className="card p-5" aria-labelledby="plan-h" data-testid="plan-card">
            <h2 id="plan-h" className="text-lg font-bold">✨ Plan my week or month</h2>
            <p className="mt-1 text-xs text-ink-2">
              The agent drafts a calendar from your catalogue, best sellers and answers: product, tips, customer love and offers, at the times your customers are online, around Nigerian dates. Drafts only: you review and schedule each one.
            </p>
            {upcomingDates.length ? <p className="mt-2 text-xs text-ink-3">Coming up: {upcomingDates.map((d) => `${d.name} (${dayLabel(d.day, today)})`).join(" · ")}</p> : null}
            <ActionForm action={planContent} className="mt-3 space-y-3">
              <div className="grid grid-cols-3 gap-2">
                <div>
                  <label className="label" htmlFor="plan-span">Plan</label>
                  <select id="plan-span" name="span" className="input" defaultValue="week">
                    <option value="week">A week</option>
                    <option value="month">A month</option>
                  </select>
                </div>
                <div>
                  <label className="label" htmlFor="plan-start">From</label>
                  <input id="plan-start" name="start" type="date" min={today} defaultValue={addDays(today, 1)} className="input" />
                </div>
                <div>
                  <label className="label" htmlFor="plan-per">Posts a week</label>
                  <input id="plan-per" name="postsPerWeek" type="number" min={1} max={7} defaultValue={4} className="input" />
                </div>
              </div>
              <Submit pending="Planning…">Plan it</Submit>
            </ActionForm>
          </section>
          <section className="card p-5 lg:sticky lg:top-4" aria-labelledby="new-h">
            <h2 id="new-h" className="mb-3 text-lg font-bold">{editing ? "Edit post" : "New post"}</h2>
            {editing ? <a href="/app/content" className="mb-3 block text-xs text-brand">← New post instead</a> : null}
            <PostForm
              key={editing?.id ?? "new"}
              initial={
                editing
                  ? {
                      id: editing.id,
                      caption: editing.caption,
                      media: editing.media.map((m) => (m.type === "video" ? `${m.url} video` : m.url)).join("\n"),
                      channelIds: editing.channelIds,
                      day: editing.scheduledAt ? localDay(editing.scheduledAt, tz) : "",
                      time: editing.scheduledAt ? new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(editing.scheduledAt) : "",
                      mode: editing.mode,
                      productId: editing.productId ?? "",
                    }
                  : undefined
              }
              save={savePost}
              draft={draftCaption}
              channels={publishable.map((c) => ({ id: c.id, label: `${ADAPTERS[c.kind as ChannelKind].label} · ${c.name}` }))}
              products={products.map((p) => ({ id: p.id, label: `${p.name} (${formatMoney(p.price, biz.currency)})` }))}
              today={today}
              canPublish={canPublish}
            />
          </section>
        </aside>
      </div>
    </div>
  );
}
