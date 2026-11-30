import Link from "next/link";
import { AutoRefresh } from "@/components/AutoRefresh";
import { Mascot } from "@/components/Mascot";
import { isNight } from "@/components/mascot-svg";
import { requireWorkspace } from "@/lib/auth";
import { onboardingStatus } from "@/lib/welcome";
import { InboxList } from "./inbox-list";

export const metadata = { title: "Inbox" };

export default async function Inbox({ searchParams }: { searchParams: Promise<{ f?: string; ch?: string; q?: string; welcome?: string; denied?: string }> }) {
  const ws = await requireWorkspace("inbox.read");
  const sp = await searchParams;
  const setup = await onboardingStatus(ws.business.id);
  const night = isNight(ws.business.timezone);
  return (
    <div className="grid h-[calc(100dvh-3rem)] gap-4 lg:grid-cols-[380px_1fr]">
      <AutoRefresh />
      <div className="flex min-h-0 flex-col gap-3">
        {setup.active ? (
          <Link href="/app/welcome" className="bg-splash flex items-center gap-3 rounded-2xl p-3 shadow-lg shadow-brand/20 transition hover:brightness-105" data-testid="setup-card">
            <span className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-white"><Mascot size={38} mood="wave" decorative /></span>
            <span className="min-w-0 flex-1">
              <span className="block text-sm font-semibold">Finish setting up · {setup.done} of {setup.total}</span>
              <span className="mt-1 block h-1.5 overflow-hidden rounded-full bg-white/25" aria-hidden>
                <span className="block h-full rounded-full bg-white" style={{ width: `${setup.percent}%` }} />
              </span>
              {setup.next ? <span className="mt-1 block truncate text-xs text-white/90">Next: {setup.next.title}</span> : null}
            </span>
            <span aria-hidden className="text-lg">→</span>
          </Link>
        ) : null}
        <div className="min-h-0 flex-1">
          <InboxList businessId={ws.business.id} userId={ws.user.id} filter={sp.f ?? "all"} channel={sp.ch} q={sp.q} />
        </div>
      </div>
      <section className="card hidden flex-col items-center justify-center p-10 text-center lg:flex" data-testid="inbox-empty">
        <Mascot size={132} mood={sp.welcome ? "wave" : night ? "sleeping" : "idle"} />
        <h1 className="mt-6 text-2xl font-extrabold">{sp.welcome ? `Welcome to Seseo, ${ws.user.name.split(" ")[0]}!` : "Every conversation, one inbox"}</h1>
        <p className="mt-2 max-w-md text-ink-2">
          {sp.welcome
            ? "Connect a channel, add what you sell, and your agent starts answering. The website chat is ready now."
            : night
              ? "It's late. Seso keeps answering customers while you rest; anything that needs you will be waiting here."
              : "Pick a conversation to see what the agent said, take over, or hand it back. New messages appear here the moment they arrive."}
        </p>
        {sp.denied ? <p className="mt-4 rounded-xl bg-warn-soft px-3 py-2 text-sm text-warn">Your role does not open that page.</p> : null}
        {sp.welcome || setup.active ? (
          <div className="mt-6 flex flex-wrap justify-center gap-2">
            <Link className="btn-primary" href="/app/welcome">Continue setup</Link>
            <Link className="btn-ghost" href="/app/channels">Connect WhatsApp & Instagram</Link>
            <Link className="btn-ghost" href="/app/agent">Try the agent</Link>
          </div>
        ) : null}
      </section>
    </div>
  );
}
