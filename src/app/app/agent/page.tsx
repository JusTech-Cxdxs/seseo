import { and, asc, desc, eq } from "drizzle-orm";
import { Mascot } from "@/components/Mascot";
import { ThinkingSeso } from "@/components/ThinkingSeso";
import { db, schema } from "@/db";
import { ActionForm, Submit } from "@/components/forms";
import { PageHeader, timeAgo } from "@/components/ui";
import { approveLearned, deleteKnowledge, playgroundReset, playgroundSend, rejectLearned, saveKnowledge, savePlaybook, toggleAgent } from "@/lib/actions/workspace";
import { INDUSTRY_PACKS, readPlaybook } from "@/lib/agent/playbook";
import { requireWorkspace } from "@/lib/auth";

export const metadata = { title: "Train the agent" };
export const dynamic = "force-dynamic";

const COMMENT_STYLES: Array<[string, string]> = [
  ["reply_and_dm", "Short public reply, then continue in DM"],
  ["dm_only", "Only send a private message"],
  ["reply_only", "Only reply in public"],
  ["off", "Don't answer comments"],
];

export default async function AgentPage() {
  const ws = await requireWorkspace("agent.train");
  const biz = ws.business;
  const pb = readPlaybook(biz.playbook);
  const [knowledge, learned, ident] = await Promise.all([
    db.select().from(schema.knowledge).where(and(eq(schema.knowledge.businessId, biz.id), eq(schema.knowledge.approved, true))).orderBy(desc(schema.knowledge.createdAt)).limit(200),
    db.select().from(schema.knowledge).where(and(eq(schema.knowledge.businessId, biz.id), eq(schema.knowledge.origin, "learned"), eq(schema.knowledge.approved, false))).orderBy(desc(schema.knowledge.createdAt)).limit(50),
    db
      .select({ contactId: schema.contactIdentities.contactId })
      .from(schema.contactIdentities)
      .where(and(eq(schema.contactIdentities.businessId, biz.id), eq(schema.contactIdentities.channelKind, "webchat"), eq(schema.contactIdentities.handle, `playground-${ws.user.id}`)))
      .limit(1),
  ]);
  const [conv] = ident[0]
    ? await db.select().from(schema.conversations).where(and(eq(schema.conversations.businessId, biz.id), eq(schema.conversations.contactId, ident[0].contactId))).orderBy(desc(schema.conversations.lastMessageAt)).limit(1)
    : [];
  const thread = conv ? await db.select().from(schema.messages).where(eq(schema.messages.conversationId, conv.id)).orderBy(asc(schema.messages.createdAt)).limit(100) : [];
  const pack = INDUSTRY_PACKS[biz.industry];

  return (
    <div className="mx-auto max-w-6xl">
      <PageHeader
        title="Train the agent"
        subtitle={`Tell ${pb.agentName} how to sell for ${biz.name}. It never goes beyond these rules: discounts, payment methods and when to call a person.`}
        actions={
          <form action={toggleAgent} className="flex items-center gap-3" data-testid="agent-switch">
            <input type="hidden" name="enabled" value={biz.agentEnabled ? "0" : "1"} />
            <span className={`chip ${biz.agentEnabled ? "bg-ok-soft text-ok" : "bg-warn-soft text-warn"}`} role="status">
              {biz.agentEnabled ? "Agent is ON" : "Agent is OFF: every chat waits for a person"}
            </span>
            <button className={biz.agentEnabled ? "btn-ghost" : "btn-primary"} aria-pressed={biz.agentEnabled}>
              {biz.agentEnabled ? "Switch off" : "Switch on"}
            </button>
          </form>
        }
      />

      <div className="grid gap-6 lg:grid-cols-[1fr_380px]">
        <section className="card p-5" aria-labelledby="pb-h">
          <h2 id="pb-h" className="text-lg font-bold">How the agent sells</h2>
          <ActionForm action={savePlaybook} className="mt-4 space-y-5">
            <div data-testid="playbook-form" className="space-y-5">
              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label className="label" htmlFor="agentName">Agent&apos;s name</label>
                  <input id="agentName" name="agentName" className="input" defaultValue={pb.agentName} maxLength={40} />
                </div>
                <div>
                  <label className="label" htmlFor="language">Language</label>
                  <select id="language" name="language" className="input" defaultValue={pb.language}>
                    <option value="match">Answer in the customer&apos;s language (English, Pidgin, Yoruba, Hausa, Igbo, French)</option>
                    <option value="en">Always English</option>
                  </select>
                </div>
              </div>
              <div>
                <label className="label" htmlFor="voice">Voice</label>
                <textarea id="voice" name="voice" rows={2} className="input" defaultValue={pb.voice} maxLength={400} />
              </div>
              <div>
                <label className="label" htmlFor="rules">Rules (one per line)</label>
                <textarea id="rules" name="rules" rows={6} className="input" defaultValue={pb.rules.join("\n")} placeholder={pack?.rules[0] ?? "Confirm size and colour before creating the order."} />
              </div>

              <div className="grid gap-4 sm:grid-cols-3">
                <div>
                  <label className="label" htmlFor="maxDiscountPercent">Largest discount (%)</label>
                  <input id="maxDiscountPercent" name="maxDiscountPercent" type="number" min={0} max={50} step="0.5" className="input" defaultValue={pb.maxDiscountPercent} />
                </div>
                <div>
                  <label className="label" htmlFor="approvalAbove">Ask a person above (₦)</label>
                  <input id="approvalAbove" name="approvalAbove" inputMode="decimal" className="input" defaultValue={pb.approvalAbove ? String(pb.approvalAbove / 100) : ""} placeholder="No limit" />
                </div>
                <div>
                  <label className="label" htmlFor="nudgeAfterHours">Follow up quiet chats after (hours)</label>
                  <input id="nudgeAfterHours" name="nudgeAfterHours" type="number" min={0} max={240} className="input" defaultValue={pb.nudgeAfterHours} />
                </div>
              </div>
              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label className="label" htmlFor="replyMode">Before the agent replies</label>
                  <select id="replyMode" name="replyMode" className="input" defaultValue={pb.replyMode} data-testid="reply-mode">
                    <option value="auto">Send at once</option>
                    <option value="approve_sales">A person approves orders, payment links and bookings</option>
                    <option value="approve_all">A person approves every reply</option>
                  </select>
                  <p className="mt-1 text-xs text-ink-3">Approving everything is a good start for the first weeks; drafts wait in the inbox under &ldquo;To approve&rdquo;.</p>
                </div>
                <div>
                  <label className="label" htmlFor="escalateAfterMinutes">Tell me when a customer waits for a person (minutes)</label>
                  <input id="escalateAfterMinutes" name="escalateAfterMinutes" type="number" min={0} max={1440} className="input" defaultValue={pb.escalateAfterMinutes} />
                </div>
              </div>
              <div>
                <label className="label" htmlFor="handoffKeywords">Words that call a person (comma separated)</label>
                <input id="handoffKeywords" name="handoffKeywords" className="input" defaultValue={pb.handoffKeywords.join(", ")} placeholder="manager, refund, complaint, fleet" />
              </div>

              <fieldset className="space-y-3 rounded-xl border border-line p-4">
                <legend className="px-1 text-sm font-bold">Payments</legend>
                <div className="flex flex-wrap gap-4 text-sm">
                  {(
                    [
                      ["paystack", "Paystack link"],
                      ["flutterwave", "Flutterwave link"],
                      ["transfer", "Bank transfer"],
                    ] as const
                  ).map(([v, l]) => (
                    <label key={v} className="flex items-center gap-2">
                      <input type="checkbox" name="providers" value={v} defaultChecked={pb.payments.providers.includes(v)} /> {l}
                    </label>
                  ))}
                </div>
                <div className="grid gap-3 sm:grid-cols-3">
                  <div>
                    <label className="label" htmlFor="bankName">Bank</label>
                    <input id="bankName" name="bankName" className="input" defaultValue={pb.payments.bank.bank ?? ""} />
                  </div>
                  <div>
                    <label className="label" htmlFor="accountNumber">Account number</label>
                    <input id="accountNumber" name="accountNumber" inputMode="numeric" className="input" defaultValue={pb.payments.bank.accountNumber ?? ""} />
                  </div>
                  <div>
                    <label className="label" htmlFor="accountName">Account name</label>
                    <input id="accountName" name="accountName" className="input" defaultValue={pb.payments.bank.accountName ?? ""} />
                  </div>
                </div>
                <div className="flex flex-wrap items-end gap-4">
                  <label className="flex items-center gap-2 text-sm">
                    <input type="checkbox" name="allowInstalments" defaultChecked={pb.payments.allowInstalments} /> Allow instalments
                  </label>
                  <div>
                    <label className="label" htmlFor="minDepositPercent">Smallest deposit (%)</label>
                    <input id="minDepositPercent" name="minDepositPercent" type="number" min={0} max={100} className="input w-32" defaultValue={pb.payments.minDepositPercent} />
                  </div>
                </div>
                <p className="text-xs text-ink-3">Transfers are always confirmed by a person; the agent never marks money as received.</p>
              </fieldset>

              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label className="label" htmlFor="commentStyle">Comments on your posts</label>
                  <select id="commentStyle" name="commentStyle" className="input" defaultValue={pb.commentStyle}>
                    {COMMENT_STYLES.map(([v, l]) => (
                      <option key={v} value={v}>{l}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="label" htmlFor="businessHours">Business hours</label>
                  <input id="businessHours" name="businessHours" className="input" defaultValue={pb.businessHours} />
                </div>
                <div>
                  <label className="label" htmlFor="address">Address</label>
                  <input id="address" name="address" className="input" defaultValue={pb.address} />
                </div>
                <div>
                  <label className="label" htmlFor="website">Website</label>
                  <input id="website" name="website" className="input" defaultValue={pb.website} placeholder="https://" />
                </div>
                <div>
                  <label className="label" htmlFor="signature">Sign-off</label>
                  <input id="signature" name="signature" className="input" defaultValue={pb.signature} placeholder={`${pb.agentName} from ${biz.name}`} />
                </div>
                <label className="flex items-center gap-2 self-end pb-2 text-sm">
                  <input type="checkbox" name="birthdayGreetings" defaultChecked={pb.birthdayGreetings} /> Send birthday greetings
                </label>
              </div>
            </div>
            <Submit>Save training</Submit>
          </ActionForm>
        </section>

        <section className="card flex flex-col p-5 lg:sticky lg:top-4 lg:max-h-[calc(100dvh-2rem)]" aria-labelledby="pg-h">
          <div className="flex items-center justify-between gap-2">
            <h2 id="pg-h" className="flex items-center gap-2 text-lg font-bold"><Mascot size={32} mood="wave" decorative /> Try your agent</h2>
            {thread.length ? (
              <form action={playgroundReset}>
                <button className="btn-ghost px-3 py-1 text-xs">Start over</button>
              </form>
            ) : null}
          </div>
          <p className="mt-1 text-xs text-ink-3">Write as a customer would. It answers with your real catalogue and rules. Nothing is sent to anyone.</p>
          <ol className="mt-3 min-h-40 flex-1 space-y-2 overflow-y-auto rounded-xl bg-panel-2 p-3" data-testid="playground-thread" aria-live="polite">
            {thread.length ? (
              thread.map((m) => {
                const out = m.direction === "out";
                const meta = m.meta as { tools?: Array<{ name: string }>; buttons?: Array<{ title: string }> };
                return (
                  <li key={m.id} className={`flex ${out ? "justify-start" : "justify-end"}`}>
                    <div className={`max-w-[85%] rounded-2xl px-3 py-2 text-sm ${out ? (m.author === "ai" ? "bg-ai-soft" : "bg-panel") : "bg-brand text-white"}`}>
                      <p className="mb-0.5 text-[10px] font-semibold opacity-70">{out ? (m.author === "ai" ? `🤖 ${pb.agentName}` : m.author === "human" ? "🧑 Team" : "⚙️ Seseo") : "You (test customer)"} · {timeAgo(m.createdAt)}</p>
                      <p className="whitespace-pre-wrap break-words">{m.body}</p>
                      {meta.buttons?.length ? (
                        <div className="mt-1 flex flex-wrap gap-1">
                          {meta.buttons.map((b, i) => (
                            <span key={i} className="chip bg-panel text-brand ring-1 ring-line">{b.title}</span>
                          ))}
                        </div>
                      ) : null}
                      {meta.tools?.length ? <p className="mt-1 text-[10px] opacity-70">used: {meta.tools.map((t) => t.name.replace(/_/g, " ")).join(", ")}</p> : null}
                    </div>
                  </li>
                );
              })
            ) : (
              <li className="py-8 text-center text-sm text-ink-3">Try “How much is it?” or “Can I pay small small?”</li>
            )}
          </ol>
          {conv?.mode === "human" || conv?.status === "needs_human" ? (
            <p className="mt-2 rounded-xl bg-warn-soft px-3 py-2 text-xs text-warn">The agent handed this test chat to a person{conv.handoffReason ? `: ${conv.handoffReason}` : ""}. Your next message hands it back.</p>
          ) : null}
          <ActionForm action={playgroundSend} className="mt-3 space-y-2" resetOnOk>
            <label htmlFor="pg-text" className="sr-only">Message as a test customer</label>
            <textarea id="pg-text" name="text" rows={2} className="input resize-none" placeholder="Hello, do you have the white one?" data-testid="playground-input" />
            <ThinkingSeso name={pb.agentName} />
            <Submit className="btn-primary w-full" pending="The agent is thinking…">Send as test customer</Submit>
          </ActionForm>
        </section>
      </div>

      {learned.length ? (
        <section className="card mt-6 p-5" aria-labelledby="learned-h" data-testid="learned-answers">
          <h2 id="learned-h" className="text-lg font-bold">Learned answers waiting for approval</h2>
          <p className="mt-1 text-sm text-ink-2">Answers your team gave in real chats. Approve them and the agent can use them too.</p>
          <ul className="mt-4 space-y-4">
            {learned.map((k) => (
              <li key={k.id} className="rounded-xl border border-line p-4">
                <form action={approveLearned} className="space-y-2">
                  <input type="hidden" name="id" value={k.id} />
                  <label className="label" htmlFor={`lt-${k.id}`}>Question or title</label>
                  <input id={`lt-${k.id}`} name="title" className="input" defaultValue={k.title} />
                  <label className="label" htmlFor={`lb-${k.id}`}>Answer</label>
                  <textarea id={`lb-${k.id}`} name="body" rows={3} className="input" defaultValue={k.body} />
                  <div className="flex gap-2">
                    <button className="btn-primary">Approve</button>
                    <button className="btn-ghost" formAction={rejectLearned}>Reject</button>
                  </div>
                </form>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="card mt-6 p-5" aria-labelledby="kn-h">
        <h2 id="kn-h" className="text-lg font-bold">What the agent knows</h2>
        <p className="mt-1 text-sm text-ink-2">FAQs, delivery areas, policies, warranty, opening hours: anything it may quote word for word.</p>
        <div className="mt-4 grid gap-6 lg:grid-cols-[340px_1fr]">
          <ActionForm action={saveKnowledge} className="space-y-3" resetOnOk>
            <div>
              <label className="label" htmlFor="kn-title">Title</label>
              <input id="kn-title" name="title" className="input" placeholder="Delivery to Abuja" />
            </div>
            <div>
              <label className="label" htmlFor="kn-body">Answer</label>
              <textarea id="kn-body" name="body" rows={4} className="input" placeholder="We deliver to Abuja in 2 to 3 days for ₦5,000." />
            </div>
            <div>
              <label className="label" htmlFor="kn-tags">Tags (optional)</label>
              <input id="kn-tags" name="tags" className="input" placeholder="delivery, abuja" />
            </div>
            <Submit>Add answer</Submit>
          </ActionForm>
          <ul className="space-y-3" data-testid="knowledge-list">
            {knowledge.length ? (
              knowledge.map((k) => (
                <li key={k.id} className="rounded-xl border border-line">
                  <details>
                    <summary className="flex cursor-pointer items-center justify-between gap-2 p-3">
                      <span className="min-w-0">
                        <span className="font-semibold">{k.title}</span>
                        {k.origin === "learned" ? <span className="chip ml-2 bg-ai-soft text-ai">learned</span> : null}
                        <span className="mt-0.5 block truncate text-sm text-ink-2">{k.body}</span>
                      </span>
                      <span className="text-xs text-brand">Edit</span>
                    </summary>
                    <div className="border-t border-line p-3">
                      <ActionForm action={saveKnowledge} className="space-y-2">
                        <input type="hidden" name="id" value={k.id} />
                        <label className="label" htmlFor={`kt-${k.id}`}>Title</label>
                        <input id={`kt-${k.id}`} name="title" className="input" defaultValue={k.title} />
                        <label className="label" htmlFor={`kb-${k.id}`}>Answer</label>
                        <textarea id={`kb-${k.id}`} name="body" rows={4} className="input" defaultValue={k.body} />
                        <label className="label" htmlFor={`kg-${k.id}`}>Tags</label>
                        <input id={`kg-${k.id}`} name="tags" className="input" defaultValue={k.tags.join(", ")} />
                        <div className="flex gap-2">
                          <Submit className="btn-primary">Save</Submit>
                          <button className="btn-danger" formAction={deleteKnowledge}>Delete</button>
                        </div>
                      </ActionForm>
                    </div>
                  </details>
                </li>
              ))
            ) : (
              <li className="text-sm text-ink-3">Nothing yet. Add your most common questions first.</li>
            )}
          </ul>
        </div>
      </section>
    </div>
  );
}
