import { SiteFooter, SiteHeader } from "@/components/SiteChrome";

export const metadata = { title: "Terms" };

export default function Terms() {
  return (
    <>
      <SiteHeader />
      <main className="mx-auto max-w-3xl space-y-4 px-4 py-12 text-ink-2">
        <h1 className="text-3xl font-extrabold text-ink">Terms of service</h1>
        <p>These terms are a plain-language summary for the trial. A signed agreement replaces them for paid and enterprise plans.</p>
        <p>You connect only accounts you own or manage. You follow each platform&apos;s rules, including WhatsApp&apos;s Business and Commerce policies and its template rules. Payments go straight to your own Paystack or Flutterwave account; Seseo never holds your money.</p>
        <p>You review what the agent says and what it learns. Seseo gives you guardrails (prices from your catalogue, discount limits, hand-over), but you remain responsible for the offers made in your name.</p>
        <p>Ads only spend after you approve them, on your own ad account.</p>
      </main>
      <SiteFooter />
    </>
  );
}
