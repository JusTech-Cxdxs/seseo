import Link from "next/link";
import { Logo } from "@/components/Mascot";
import { requireAdmin } from "@/lib/billing/admin";

export const dynamic = "force-dynamic";
export const metadata = { title: "Seseo admin", robots: { index: false, follow: false } };

/** Platform admin console: 404 for anyone who is not a platform admin. */
export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  const u = await requireAdmin();
  return (
    <div className="mx-auto max-w-7xl px-4 py-6">
      <header className="mb-6 flex flex-wrap items-center justify-between gap-4">
        <div className="flex items-center gap-4">
          <Link href="/admin"><Logo /></Link>
          <span className="chip bg-warn-soft text-warn">Platform admin · read-only views</span>
        </div>
        <nav className="flex gap-2 text-sm" aria-label="Admin">
          <Link className="btn-ghost" href="/admin">Accounts & revenue</Link>
          <Link className="btn-ghost" href="/admin/partners">Partners</Link>
          <Link className="btn-ghost" href="/admin/payouts">Payouts</Link>
          <Link className="btn-ghost" href="/app">My dashboard</Link>
        </nav>
      </header>
      <p className="mb-4 text-xs text-ink-3">Signed in as {u.email}. No impersonation: these pages only show figures.</p>
      {children}
    </div>
  );
}
