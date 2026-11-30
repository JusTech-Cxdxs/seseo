import Link from "next/link";
import { Mascot } from "@/components/Mascot";
import { closeGuide, reopenGuide, toggleStep } from "@/lib/actions/welcome";
import { requireWorkspace } from "@/lib/auth";
import { can } from "@/lib/permissions";
import { onboardingStatus } from "@/lib/welcome";

export const metadata = { title: "Get started" };

function Ring({ percent }: { percent: number }) {
  const r = 34;
  const c = 2 * Math.PI * r;
  return (
    <svg width="88" height="88" viewBox="0 0 88 88" aria-hidden className="shrink-0">
      <circle cx="44" cy="44" r={r} fill="none" stroke="rgba(255,255,255,.25)" strokeWidth="8" />
      <circle cx="44" cy="44" r={r} fill="none" stroke="#fff" strokeWidth="8" strokeLinecap="round" strokeDasharray={`${(percent / 100) * c} ${c}`} transform="rotate(-90 44 44)" />
      <text x="44" y="50" textAnchor="middle" fill="#fff" fontSize="18" fontWeight="800">{percent}%</text>
    </svg>
  );
}

export default async function Welcome() {
  const ws = await requireWorkspace("inbox.read");
  const s = await onboardingStatus(ws.business.id);
  const canEdit = can(ws.role, "agent.train");
  const first = ws.user.name.split(" ")[0];
  return (
    <div className="mx-auto max-w-4xl space-y-6">
      <header className="bg-splash relative overflow-hidden rounded-3xl p-6 sm:p-8" data-testid="welcome-hero">
        <div aria-hidden className="absolute -top-16 -right-10 h-56 w-56 rounded-full bg-sky/30 blur-2xl" />
        <div className="relative flex flex-col gap-6 sm:flex-row sm:items-center">
          <Mascot size={128} mood={s.complete ? "celebrate" : "wave"} className="mx-auto sm:mx-0" />
          <div className="flex-1">
            <h1 className="text-2xl font-extrabold sm:text-3xl">{s.complete ? `You're all set, ${first}!` : `Welcome, ${first}! Let's get ${ws.business.name} selling.`}</h1>
            <p className="mt-2 max-w-xl text-white/90">
              {s.complete
                ? "Seso is answering customers, selling and sending your money brief. You can come back to this list any time."
                : "A few steps and your agent answers every chat, day and night. The website chat already works. Steps tick themselves as you go."}
            </p>
          </div>
          <div className="flex items-center gap-3 self-start sm:self-center" aria-label={`${s.done} of ${s.total} steps done`}>
            <Ring percent={s.percent} />
            <p className="text-sm font-semibold text-white/90">{s.done} of {s.total}<br />done</p>
          </div>
        </div>
      </header>

      <ol className="space-y-3" data-testid="welcome-steps">
        {s.steps.map((step, i) => {
          const isNext = s.next?.key === step.key;
          return (
            <li key={step.key} data-step={step.key} data-done={step.done ? "1" : "0"} className={`card flex flex-col gap-3 p-4 sm:flex-row sm:items-center ${isNext ? "ring-2 ring-brand" : ""}`}>
              <span aria-hidden className={`grid h-9 w-9 shrink-0 place-items-center rounded-full text-sm font-bold ${step.done ? "bg-ok text-white" : isNext ? "bg-brand text-white" : "bg-panel-2 text-ink-2"}`}>
                {step.done ? "✓" : i + 1}
              </span>
              <div className="min-w-0 flex-1">
                <h2 className={`font-semibold ${step.done ? "text-ink-2 line-through decoration-ink-3/50" : ""}`}>
                  {step.title}
                  <span className="sr-only">{step.done ? " (done)" : " (to do)"}</span>
                </h2>
                <p className="text-sm text-ink-2">{step.why}</p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {step.key === "channels" && !step.done ? (
                  <a href="/api/oauth/meta/start" className="btn-primary bg-[#1877F2] hover:bg-[#166fe5]">Continue with Facebook</a>
                ) : null}
                <Link href={step.href} className={step.done || step.key === "channels" ? "btn-ghost" : "btn-primary"}>
                  {step.key === "channels" && !step.done ? "All channels" : step.cta}
                </Link>
                {canEdit && !step.auto ? (
                  <form action={toggleStep}>
                    <input type="hidden" name="step" value={step.key} />
                    <input type="hidden" name="done" value={step.done ? "0" : "1"} />
                    <button className="btn-ghost px-3 text-xs" data-testid={`mark-${step.key}`}>{step.done ? "Undo" : "Mark done"}</button>
                  </form>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>

      {canEdit ? (
        <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-ink-2">
          <p>Progress is saved for {ws.business.name}. Each business has its own list.</p>
          {s.dismissed ? (
            <form action={reopenGuide}><button className="btn-ghost">Show this guide in the inbox again</button></form>
          ) : (
            <form action={closeGuide}><button className="btn-ghost" data-testid="close-guide">{s.complete ? "Done, close the guide" : "Close the guide, I'll explore myself"}</button></form>
          )}
        </div>
      ) : null}
    </div>
  );
}
