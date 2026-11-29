import Link from "next/link";
import { Logo, Mascot } from "./Mascot";

export function AuthShell({ title, subtitle, children }: { title: string; subtitle?: string; children: React.ReactNode }) {
  return (
    <main className="grid min-h-dvh lg:grid-cols-2">
      <section className="flex flex-col justify-center px-6 py-12 sm:px-12">
        <Link href="/" className="mb-10">
          <Logo />
        </Link>
        <div className="w-full max-w-md">
          <h1 className="text-3xl font-extrabold">{title}</h1>
          {subtitle ? <p className="mt-2 text-ink-2">{subtitle}</p> : null}
          <div className="mt-8">{children}</div>
        </div>
      </section>
      <aside className="relative hidden overflow-hidden bg-gradient-to-br from-[#1d4ed8] to-[#0b1a4a] p-12 text-white lg:flex lg:flex-col lg:justify-center">
        <Mascot size={180} mood="wave" className="seso-float" />
        <p className="mt-8 max-w-md font-display text-3xl font-bold leading-tight">Every chat answered. Every customer remembered. Every naira tracked.</p>
        <p className="mt-4 max-w-md text-blue-100">WhatsApp, Instagram, Facebook, TikTok, email and your website in one inbox, with an agent that sells while you sleep.</p>
      </aside>
    </main>
  );
}
