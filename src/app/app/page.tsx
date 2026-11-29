import { AutoRefresh } from "@/components/AutoRefresh";
import { Mascot } from "@/components/Mascot";
import { requireWorkspace } from "@/lib/auth";
import { InboxList } from "./inbox-list";

export const metadata = { title: "Inbox" };

export default async function Inbox({ searchParams }: { searchParams: Promise<{ f?: string; ch?: string; q?: string; welcome?: string; denied?: string }> }) {
  const ws = await requireWorkspace("inbox.read");
  const sp = await searchParams;
  return (
    <div className="grid h-[calc(100dvh-3rem)] gap-4 lg:grid-cols-[380px_1fr]">
      <AutoRefresh />
      <InboxList businessId={ws.business.id} userId={ws.user.id} filter={sp.f ?? "all"} channel={sp.ch} q={sp.q} />
      <section className="card hidden flex-col items-center justify-center p-10 text-center lg:flex">
        <Mascot size={120} className="seso-float" />
        <h1 className="mt-6 text-2xl font-extrabold">{sp.welcome ? `Welcome to Seseo, ${ws.user.name.split(" ")[0]}!` : "Every conversation, one inbox"}</h1>
        <p className="mt-2 max-w-md text-ink-2">
          {sp.welcome
            ? "Connect a channel, add what you sell, and your agent starts answering. The website chat is ready now."
            : "Pick a conversation to see what the agent said, take over, or hand it back."}
        </p>
        {sp.denied ? <p className="mt-4 rounded-xl bg-warn-soft px-3 py-2 text-sm text-warn">Your role does not open that page.</p> : null}
        {sp.welcome ? (
          <div className="mt-6 flex flex-wrap justify-center gap-2">
            <a className="btn-primary" href="/app/channels">Connect WhatsApp & Instagram</a>
            <a className="btn-ghost" href="/app/catalogue">Add products</a>
            <a className="btn-ghost" href="/app/agent">Train the agent</a>
          </div>
        ) : null}
      </section>
    </div>
  );
}
