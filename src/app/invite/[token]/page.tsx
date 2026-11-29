import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import Link from "next/link";
import { db, schema } from "@/db";
import { AuthShell } from "@/components/AuthShell";
import { ActionForm, Submit } from "@/components/forms";
import { acceptInvite } from "@/lib/actions/workspace";
import { findUserByEmail } from "@/lib/auth";

export const metadata = { title: "Join your team", robots: { index: false, follow: false } };
export const dynamic = "force-dynamic";

export default async function InvitePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const hash = createHash("sha256").update(token).digest("hex");
  const [inv] = await db
    .select({ i: schema.invites, accountName: schema.accounts.name })
    .from(schema.invites)
    .innerJoin(schema.accounts, eq(schema.accounts.id, schema.invites.accountId))
    .where(eq(schema.invites.tokenHash, hash));

  if (!inv || inv.i.acceptedAt || inv.i.expiresAt < new Date()) {
    return (
      <AuthShell title="This invite can't be used" subtitle={!inv ? "The link is not valid." : inv.i.acceptedAt ? "It has already been used." : "It has expired."}>
        <p className="text-sm text-ink-2" data-testid="invite-invalid">
          Ask the person who invited you for a new link. Already joined? <Link href="/login" className="font-semibold text-brand">Sign in</Link>
        </p>
      </AuthShell>
    );
  }
  const existing = await findUserByEmail(inv.i.email);
  const role = inv.i.role === "agent" ? "sales agent" : inv.i.role;
  const roleLabel = `${/^[aeiou]/.test(role) ? "an" : "a"} ${role}`;

  return (
    <AuthShell title={`Join ${inv.accountName}`} subtitle={`You've been invited as ${roleLabel} on Seseo.`}>
      <ActionForm action={acceptInvite}>
        <input type="hidden" name="token" value={token} />
        <div data-testid="invite-accept" className="space-y-4">
          <div>
            <label className="label" htmlFor="email">Email</label>
            <input id="email" className="input" value={inv.i.email} readOnly aria-readonly />
          </div>
          {existing ? (
            <p className="text-sm text-ink-2">You already have a Seseo account. Type its password to join.</p>
          ) : (
            <div>
              <label className="label" htmlFor="name">Your name</label>
              <input id="name" name="name" className="input" autoComplete="name" required minLength={2} maxLength={120} />
            </div>
          )}
          <div>
            <label className="label" htmlFor="password">{existing ? "Password" : "Choose a password"}</label>
            <input id="password" name="password" type="password" className="input" autoComplete={existing ? "current-password" : "new-password"} required minLength={existing ? 1 : 10} />
            {existing ? null : <p className="mt-1 text-xs text-ink-3">At least 10 characters, with letters and numbers.</p>}
          </div>
        </div>
        <Submit className="btn-primary w-full">Join the team</Submit>
      </ActionForm>
    </AuthShell>
  );
}
