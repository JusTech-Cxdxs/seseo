"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState } from "react";
import { Logo } from "./Mascot";

export type NavItem = { href: string; label: string; icon: string; badge?: number };

export function Sidebar({ items, footer, switcher }: { items: NavItem[]; footer: React.ReactNode; switcher: React.ReactNode }) {
  const path = usePathname();
  const [open, setOpen] = useState(false);
  const nav = (
    <nav className="flex flex-1 flex-col gap-0.5 overflow-y-auto px-3 py-3" aria-label="Main">
      {items.map((i) => {
        const active = i.href === "/app" ? path === "/app" || path.startsWith("/app/c/") : path.startsWith(i.href);
        return (
          <Link
            key={i.href}
            href={i.href}
            onClick={() => setOpen(false)}
            aria-current={active ? "page" : undefined}
            className={`flex items-center gap-3 rounded-xl px-3 py-2 text-sm font-medium transition ${active ? "bg-brand text-white" : "text-ink-2 hover:bg-panel-2 hover:text-ink"}`}
          >
            <span aria-hidden className="w-5 text-center">{i.icon}</span>
            <span className="flex-1">{i.label}</span>
            {i.badge ? <span className={`chip ${active ? "bg-white/20 text-white" : "bg-warn-soft text-warn"}`}>{i.badge}</span> : null}
          </Link>
        );
      })}
    </nav>
  );
  return (
    <>
      <div className="sticky top-0 z-30 flex items-center justify-between border-b border-line bg-panel px-4 py-3 lg:hidden">
        <Logo />
        <button className="btn-ghost" onClick={() => setOpen((v) => !v)} aria-expanded={open} aria-controls="side">
          Menu
        </button>
      </div>
      <aside
        id="side"
        className={`${open ? "flex" : "hidden"} fixed inset-0 z-40 w-full flex-col border-r border-line bg-panel lg:sticky lg:top-0 lg:flex lg:h-dvh lg:w-64`}
      >
        <div className="flex items-center justify-between px-5 pt-5 pb-2">
          <Link href="/app"><Logo /></Link>
          <button className="btn-ghost lg:hidden" onClick={() => setOpen(false)}>Close</button>
        </div>
        <div className="px-3">{switcher}</div>
        {nav}
        <div className="border-t border-line p-3">{footer}</div>
      </aside>
    </>
  );
}
