import Link from "next/link";
import { AuthShell } from "@/components/AuthShell";
import { ActionForm, Submit } from "@/components/forms";
import { INDUSTRY_PACKS } from "@/lib/agent/playbook";
import { signup } from "@/lib/actions/auth";

export const metadata = { title: "Start your trial" };

export default async function Signup({ searchParams }: { searchParams: Promise<{ partner?: string }> }) {
  const { partner } = await searchParams;
  return (
    <AuthShell title="Put your sales on autopilot" subtitle="30 days free. Your agent is trained for your industry from the first minute.">
      <ActionForm action={signup}>
        <input type="hidden" name="partner" value={partner ?? ""} />
        <input type="text" name="website" tabIndex={-1} autoComplete="off" className="hidden" aria-hidden="true" />
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label className="label" htmlFor="name">Your name</label>
            <input className="input" id="name" name="name" autoComplete="name" required />
          </div>
          <div>
            <label className="label" htmlFor="phone">WhatsApp number</label>
            <input className="input" id="phone" name="phone" autoComplete="tel" placeholder="0803 000 0000" />
          </div>
        </div>
        <div>
          <label className="label" htmlFor="email">Email</label>
          <input className="input" id="email" name="email" type="email" autoComplete="email" required />
        </div>
        <div>
          <label className="label" htmlFor="password">Password</label>
          <input className="input" id="password" name="password" type="password" autoComplete="new-password" minLength={10} required />
          <p className="mt-1 text-xs text-ink-3">At least 10 characters, with letters and numbers.</p>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label className="label" htmlFor="businessName">Business name</label>
            <input className="input" id="businessName" name="businessName" required />
          </div>
          <div>
            <label className="label" htmlFor="industry">Industry</label>
            <select className="input" id="industry" name="industry" defaultValue="retail">
              {Object.entries(INDUSTRY_PACKS).map(([k, v]) => (
                <option key={k} value={k}>{v.label}</option>
              ))}
            </select>
          </div>
        </div>
        <Submit className="btn-primary w-full">Create my account</Submit>
        <p className="text-xs text-ink-3">
          By continuing you agree to the <Link className="underline" href="/terms">terms</Link> and the <Link className="underline" href="/privacy">privacy notice</Link>.
        </p>
        <p className="text-sm text-ink-2">
          Already with us? <Link className="font-semibold text-brand" href="/login">Sign in</Link>
        </p>
      </ActionForm>
    </AuthShell>
  );
}
