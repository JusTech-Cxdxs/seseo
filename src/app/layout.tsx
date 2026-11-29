import "@fontsource-variable/inter";
import "@fontsource-variable/manrope";
import "./globals.css";
import type { Metadata, Viewport } from "next";
import { headers } from "next/headers";

export const metadata: Metadata = {
  title: { default: "Seseo — the AI sales team that never sleeps", template: "%s · Seseo" },
  description:
    "Seseo answers every chat on WhatsApp, Instagram, Facebook, TikTok, email and your website, sells, collects payment, books visits, remembers every customer and sends you a money brief every morning.",
  applicationName: "Seseo",
};

export const viewport: Viewport = { themeColor: [{ media: "(prefers-color-scheme: light)", color: "#f6f8fc" }, { media: "(prefers-color-scheme: dark)", color: "#070b14" }], colorScheme: "light dark" };

/**
 * Reading the request's nonce makes every page render per request, so Next.js stamps the nonce on its
 * scripts and the strict Content Security Policy (middleware.ts) lets them run.
 */
export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const nonce = (await headers()).get("x-nonce") ?? undefined;
  return (
    <html lang="en" data-nonce-ready={nonce ? "" : undefined}>
      <body className="min-h-dvh">{children}</body>
    </html>
  );
}
