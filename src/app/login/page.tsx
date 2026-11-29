import Link from "next/link";
import { redirect } from "next/navigation";
import { AuthShell } from "@/components/AuthShell";
import { ActionForm, Submit } from "@/components/forms";
import { login } from "@/lib/actions/auth";
import { currentUser } from "@/lib/auth";

export const metadata = { title: "Sign in" };

export default async function Login({ searchParams }: { searchParams: Promise<{ next?: string }> }) {
  if (await currentUser()) redirect("/app");
  const { next } = await searchParams;
  return (
    <AuthShell title="Welcome back" subtitle="Sign in to your Seseo dashboard.">
      <ActionForm action={login}>
        <input type="hidden" name="next" value={next ?? "/app"} />
        <div>
          <label className="label" htmlFor="email">Email</label>
          <input className="input" id="email" name="email" type="email" autoComplete="email" required />
        </div>
        <div>
          <label className="label" htmlFor="password">Password</label>
          <input className="input" id="password" name="password" type="password" autoComplete="current-password" required />
        </div>
        <Submit className="btn-primary w-full">Sign in</Submit>
        <p className="text-sm text-ink-2">
          New to Seseo? <Link className="font-semibold text-brand" href="/signup">Start a free 30-day trial</Link>
        </p>
      </ActionForm>
    </AuthShell>
  );
}
