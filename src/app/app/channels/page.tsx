import { asc, eq } from "drizzle-orm";
import { db, schema } from "@/db";
import { ActionForm, Submit } from "@/components/forms";
import { ChannelBadge, PageHeader, Status, timeAgo } from "@/components/ui";
import { connectLinkedInPages, saveLinkedInLeadAccounts } from "@/lib/actions/linkedin";
import { connectChannel, deleteChannel, saveWebchat, setChannelStatus } from "@/lib/actions/workspace";
import { requireWorkspace } from "@/lib/auth";
import { ADAPTERS, CHANNEL_KINDS, type ChannelKind } from "@/lib/channels";
import { pendingLinkedIn } from "@/lib/channels/linkedin-connect";
import { latestLinkedInStats } from "@/lib/channels/linkedin-sync";
import { env } from "@/lib/env";
import { OnceForm, Snippet } from "../_kit/client";

export const metadata = { title: "Channels" };
export const dynamic = "force-dynamic";

type Channel = typeof schema.channels.$inferSelect;

const BLURB: Record<ChannelKind, string> = {
  whatsapp: "WhatsApp Business Cloud API. Answer chats, send payment links and approved reminders.",
  instagram: "DMs, comments on your posts and publishing pictures and reels.",
  messenger: "Facebook Page messages, comments and posts.",
  tiktok: "Comments and business messages, and posting videos.",
  linkedin: "Company Page posts, comments answered in public, Lead Gen Form leads and Page analytics. LinkedIn does not let apps send private messages, so the agent invites people to WhatsApp or email.",
  email: "Answer emails to a sales inbox.",
  webchat: "The chat bubble on your own website.",
  telegram: "A Telegram bot that answers like your team.",
  sms: "Text messages through Termii, for customers without data.",
};

function Field({ id, name, label, type = "text", placeholder, required, defaultValue, help }: { id: string; name: string; label: string; type?: string; placeholder?: string; required?: boolean; defaultValue?: string; help?: string }) {
  return (
    <div>
      <label className="label" htmlFor={id}>{label}</label>
      <input id={id} name={name} type={type} className="input" placeholder={placeholder} required={required} defaultValue={defaultValue} autoComplete="off" />
      {help ? <p className="mt-1 text-xs text-ink-3">{help}</p> : null}
    </div>
  );
}

function ConnectFields({ kind }: { kind: ChannelKind }) {
  const f = (n: string) => `${kind}-${n}`;
  const token = <Field id={f("token")} name="accessToken" type="password" label="Access token" placeholder="Paste the long-lived token" help="Stored locked. Leave empty when updating to keep the saved one." />;
  switch (kind) {
    case "whatsapp":
      return (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field id={f("pnid")} name="phoneNumberId" label="Phone number ID" required placeholder="1098…" />
            <Field id={f("waba")} name="wabaId" label="WhatsApp Business Account ID" placeholder="1203…" />
            <Field id={f("num")} name="displayNumber" label="Display number" placeholder="+234 803 123 4567" />
          </div>
          {token}
          <fieldset className="space-y-2">
            <legend className="label">Approved template names (used outside the 24-hour window)</legend>
            <div className="grid gap-2 sm:grid-cols-2">
              <Field id={f("t1")} name="tpl_booking_reminder" label="Booking reminder" placeholder="booking_reminder" />
              <Field id={f("t2")} name="tpl_payment_reminder" label="Payment reminder" placeholder="payment_reminder" />
              <Field id={f("t3")} name="tpl_nudge" label="Follow-up nudge" placeholder="nudge" />
              <Field id={f("t4")} name="tpl_first_contact" label="First contact (website enquiry)" placeholder="first_contact" />
            </div>
          </fieldset>
        </>
      );
    case "instagram":
      return (
        <>
          <Field id={f("id")} name="igUserId" label="Instagram user ID" required />
          {token}
          <div>
            <label className="label" htmlFor={f("login")}>Connected with</label>
            <select id={f("login")} name="login" className="input" defaultValue="instagram">
              <option value="instagram">Instagram login</option>
              <option value="facebook">Facebook login (through a Page)</option>
            </select>
          </div>
        </>
      );
    case "messenger":
      return (
        <>
          <Field id={f("id")} name="pageId" label="Page ID" required />
          <Field id={f("token")} name="accessToken" type="password" label="Page access token" help="Stored locked. Leave empty when updating to keep the saved one." />
        </>
      );
    case "tiktok":
      return (
        <>
          <a href="/api/oauth/tiktok/start" className="btn-primary w-full bg-[#111827] hover:bg-black" data-testid="tiktok-oauth">Continue with TikTok</a>
          <p className="text-xs text-ink-3">Recommended: sign in with TikTok so Seseo can post for you (tokens refresh by themselves). Or enter a TikTok for Business ID and token below for business messages (beta).</p>
          <Field id={f("id")} name="businessId" label="TikTok business ID" required />
          {token}
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label className="label" htmlFor={f("mode")}>Posting</label>
              <select id={f("mode")} name="publishMode" className="input" defaultValue="remind">
                <option value="auto">Post for me</option>
                <option value="remind">Remind me to post</option>
              </select>
            </div>
            <label className="flex items-center gap-2 self-end pb-2 text-sm">
              <input type="checkbox" name="audited" /> Our TikTok app is audited (public posts)
            </label>
          </div>
        </>
      );
    case "linkedin":
      return (
        <>
          <a href="/api/oauth/linkedin/start" className="btn-primary w-full bg-[#0a66c2] hover:bg-[#004182]" data-testid="linkedin-oauth">Continue with LinkedIn</a>
          <p className="text-xs text-ink-3">Recommended: sign in with LinkedIn and pick the company Pages you administer. Or enter an organization ID and token by hand.</p>
          <Field id={f("id")} name="organizationId" label="Organization ID" required placeholder="12345678" />
          {token}
        </>
      );
    case "email":
      return <Field id={f("addr")} name="address" type="email" label="Inbox address" required placeholder="sales@yourbusiness.com" help="We'll give you a private webhook address for your email provider." />;
    case "telegram":
      return <Field id={f("bot")} name="botToken" type="password" label="Bot token from @BotFather" placeholder="123456789:AA…" />;
    case "sms":
      return (
        <>
          <Field id={f("sid")} name="senderId" label="Sender ID" required placeholder="MyShop" help="3 to 11 letters, registered with Termii." />
          <Field id={f("key")} name="apiKey" type="password" label="Termii API key" />
        </>
      );
    case "webchat":
      return <Field id={f("name")} name="name" label="Name" placeholder="Website chat" />;
  }
}

function WebchatSettings({ ch }: { ch: Channel }) {
  const cfg = ch.config as { color?: string; greeting?: string; title?: string; allowedOrigins?: string[] };
  const snippet = `<script src="${env.appUrl}/widget.js" data-seseo="${ch.externalId}" async></script>`;
  return (
    <div className="mt-3 space-y-3 border-t border-line pt-3">
      <p className="text-sm font-semibold">Put this just before &lt;/body&gt; on every page of your website:</p>
      <Snippet code={snippet} testId="embed-snippet" />
      <ActionForm action={saveWebchat} className="space-y-3">
        <input type="hidden" name="id" value={ch.id} />
        <div className="grid gap-3 sm:grid-cols-3">
          <Field id={`wc-n-${ch.id}`} name="name" label="Name" defaultValue={ch.name} />
          <Field id={`wc-t-${ch.id}`} name="title" label="Title on the chat" defaultValue={cfg.title ?? ""} placeholder="Chat with us" />
          <div>
            <label className="label" htmlFor={`wc-c-${ch.id}`}>Colour</label>
            <input id={`wc-c-${ch.id}`} name="color" type="color" className="input h-10 p-1" defaultValue={cfg.color ?? "#1D4ED8"} />
          </div>
        </div>
        <Field id={`wc-g-${ch.id}`} name="greeting" label="Greeting" defaultValue={cfg.greeting ?? ""} placeholder="Hi! How can we help you today?" />
        <div>
          <label className="label" htmlFor={`wc-o-${ch.id}`}>Only on these websites (one per line, empty = anywhere)</label>
          <textarea id={`wc-o-${ch.id}`} name="allowedOrigins" rows={2} className="input font-mono text-xs" defaultValue={(cfg.allowedOrigins ?? []).join("\n")} placeholder="https://www.yourbusiness.com" />
        </div>
        <Submit className="btn-ghost">Save chat settings</Submit>
      </ActionForm>
    </div>
  );
}

type LiStats = Awaited<ReturnType<typeof latestLinkedInStats>>;
const fmt = (v: number | null | undefined) => new Intl.NumberFormat("en-NG").format(Number(v ?? 0));

function LinkedInDetails({ ch, stats }: { ch: Channel; stats?: LiStats }) {
  const cfg = ch.config as { vanityName?: string; sponsoredAccountIds?: string[]; leadsBlocked?: { reason?: string } | null };
  const page = stats?.pages.get(ch.id);
  return (
    <div className="mt-3 space-y-2 border-t border-line pt-3 text-xs" data-testid="linkedin-details">
      {page ? (
        <p className="flex flex-wrap gap-x-4 gap-y-1" data-testid="linkedin-stats">
          {page.followers !== null ? <span><b className="text-sm">{fmt(page.followers)}</b> followers</span> : null}
          <span><b className="text-sm">{fmt(page.impressions)}</b> impressions</span>
          <span><b className="text-sm">{fmt(page.clicks)}</b> clicks</span>
          <span className="text-ink-3">updated {page.day}</span>
        </p>
      ) : (
        <p className="text-ink-3">Page analytics arrive within a day of connecting.</p>
      )}
      <p className="text-ink-3">Comments on your Page&apos;s posts come into the inbox every 10 minutes and are answered in public as the Page, with an invitation to WhatsApp or email (LinkedIn does not allow private replies from apps).</p>
      {cfg.leadsBlocked ? <p className="rounded-lg bg-warn-soft px-2 py-1 text-warn">Lead Gen Forms: LinkedIn refused access ({cfg.leadsBlocked.reason ?? "no Lead Sync permission"}). The app needs LinkedIn&apos;s Lead Sync API.</p> : null}
      <form action={saveLinkedInLeadAccounts} className="flex flex-wrap items-end gap-2">
        <input type="hidden" name="id" value={ch.id} />
        <div className="min-w-[12rem] flex-1">
          <label className="label" htmlFor={`li-ads-${ch.id}`}>Lead forms on ad accounts (optional)</label>
          <input id={`li-ads-${ch.id}`} name="sponsoredAccountIds" className="input py-1 text-xs" placeholder="Ad account IDs, e.g. 512345678" defaultValue={(cfg.sponsoredAccountIds ?? []).join(", ")} />
        </div>
        <button className="btn-ghost px-3 py-1 text-xs">Save</button>
      </form>
    </div>
  );
}

function ConnectedRow({ ch, stats }: { ch: Channel; stats?: LiStats }) {
  const paused = ch.status === "paused";
  const cfg = ch.config as Record<string, unknown>;
  return (
    <li className="rounded-xl border border-line p-3" data-testid={`channel-${ch.id}`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2 font-semibold">
            {typeof cfg.logo === "string" && cfg.logo.startsWith("https://") ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={cfg.logo} alt="" className="h-5 w-5 rounded" />
            ) : null}
            {ch.name}
          </span>
          <span className="block text-xs break-all text-ink-3">
            {ch.externalId}
            {ch.secrets ? " · token saved ••••" : ""}
            {typeof cfg.vanityName === "string" && cfg.vanityName ? ` · linkedin.com/company/${cfg.vanityName}` : ""}
            {cfg.publishMode ? ` · posting: ${cfg.publishMode === "remind" ? "remind me" : "automatic"}` : ""}
          </span>
        </span>
        <Status s={ch.status} />
      </div>
      <p className="mt-1 text-xs text-ink-3">{ch.lastEventAt ? `Last message ${timeAgo(ch.lastEventAt)} ago` : "Nothing received yet"}</p>
      {ch.lastError ? <p className="mt-1 rounded-lg bg-bad-soft px-2 py-1 text-xs text-bad">{ch.lastError}</p> : null}
      <div className="mt-2 flex flex-wrap gap-2">
        <form action={setChannelStatus}>
          <input type="hidden" name="id" value={ch.id} />
          <input type="hidden" name="status" value={paused ? "active" : "paused"} />
          <button className="btn-ghost px-3 py-1 text-xs">{paused ? "Resume" : "Pause"}</button>
        </form>
        <details className="relative">
          <summary className="btn-ghost cursor-pointer list-none px-3 py-1 text-xs text-bad">Delete…</summary>
          <form action={deleteChannel} className="mt-2 rounded-xl bg-bad-soft p-3 text-xs text-bad">
            <input type="hidden" name="id" value={ch.id} />
            <p>This also deletes every conversation on this channel. Pause it instead if you may come back.</p>
            <button className="btn-danger mt-2 px-3 py-1 text-xs">Yes, delete it</button>
          </form>
        </details>
      </div>
      {ch.kind === "webchat" ? <WebchatSettings ch={ch} /> : null}
      {ch.kind === "linkedin" ? <LinkedInDetails ch={ch} stats={stats} /> : null}
    </li>
  );
}

export default async function ChannelsPage({ searchParams }: { searchParams: Promise<{ connected?: string; error?: string; linkedin?: string }> }) {
  const sp = await searchParams;
  const ws = await requireWorkspace("channels.manage");
  const channels = await db.select().from(schema.channels).where(eq(schema.channels.businessId, ws.business.id)).orderBy(asc(schema.channels.createdAt));
  const liPending = sp.linkedin ? await pendingLinkedIn(sp.linkedin.slice(0, 60), ws.business.id, ws.user.id) : null;
  const liStats = channels.some((c) => c.kind === "linkedin") ? await latestLinkedInStats(ws.business.id) : undefined;

  return (
    <div className="mx-auto max-w-6xl">
      <PageHeader title="Channels" subtitle="Where customers reach you. Connect each account once; the agent answers on all of them from one inbox." />
      {sp.connected ? <p role="status" className="mb-4 rounded-xl bg-ok-soft px-3 py-2 text-sm text-ok">Connected: {sp.connected === "tiktok" ? "TikTok" : sp.connected}.</p> : null}
      <section className="card mb-6 flex flex-wrap items-center gap-4 p-5" aria-label="Quick connect">
        <div className="min-w-[14rem] flex-1">
          <h2 className="font-bold">Connect in one click</h2>
          <p className="text-sm text-ink-2">Sign in and pick your accounts: Seseo saves the tokens securely and subscribes them to messages and comments. No ids to copy.</p>
        </div>
        <a href="/api/oauth/meta/start" className="btn-primary bg-[#1877F2] hover:bg-[#166fe5]" data-testid="meta-oauth">Continue with Facebook (Pages + Instagram)</a>
        <a href="/api/oauth/tiktok/start" className="btn-primary bg-[#111827] hover:bg-black">Continue with TikTok</a>
        <a href="/api/oauth/linkedin/start" className="btn-primary bg-[#0a66c2] hover:bg-[#004182]" data-testid="linkedin-oauth-quick">Continue with LinkedIn</a>
      </section>
      {sp.linkedin ? (
        <section className="card mb-6 space-y-3 p-5" aria-labelledby="li-pick-h" data-testid="linkedin-picker">
          <h2 id="li-pick-h" className="font-bold">Which LinkedIn Pages should Seseo manage?</h2>
          {liPending ? (
            <form action={connectLinkedInPages} className="space-y-3">
              <input type="hidden" name="pending" value={liPending.id} />
              <ul className="space-y-2">
                {liPending.orgs.map((o) => (
                  <li key={o.id}>
                    <label className="flex items-center gap-3 rounded-xl border border-line p-3">
                      <input type="checkbox" name="org" value={o.id} defaultChecked />
                      {o.logo?.startsWith("https://") ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={o.logo} alt="" className="h-8 w-8 rounded" />
                      ) : null}
                      <span>
                        <span className="block font-semibold">{o.name}</span>
                        <span className="block text-xs text-ink-3">{o.vanityName ? `linkedin.com/company/${o.vanityName}` : `Organization ${o.id}`}</span>
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
              <button className="btn-primary bg-[#0a66c2] hover:bg-[#004182]" data-testid="linkedin-pick-submit">Connect the ticked Pages</button>
            </form>
          ) : (
            <p className="text-sm text-ink-2">That LinkedIn sign-in has expired. Press Continue with LinkedIn again.</p>
          )}
        </section>
      ) : null}
      {sp.error ? <p role="alert" className="mb-4 rounded-xl bg-bad-soft px-3 py-2 text-sm text-bad">{sp.error.slice(0, 300)}</p> : null}

      <section className="card mb-6 space-y-3 p-5" aria-labelledby="hooks-h">
        <h2 id="hooks-h" className="font-bold">Webhook addresses for your developer apps</h2>
        <p className="text-sm text-ink-2">In your Meta app (WhatsApp, Instagram and Messenger share one), your TikTok app and your LinkedIn app, set the callback URL to:</p>
        <div className="grid gap-3 md:grid-cols-2">
          <div>
            <p className="label">Meta (WhatsApp, Instagram, Messenger)</p>
            <Snippet code={`${env.appUrl}/api/webhooks/meta`} testId="meta-webhook-url" />
          </div>
          <div>
            <p className="label">TikTok</p>
            <Snippet code={`${env.appUrl}/api/webhooks/tiktok`} />
          </div>
          <div>
            <p className="label">LinkedIn (Lead Gen Form notifications)</p>
            <Snippet code={`${env.appUrl}/api/webhooks/linkedin`} />
          </div>
        </div>
      </section>

      <div className="grid gap-4 md:grid-cols-2">
        {CHANNEL_KINDS.map((kind) => {
          const a = ADAPTERS[kind];
          const mine = channels.filter((c) => c.kind === kind);
          const can = [a.capabilities.dm && "messages", a.capabilities.comments && "comments", a.capabilities.publish && "posting", a.capabilities.templates && "templates", a.capabilities.buttons && "buttons"].filter(Boolean) as string[];
          return (
            <section key={kind} className="card p-5" aria-labelledby={`h-${kind}`} data-testid={`channel-card-${kind}`}>
              <div className="flex items-center gap-2">
                <ChannelBadge kind={kind} />
                <h2 id={`h-${kind}`} className="text-lg font-bold">{a.label}</h2>
                {mine.length ? <span className="chip ml-auto bg-ok-soft text-ok">{mine.length} connected</span> : null}
              </div>
              <p className="mt-1 text-sm text-ink-2">{BLURB[kind]}</p>
              <div className="mt-2 flex flex-wrap gap-1">
                {can.map((c) => (
                  <span key={c} className="chip bg-panel-2 text-ink-2">{c}</span>
                ))}
                <span className="chip bg-panel-2 text-ink-2">{a.windowHours ? `reply within ${a.windowHours}h of their last message` : "no reply window"}</span>
              </div>

              {mine.length ? <ul className="mt-4 space-y-2">{mine.map((ch) => <ConnectedRow key={ch.id} ch={ch} stats={liStats} />)}</ul> : null}

              <details className="mt-4" open={!mine.length && kind === "whatsapp"}>
                <summary className="cursor-pointer text-sm font-semibold text-brand">{kind === "webchat" ? "Add another website chat" : mine.length ? "Connect another or update a token" : `Connect ${a.label}`}</summary>
                <div className="mt-3">
                  <OnceForm action={connectChannel} submit={kind === "webchat" ? "Add website chat" : `Connect ${a.label}`} testId={`connect-${kind}`} onceTestId={`connect-${kind}-once`}>
                    <input type="hidden" name="kind" value={kind} />
                    <ConnectFields kind={kind} />
                  </OnceForm>
                </div>
              </details>
            </section>
          );
        })}
      </div>
    </div>
  );
}
