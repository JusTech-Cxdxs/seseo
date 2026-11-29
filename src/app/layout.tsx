import "@fontsource-variable/inter";
import "@fontsource-variable/manrope";
import "./globals.css";
import type { Metadata, Viewport } from "next";

export const metadata: Metadata = {
  title: { default: "Seseo — the AI sales team that never sleeps", template: "%s · Seseo" },
  description:
    "Seseo answers every chat on WhatsApp, Instagram, Facebook, TikTok, email and your website, sells, collects payment, books visits, remembers every customer and sends you a money brief every morning.",
  applicationName: "Seseo",
};

export const viewport: Viewport = { themeColor: [{ media: "(prefers-color-scheme: light)", color: "#f6f8fc" }, { media: "(prefers-color-scheme: dark)", color: "#070b14" }], colorScheme: "light dark" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-dvh">{children}</body>
    </html>
  );
}
