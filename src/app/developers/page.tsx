import { SiteFooter, SiteHeader } from "@/components/SiteChrome";

export const metadata = { title: "Developers" };

const ENDPOINTS: Array<[string, string, string, string]> = [
  ["POST", "/api/v1/events", "events:write", "Something happened in your system: enquiry, vehicle.delivered, service.due, job.completed, invoice.due, or your own type. The agent acts on it."],
  ["POST", "/api/v1/contacts", "contacts:write", "Create or update a customer (matched by phone, then email), with tags, consent and facts."],
  ["GET", "/api/v1/contacts?phone=", "contacts:read", "What Seseo knows about a customer: stage, value, summary, facts."],
  ["POST", "/api/v1/messages", "messages:send", "Send a WhatsApp, email, SMS or Telegram message (templates outside WhatsApp's 24-hour window)."],
  ["POST", "/api/v1/products", "catalogue:write", "Keep the agent's catalogue in step with yours: upsert up to 500 items by SKU."],
  ["GET", "/api/v1/bookings/availability?type=", "bookings:write", "Free slots for a booking type (test_drive, service, appointment...)."],
  ["POST", "/api/v1/bookings", "bookings:write", "Book a slot; reminders follow automatically."],
  ["GET", "/api/v1/orders", "orders:read", "Orders and payments for your accounting or ERP."],
  ["POST", "/api/v1/follow-ups", "followups:write", "Plan a message for later."],
];

export default function Developers() {
  return (
    <>
      <SiteHeader />
      <main className="mx-auto max-w-4xl px-4 py-12">
        <h1 className="text-4xl font-extrabold">Connect your software to Seseo</h1>
        <p className="mt-3 text-ink-2">Use Seseo on its own, as the sales module of a bigger system such as EJO 100, or side by side with your website, shop or ERP. Create a key under Integrations &amp; API, then send it as <code>Authorization: Bearer ssk_live_…</code>.</p>
        <div className="card mt-8 overflow-x-auto">
          <table className="table">
            <thead><tr><th>Method</th><th>Path</th><th>Permission</th><th>What it does</th></tr></thead>
            <tbody>{ENDPOINTS.map(([m, p, s, d]) => <tr key={p}><td className="font-mono text-xs">{m}</td><td className="font-mono text-xs">{p}</td><td className="font-mono text-xs">{s}</td><td>{d}</td></tr>)}</tbody>
          </table>
        </div>
        <h2 className="mt-10 text-2xl font-bold">Example: a test-drive form on a dealership website</h2>
        <pre className="card mt-3 overflow-x-auto p-4 text-xs">{`curl -X POST $SESEO/api/v1/events \\
  -H "Authorization: Bearer $SESEO_KEY" -H "content-type: application/json" \\
  -d '{"type":"enquiry","reference":"IZ-2026-000123",
       "contact":{"name":"Ngozi Eze","phone":"08030000000"},
       "message":"I want a test drive of the pickup",
       "data":{"product":"D2 Pickup","source":"website"}}'`}</pre>
        <h2 className="mt-10 text-2xl font-bold">Webhooks from Seseo</h2>
        <p className="mt-3 text-ink-2">Subscribe to <code>order.paid</code>, <code>booking.created</code>, <code>conversation.handoff</code> and more. Each request carries <code>Seseo-Signature: t=&lt;unix&gt;,v1=&lt;hex&gt;</code>, the HMAC-SHA256 of <code>{"`${t}.${body}`"}</code> with your endpoint&apos;s secret. Reject requests older than five minutes.</p>
        <pre className="card mt-3 overflow-x-auto p-4 text-xs">{`import { createHmac, timingSafeEqual } from "node:crypto";
function verify(body, header, secret) {
  const { t, v1 } = Object.fromEntries(header.split(",").map((p) => p.split("=")));
  if (Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const want = createHmac("sha256", secret).update(\`\${t}.\${body}\`).digest("hex");
  return want.length === v1.length && timingSafeEqual(Buffer.from(want), Buffer.from(v1));
}`}</pre>
        <h2 className="mt-10 text-2xl font-bold">Website chat</h2>
        <pre className="card mt-3 overflow-x-auto p-4 text-xs">{`<script src="https://YOUR-SESEO/widget.js" data-seseo="YOUR_CHANNEL_KEY" async></script>`}</pre>
      </main>
      <SiteFooter />
    </>
  );
}
