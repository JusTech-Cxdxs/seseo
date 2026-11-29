import Link from "next/link";
import { Mascot } from "@/components/Mascot";
import { SiteFooter, SiteHeader } from "@/components/SiteChrome";
import { ChannelBadge } from "@/components/ui";
import { formatMoney } from "@/lib/money";
import { PLANS } from "@/lib/pricing";

const FEATURES = [
  { icon: "💬", title: "Every chat in one inbox", body: "WhatsApp, Instagram, Facebook, TikTok, email, Telegram and your website. Comments too. See what the agent said, take over in one tap, hand back when you're done." },
  { icon: "🤖", title: "An agent that actually sells", body: "It recommends from your catalogue, answers from your own policies, creates the order, sends a Paystack or Flutterwave link, and books the test drive or the appointment." },
  { icon: "🧠", title: "Remembers every customer", body: "Birthdays, favourite colour, their company, their budget, what worried them last time. One profile per person across every channel, so no customer goes unremembered." },
  { icon: "☀️", title: "Your money brief at 7am", body: "On WhatsApp before you get up: what was collected yesterday, what's still owed, overdue instalments, transfers to confirm, chats that need you, birthdays today." },
  { icon: "⏰", title: "Follow-ups that close deals", body: "Gentle nudges when a chat goes quiet, payment reminders, booking reminders the day before, after-sale check-ins, birthday wishes. All inside WhatsApp's rules." },
  { icon: "🏦", title: "Transfers without the fake alerts", body: "Customers can pay by link or transfer. Receipts wait for a person to check the bank; the agent never says money arrived until it really did." },
  { icon: "📲", title: "Posts on schedule", body: "Plan posts for Instagram, Facebook, TikTok and LinkedIn. Where a platform won't let apps post, Seseo reminds you at the right time with the caption ready." },
  { icon: "📣", title: "Ads that learn from buyers", body: "Click-to-WhatsApp campaigns drafted by the agent, launched only when you approve. Every sale from an ad goes back to Meta, so it finds more people who pay." },
  { icon: "🏢", title: "Many businesses, one login", body: "Most owners run more than one business. Switch between them, each with its own channels, agent, rules and brief." },
  { icon: "🧩", title: "Works with your software", body: "Connect EJO, your dealership website, your shop or ERP through the API and webhooks. Use Seseo on its own, as a module, or side by side." },
  { icon: "🗣️", title: "Speaks like your customers", body: "English, Pidgin, Yorùbá, Hausa, Igbo and French: it answers in the language the customer writes in." },
  { icon: "🛡️", title: "Safe by design", body: "Prices only from your catalogue, discounts only within your limit, links only to your pages, hand-over for complaints and refunds. Data kept under Nigeria's data protection law." },
];

export default function Home() {
  return (
    <>
      <SiteHeader />
      <main>
        <section className="relative overflow-hidden">
          <div className="absolute inset-0 -z-10 bg-[radial-gradient(60%_50%_at_70%_20%,rgba(37,99,235,.18),transparent),radial-gradient(40%_40%_at_10%_80%,rgba(245,158,11,.12),transparent)]" />
          <div className="mx-auto grid max-w-6xl items-center gap-10 px-4 py-16 md:grid-cols-[1.2fr_1fr] md:py-24">
            <div>
              <p className="chip bg-brand-soft text-brand">Your sales team that never sleeps</p>
              <h1 className="mt-4 text-4xl leading-[1.05] font-extrabold sm:text-5xl lg:text-[3.4rem]">
                Every chat answered. <span className="text-brand">Every sale closed.</span> Every customer remembered.
              </h1>
              <p className="mt-5 max-w-xl text-lg text-ink-2">
                Seseo brings WhatsApp, Instagram, Facebook, TikTok, email and your website into one inbox. Its AI agent replies in seconds, sells from your catalogue, collects payment, books visits and follows up, then tells you every morning how the money is doing.
              </p>
              <div className="mt-8 flex flex-wrap gap-3">
                <Link href="/signup" className="btn-primary px-6 py-3 text-base">Start your free 30 days</Link>
                <a href="#how" className="btn-ghost px-6 py-3 text-base">See how it works</a>
              </div>
              <div className="mt-8 flex flex-wrap items-center gap-2 text-sm text-ink-3">
                {["whatsapp", "instagram", "messenger", "tiktok", "linkedin", "email", "webchat", "telegram"].map((k) => <ChannelBadge key={k} kind={k} withLabel />)}
              </div>
            </div>
            <div className="relative">
              <div className="card relative mx-auto max-w-sm p-4 shadow-2xl">
                <div className="flex items-center gap-2 border-b border-line pb-3">
                  <Mascot size={36} />
                  <div><p className="text-sm font-bold">Ada · Eko Motors</p><p className="text-xs text-ok">replying on WhatsApp</p></div>
                </div>
                <ul className="space-y-2 py-3 text-sm">
                  <li className="max-w-[85%] rounded-2xl bg-panel-2 px-3 py-2">How much is the D2 pickup? I need white 🙏</li>
                  <li className="ml-auto max-w-[85%] rounded-2xl bg-ai-soft px-3 py-2">Hi Aisha! The D2 Pickup 4x4 is ₦29,900,000 and we have white in stock. Would you like a test drive on Saturday?</li>
                  <li className="max-w-[85%] rounded-2xl bg-panel-2 px-3 py-2">Yes, 10am</li>
                  <li className="ml-auto max-w-[85%] rounded-2xl bg-ai-soft px-3 py-2">Booked: Saturday 10:00, reference BK-2026-7QX2M. Please bring your driver&apos;s licence. I&apos;ll remind you on Friday 😊</li>
                </ul>
                <div className="rounded-xl bg-ok-soft p-3 text-xs text-ok">🧠 Remembered: prefers white · comparing with another brand · asked about financing</div>
              </div>
              <Mascot size={130} mood="wave" className="seso-float absolute -bottom-10 -left-4 hidden md:block" />
            </div>
          </div>
        </section>

        <section id="features" className="mx-auto max-w-6xl px-4 py-16">
          <h2 className="text-3xl font-extrabold sm:text-4xl">Not just faster replies. More sales.</h2>
          <p className="mt-3 max-w-2xl text-ink-2">Speed is the start. Seseo knows each customer, follows up at the right moment, collects the money and shows you where it came from.</p>
          <div className="mt-10 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {FEATURES.map((f) => (
              <div key={f.title} className="card p-5">
                <p className="text-2xl" aria-hidden>{f.icon}</p>
                <h3 className="mt-3 text-lg font-bold">{f.title}</h3>
                <p className="mt-1 text-sm text-ink-2">{f.body}</p>
              </div>
            ))}
          </div>
        </section>

        <section id="how" className="bg-panel py-16">
          <div className="mx-auto max-w-6xl px-4">
            <h2 className="text-3xl font-extrabold sm:text-4xl">Live in an afternoon</h2>
            <ol className="mt-10 grid gap-6 md:grid-cols-4">
              {[
                ["Connect", "Link WhatsApp, Instagram, Facebook and the rest. Paste one line on your website for the chat bubble."],
                ["Teach", "Add what you sell, your prices, your rules and your answers. We start you with an industry pack."],
                ["Watch", "The agent answers. You see every reply, take over any chat, and approve what it learns."],
                ["Grow", "Read the morning brief, run ads from real buyers, and add your other businesses."],
              ].map(([t, b], i) => (
                <li key={t} className="card p-5">
                  <span className="grid h-9 w-9 place-items-center rounded-full bg-brand font-bold text-white">{i + 1}</span>
                  <h3 className="mt-3 font-bold">{t}</h3>
                  <p className="mt-1 text-sm text-ink-2">{b}</p>
                </li>
              ))}
            </ol>
          </div>
        </section>

        <section id="pricing" className="mx-auto max-w-6xl px-4 py-16">
          <h2 className="text-3xl font-extrabold sm:text-4xl">Simple pricing in naira</h2>
          <p className="mt-3 text-ink-2">Every plan starts with 30 days free. WhatsApp&apos;s own message fees are passed through at cost.</p>
          <div className="mt-10 grid gap-4 md:grid-cols-3">
            {PLANS.map((p) => (
              <div key={p.key} className={`card flex flex-col p-6 ${"highlight" in p && p.highlight ? "ring-2 ring-brand" : ""}`}>
                <h3 className="text-xl font-bold">{p.name}</h3>
                <p className="mt-1 text-sm text-ink-2">{p.blurb}</p>
                <p className="mt-4 font-display text-3xl font-extrabold">
                  {"monthly" in p ? <>{formatMoney(p.monthly)}<span className="text-base font-medium text-ink-3">/month</span></> : <>from {formatMoney(p.oneOff, "NGN", { compact: true })}<span className="text-base font-medium text-ink-3"> one-off</span></>}
                </p>
                <ul className="mt-4 flex-1 space-y-2 text-sm">
                  {p.features.map((f) => <li key={f}>✓ {f}</li>)}
                </ul>
                <Link href={p.key === "enterprise" ? "/partners#contact" : `/signup?plan=${p.key}`} className={`mt-6 ${"highlight" in p && p.highlight ? "btn-primary" : "btn-ghost"}`}>
                  {p.key === "enterprise" ? "Talk to us" : "Start free"}
                </Link>
              </div>
            ))}
          </div>
        </section>

        <section className="mx-auto max-w-6xl px-4">
          <div className="card flex flex-col items-center gap-6 bg-gradient-to-br from-[#1d4ed8] to-[#0b1a4a] p-10 text-center text-white md:flex-row md:text-left">
            <Mascot size={110} mood="wave" />
            <div className="flex-1">
              <h2 className="text-2xl font-extrabold">Sell Seseo under your own brand</h2>
              <p className="mt-2 text-blue-100">Agencies, consultants and social media managers: get your own white-label page, add your markup, and earn commission on every business you bring.</p>
            </div>
            <Link href="/partners" className="btn bg-white text-[#1d4ed8] hover:bg-blue-50">Become a partner</Link>
          </div>
        </section>
      </main>
      <SiteFooter />
    </>
  );
}
