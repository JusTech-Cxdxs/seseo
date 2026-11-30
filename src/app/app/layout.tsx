import { and, eq, sql } from "drizzle-orm";
import { db, schema } from "@/db";
import { PwaClient } from "@/components/pwa/PwaClient";
import { RealtimeProvider } from "@/components/realtime/RealtimeProvider";
import { Sidebar, type NavItem } from "@/components/Sidebar";
import { logout, switchBusiness } from "@/lib/actions/auth";
import { requireWorkspace } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { vapidConfig } from "@/lib/push";
import { onboardingStatus } from "@/lib/welcome";

export const dynamic = "force-dynamic";

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const ws = await requireWorkspace();
  const [counts] = await db
    .select({
      human: sql<number>`count(*) filter (where ${schema.conversations.status} in ('needs_human','awaiting_approval'))::int`,
      unread: sql<number>`coalesce(sum(${schema.conversations.unread}) filter (where ${schema.conversations.status} <> 'closed'),0)::int`,
    })
    .from(schema.conversations)
    .where(eq(schema.conversations.businessId, ws.business.id));
  const [reviews] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.payments)
    .where(and(eq(schema.payments.businessId, ws.business.id), eq(schema.payments.status, "pending_review")));
  const r = ws.role;
  const setup = await onboardingStatus(ws.business.id);
  const items: NavItem[] = [
    ...(setup.active ? [{ href: "/app/welcome", label: "Get started", icon: "🚀", badge: setup.total - setup.done }] : []),
    { href: "/app", label: "Inbox", icon: "💬", badge: counts?.human || undefined },
    ...(can(r, "brief.read") ? [{ href: "/app/brief", label: "Money brief", icon: "☀️" }] : []),
    ...(can(r, "brief.read") ? [{ href: "/app/performance", label: "Performance", icon: "📊" }] : []),
    { href: "/app/customers", label: "Customers", icon: "👥" },
    { href: "/app/sales", label: "Orders & payments", icon: "💳", badge: reviews?.n || undefined },
    { href: "/app/bookings", label: "Bookings", icon: "📅" },
    { href: "/app/follow-ups", label: "Follow-ups", icon: "⏰" },
    { href: "/app/content", label: "Posts & schedule", icon: "📲" },
    ...(can(r, "ads.edit") ? [{ href: "/app/broadcasts", label: "Broadcasts", icon: "📢" }] : []),
    { href: "/app/ads", label: "Ads", icon: "📣" },
    { href: "/app/catalogue", label: "Catalogue", icon: "🏷️" },
    ...(can(r, "agent.train") ? [{ href: "/app/agent", label: "Train the agent", icon: "🤖" }] : []),
    ...(can(r, "channels.manage") ? [{ href: "/app/channels", label: "Channels", icon: "🔌" }] : []),
    ...(can(r, "integrations.manage") ? [{ href: "/app/integrations", label: "Integrations & API", icon: "🧩" }] : []),
    ...(can(r, "team.manage") ? [{ href: "/app/team", label: "Team", icon: "🧑‍💼" }] : []),
    ...(can(r, "business.manage") ? [{ href: "/app/settings", label: "Settings", icon: "⚙️" }] : []),
    ...(can(r, "billing.manage") ? [{ href: "/app/billing", label: "Billing", icon: "🧾" }] : []),
    { href: "/app/notifications", label: "Phone alerts", icon: "🔔" },
  ];
  // Platform billing: trial, pilot, overdue, read-only and reply-limit banners for everyone in the account.
  const { access, banner } = await import("@/lib/billing/core");
  const note = banner(await access(ws.account.id));
  const switcher = (
    <form action={switchBusiness} className="flex gap-2">
      <label htmlFor="biz" className="sr-only">Business</label>
      <select id="biz" name="businessId" defaultValue={ws.business.id} className="input py-1.5 font-semibold">
        {ws.businesses.map((b) => (
          <option key={b.id} value={b.id}>{b.name}</option>
        ))}
      </select>
      <button className="btn-ghost px-3 py-1.5" type="submit" title="Switch business">↻</button>
    </form>
  );
  const footer = (
    <div className="flex items-center justify-between gap-2 text-sm">
      <div className="min-w-0">
        <p className="truncate font-semibold">{ws.user.name}</p>
        <p className="truncate text-xs text-ink-3">{ws.role} · {ws.account.plan}</p>
      </div>
      <form action={logout}>
        <button className="btn-ghost px-3 py-1.5 text-xs" type="submit">Sign out</button>
      </form>
    </div>
  );
  return (
    // Keyed by business: switching business opens a fresh live stream for the new one.
    <RealtimeProvider key={ws.business.id}>
      <div className="lg:flex">
        <Sidebar items={items} switcher={switcher} footer={footer} />
        <main className="min-w-0 flex-1 px-4 py-6 sm:px-8">
          {note ? (
            <div role="status" data-testid="billing-banner" className={`mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl px-4 py-2.5 text-sm print:hidden ${note.tone === "bad" ? "bg-bad-soft text-bad" : note.tone === "warn" ? "bg-warn-soft text-warn" : "bg-brand-soft text-brand"}`}>
              <span>{note.text}</span>
              {can(r, "billing.manage") ? <a href="/app/billing" className="font-semibold underline">Billing</a> : null}
            </div>
          ) : null}
          {children}
        </main>
      </div>
      <PwaClient vapidKey={vapidConfig()?.publicKey} />
    </RealtimeProvider>
  );
}
