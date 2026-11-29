import { Mascot } from "@/components/Mascot";
import { SiteFooter, SiteHeader } from "@/components/SiteChrome";
import { ActionForm, Submit } from "@/components/forms";
import { applyAsPartner } from "@/lib/actions/partners";

export const metadata = { title: "Partner programme" };

export default function Partners() {
  return (
    <>
      <SiteHeader />
      <main className="mx-auto max-w-6xl px-4 py-16">
        <div className="grid items-center gap-10 md:grid-cols-2">
          <div>
            <p className="chip bg-ai-soft text-ai">Partner programme</p>
            <h1 className="mt-4 text-4xl font-extrabold sm:text-5xl">Sell an AI sales team under your own name</h1>
            <p className="mt-4 text-lg text-ink-2">Social media managers, agencies, consultants and developers: get a white-label page with your logo and colours in minutes, set your own markup on top of our price, and earn 20% commission on every business you bring. You keep your markup too.</p>
            <ul className="mt-6 space-y-2 text-ink-2">
              <li>✓ Your page at seseo.app/p/your-brand, with your logo, colours and WhatsApp</li>
              <li>✓ Leads land in your partner dashboard; track demo → won</li>
              <li>✓ Up to ₦1,000,000 commission per enterprise deal</li>
              <li>✓ We handle onboarding, training and support</li>
            </ul>
          </div>
          <div className="card p-6" id="contact">
            <Mascot size={70} mood="wave" />
            <h2 className="mt-2 text-xl font-bold">Apply in one minute</h2>
            <ActionForm action={applyAsPartner} className="mt-4 space-y-3">
              <div><label className="label" htmlFor="pn">Your name</label><input className="input" id="pn" name="name" required /></div>
              <div><label className="label" htmlFor="pb">Brand name for your page</label><input className="input" id="pb" name="brand" required /></div>
              <div className="grid gap-3 sm:grid-cols-2">
                <div><label className="label" htmlFor="pe">Email</label><input className="input" id="pe" type="email" name="email" required /></div>
                <div><label className="label" htmlFor="pp">Phone</label><input className="input" id="pp" name="phone" /></div>
              </div>
              <div><label className="label" htmlFor="pw">Password</label><input className="input" id="pw" name="password" type="password" minLength={10} /><p className="mt-1 text-xs text-ink-3">Not needed if you are already signed in.</p></div>
              <Submit className="btn-primary w-full">Create my partner page</Submit>
            </ActionForm>
          </div>
        </div>
      </main>
      <SiteFooter />
    </>
  );
}
