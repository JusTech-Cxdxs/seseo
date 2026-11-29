import Link from "next/link";
import { Logo } from "./Mascot";

export function SiteHeader() {
  return (
    <header className="sticky top-0 z-30 border-b border-line/60 bg-bg/85 backdrop-blur">
      <div className="mx-auto flex max-w-6xl items-center justify-between px-4 py-3">
        <Link href="/" aria-label="Seseo home"><Logo /></Link>
        <nav className="hidden gap-6 text-sm font-medium text-ink-2 md:flex" aria-label="Site">
          <Link href="/#features" className="hover:text-ink">Features</Link>
          <Link href="/#how" className="hover:text-ink">How it works</Link>
          <Link href="/#pricing" className="hover:text-ink">Pricing</Link>
          <Link href="/partners" className="hover:text-ink">Partners</Link>
          <Link href="/developers" className="hover:text-ink">Developers</Link>
        </nav>
        <div className="flex gap-2">
          <Link href="/login" className="btn-ghost">Sign in</Link>
          <Link href="/signup" className="btn-primary">Start free</Link>
        </div>
      </div>
    </header>
  );
}

export function SiteFooter() {
  return (
    <footer className="mt-24 border-t border-line">
      <div className="mx-auto grid max-w-6xl gap-8 px-4 py-10 text-sm text-ink-2 sm:grid-cols-4">
        <div>
          <Logo />
          <p className="mt-3">The AI sales team that never sleeps. Built in Nigeria for businesses everywhere.</p>
        </div>
        <div>
          <p className="font-semibold text-ink">Product</p>
          <ul className="mt-2 space-y-1"><li><Link href="/#features">Features</Link></li><li><Link href="/#pricing">Pricing</Link></li><li><Link href="/developers">API</Link></li></ul>
        </div>
        <div>
          <p className="font-semibold text-ink">Company</p>
          <ul className="mt-2 space-y-1"><li><Link href="/partners">Become a partner</Link></li><li><Link href="/privacy">Privacy</Link></li><li><Link href="/terms">Terms</Link></li></ul>
        </div>
        <div>
          <p className="font-semibold text-ink">Built by</p>
          <p className="mt-2">Just Technologies (JusTech). We don&apos;t just build software, we build businesses.</p>
        </div>
      </div>
    </footer>
  );
}
