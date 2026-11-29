import { SiteFooter, SiteHeader } from "@/components/SiteChrome";

export const metadata = { title: "Privacy notice" };

export default function Privacy() {
  return (
    <>
      <SiteHeader />
      <main className="prose mx-auto max-w-3xl px-4 py-12 text-ink-2 [&_h1]:text-ink [&_h2]:mt-8 [&_h2]:text-xl [&_h2]:font-bold [&_h2]:text-ink [&_p]:mt-3 [&_li]:mt-1">
        <h1 className="text-3xl font-extrabold">Privacy notice</h1>
        <p>Seseo processes customer conversations on behalf of the businesses that use it. Each business is the data controller for its own customers; Seseo is its data processor. This notice follows the Nigeria Data Protection Act 2023 (NDPA) and its General Application and Implementation Directive.</p>
        <h2>What we keep</h2>
        <ul className="list-disc pl-6">
          <li>Messages customers send to and receive from a business, on the channels the business connected.</li>
          <li>Contact details the customer shared (name, phone, email), and facts the agent noted to serve them better (for example preferences, budget, a birthday).</li>
          <li>Orders, payments and bookings made through the business.</li>
        </ul>
        <h2>What we never keep</h2>
        <p>Health, religion, ethnicity, political views, sex life, biometric data, criminal records, card numbers, PINs, OTPs, passwords or BVN/NIN. The agent is built to refuse them and filters them out.</p>
        <h2>Why</h2>
        <p>To answer the customer, complete their purchase or booking, and follow up on it (performance of a contract and the business&apos;s legitimate interest). Offers, news and birthday messages are sent only to customers who agreed, and anyone can stop them by replying STOP.</p>
        <h2>Automated replies</h2>
        <p>An AI agent writes many replies. It never takes decisions with legal or similarly significant effects on its own: refunds, complaints, credit and anything outside the business&apos;s rules go to a person, and a customer can ask for a person at any time.</p>
        <h2>Your rights</h2>
        <p>Customers can ask the business for a copy of their data, a correction, or erasure. Businesses can export or erase a customer&apos;s record from the customer page in one step.</p>
        <h2>Security</h2>
        <p>Encryption in transit, sealed storage for access tokens, role-based access, an audit log, and breach notification to the Nigeria Data Protection Commission within 72 hours where required.</p>
        <h2>Retention</h2>
        <p>Conversation data is kept while the business uses Seseo and deleted within 90 days after the account closes, unless the law requires longer. Raw platform webhooks are deleted after 14 days.</p>
      </main>
      <SiteFooter />
    </>
  );
}
