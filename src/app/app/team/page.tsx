import { and, asc, desc, eq, gt, isNull } from "drizzle-orm";
import { db, schema } from "@/db";
import { ActionForm, Submit } from "@/components/forms";
import { PageHeader, timeAgo } from "@/components/ui";
import { changeRole, inviteMember, removeMember, revokeInvite } from "@/lib/actions/workspace";
import { requireWorkspace } from "@/lib/auth";
import { ROLES } from "@/lib/permissions";
import { OnceForm } from "../_kit/client";

export const metadata = { title: "Team" };
export const dynamic = "force-dynamic";

const ROLE_HELP: Record<string, string> = {
  owner: "Everything, including billing",
  admin: "Everything except billing",
  manager: "Sales, catalogue, training, posts and ads drafts",
  agent: "Answers chats and takes bookings",
  viewer: "Can look, can't change",
};

export default async function TeamPage() {
  const ws = await requireWorkspace("team.manage");
  const [members, invites] = await Promise.all([
    db
      .select({ m: schema.memberships, u: { id: schema.users.id, name: schema.users.name, email: schema.users.email, lastLoginAt: schema.users.lastLoginAt } })
      .from(schema.memberships)
      .innerJoin(schema.users, eq(schema.users.id, schema.memberships.userId))
      .where(eq(schema.memberships.accountId, ws.account.id))
      .orderBy(asc(schema.users.name)),
    db
      .select()
      .from(schema.invites)
      .where(and(eq(schema.invites.accountId, ws.account.id), isNull(schema.invites.acceptedAt), gt(schema.invites.expiresAt, new Date())))
      .orderBy(desc(schema.invites.createdAt)),
  ]);
  const owners = members.filter((x) => x.m.role === "owner").length;
  const iAmOwner = ws.role === "owner";
  const roles = ROLES.filter((r) => iAmOwner || r !== "owner");

  return (
    <div className="mx-auto max-w-5xl">
      <PageHeader title="Team" subtitle={`Everyone who can sign in to ${ws.account.name}. Each person sees only what their role allows.`} />

      <div className="grid gap-6 lg:grid-cols-[1fr_340px]">
        <section className="card p-5" aria-labelledby="mem-h">
          <h2 id="mem-h" className="text-lg font-bold">Members</h2>
          <ul className="mt-3 divide-y divide-line" data-testid="member-list">
            {members.map(({ m, u }) => {
              const me = u.id === ws.user.id;
              const lastOwner = m.role === "owner" && owners <= 1;
              const locked = me || lastOwner || (m.role === "owner" && !iAmOwner);
              return (
                <li key={u.id} className="flex flex-wrap items-center gap-3 py-3">
                  <span className="min-w-0 flex-1">
                    <span className="block font-semibold">
                      {u.name}
                      {me ? <span className="chip ml-2 bg-brand-soft text-brand">you</span> : null}
                    </span>
                    <span className="block text-xs break-all text-ink-3">
                      {u.email} · {u.lastLoginAt ? `last in ${timeAgo(u.lastLoginAt)} ago` : "never signed in"}
                      {m.businessIds.length ? ` · ${m.businessIds.length} business${m.businessIds.length > 1 ? "es" : ""} only` : ""}
                    </span>
                  </span>
                  {locked ? (
                    <span className="chip bg-panel-2 text-ink-2" title={lastOwner ? "The account needs at least one owner" : undefined}>{m.role}</span>
                  ) : (
                    <ActionForm action={changeRole} className="flex items-center gap-2">
                      <input type="hidden" name="userId" value={u.id} />
                      <label className="sr-only" htmlFor={`role-${u.id}`}>Role for {u.name}</label>
                      <select id={`role-${u.id}`} name="role" className="input py-1.5" defaultValue={m.role}>
                        {roles.map((r) => (
                          <option key={r} value={r}>{r}</option>
                        ))}
                      </select>
                      <Submit className="btn-ghost px-3 py-1.5 text-xs">Change</Submit>
                    </ActionForm>
                  )}
                  {!locked ? (
                    <details>
                      <summary className="btn-ghost cursor-pointer list-none px-3 py-1.5 text-xs text-bad">Remove…</summary>
                      <ActionForm action={removeMember} className="mt-2 space-y-2 rounded-xl bg-bad-soft p-3 text-xs text-bad">
                        <input type="hidden" name="userId" value={u.id} />
                        <p>{u.name} will lose access straight away.</p>
                        <Submit className="btn-danger px-3 py-1 text-xs">Yes, remove</Submit>
                      </ActionForm>
                    </details>
                  ) : null}
                </li>
              );
            })}
          </ul>

          {invites.length ? (
            <>
              <h3 className="mt-6 font-bold">Waiting to join</h3>
              <ul className="mt-2 divide-y divide-line">
                {invites.map((i) => (
                  <li key={i.id} className="flex flex-wrap items-center gap-2 py-2 text-sm">
                    <span className="min-w-0 flex-1 break-all">
                      {i.email} <span className="text-ink-3">· {i.role} · expires {i.expiresAt.toLocaleDateString("en-NG", { day: "numeric", month: "short" })}</span>
                    </span>
                    <form action={revokeInvite}>
                      <input type="hidden" name="id" value={i.id} />
                      <button className="btn-ghost px-3 py-1 text-xs">Cancel invite</button>
                    </form>
                  </li>
                ))}
              </ul>
            </>
          ) : null}
        </section>

        <aside className="space-y-6">
          <section className="card p-5" aria-labelledby="inv-h">
            <h2 id="inv-h" className="text-lg font-bold">Invite someone</h2>
            <div className="mt-3">
              <OnceForm action={inviteMember} submit="Create invite link" testId="invite-form" onceTestId="invite-link-once">
                <div>
                  <label className="label" htmlFor="inv-email">Email</label>
                  <input id="inv-email" name="email" type="email" className="input" required placeholder="ngozi@yourbusiness.com" />
                </div>
                <div>
                  <label className="label" htmlFor="inv-role">Role</label>
                  <select id="inv-role" name="role" className="input" defaultValue="agent">
                    {roles.map((r) => (
                      <option key={r} value={r}>{r}: {ROLE_HELP[r]}</option>
                    ))}
                  </select>
                </div>
              </OnceForm>
            </div>
          </section>
          <section className="card p-5 text-sm" aria-labelledby="roles-h">
            <h2 id="roles-h" className="font-bold">Roles</h2>
            <dl className="mt-2 space-y-1.5">
              {ROLES.map((r) => (
                <div key={r}>
                  <dt className="inline font-semibold">{r}</dt> <dd className="inline text-ink-2">· {ROLE_HELP[r]}</dd>
                </div>
              ))}
            </dl>
          </section>
        </aside>
      </div>
    </div>
  );
}
