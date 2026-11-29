import { desc, eq } from "drizzle-orm";
import { db, schema } from "@/db";
import { PageHeader, timeAgo } from "@/components/ui";
import { addWebhook, createApiKey, deleteWebhook, revokeApiKey, toggleWebhook } from "@/lib/actions/workspace";
import { API_SCOPES } from "@/lib/api-auth";
import { requireWorkspace } from "@/lib/auth";
import { env } from "@/lib/env";
import { EVENT_TYPES } from "@/lib/events";
import { OnceForm, Snippet } from "../_kit/client";

export const metadata = { title: "Integrations & API" };
export const dynamic = "force-dynamic";

const SCOPE_HELP: Record<string, string> = {
  "contacts:read": "Read customers",
  "contacts:write": "Add and update customers",
  "messages:send": "Send messages",
  "events:write": "Tell Seseo something happened (enquiries, deliveries, invoices)",
  "orders:read": "Read orders and payments",
  "catalogue:write": "Sync products and prices",
  "bookings:write": "Create bookings",
  "followups:write": "Schedule follow-ups",
};

const EVENT_HELP: Record<string, string> = {
  "contact.created": "a new customer",
  "contact.updated": "a customer's details changed",
  "conversation.handoff": "the agent asked for a person",
  "message.received": "a customer wrote",
  "order.created": "an order was created",
  "order.paid": "an order was fully paid",
  "payment.pending_review": "a transfer proof needs checking",
  "booking.created": "a booking was made",
  "booking.cancelled": "a booking was cancelled",
  "post.published": "a post went out",
};

export default async function IntegrationsPage() {
  const ws = await requireWorkspace("integrations.manage");
  const [keys, hooks] = await Promise.all([
    db.select().from(schema.apiKeys).where(eq(schema.apiKeys.businessId, ws.business.id)).orderBy(desc(schema.apiKeys.createdAt)),
    db.select().from(schema.webhookEndpoints).where(eq(schema.webhookEndpoints.businessId, ws.business.id)).orderBy(desc(schema.webhookEndpoints.createdAt)),
  ]);
  const base = `${env.appUrl}/api/v1`;
  const auth = `-H "Authorization: Bearer ssk_live_YOUR_KEY" -H "Content-Type: application/json"`;

  const examples: Array<{ title: string; why: string; code: string }> = [
    {
      title: "An enquiry from your website form",
      why: "Your dealership website or EJO 100 sends the form; the agent opens the chat on WhatsApp within a minute.",
      code: `curl -X POST ${base}/events ${auth} \\
  -d '{
    "type": "enquiry",
    "contact": { "name": "Chidi Okafor", "phone": "+2348031234567" },
    "message": "Interested in the GS3 Emzoom. Is the white one available?",
    "data": { "page": "/models/gs3" }
  }'`,
    },
    {
      title: "Add or update a customer",
      why: "Keep customers from your other software in step, with their marketing choice.",
      code: `curl -X POST ${base}/contacts ${auth} \\
  -d '{
    "name": "Amaka Eze", "phone": "08031234567", "email": "amaka@example.com",
    "tags": ["fleet"], "marketing_consent": true, "external_ref": "EJO-CUST-1042"
  }'`,
    },
    {
      title: "Sync your catalogue",
      why: "Send up to 500 products at a time. Prices are in kobo (₦1 = 100). The SKU is the key.",
      code: `curl -X POST ${base}/products ${auth} \\
  -d '{ "items": [
    { "sku": "GS3-WHT", "name": "GS3 Emzoom (white)", "category": "SUV",
      "price": 3200000000, "stock": 4, "images": ["https://example.com/gs3.jpg"],
      "attributes": { "engine": "1.5T" }, "booking_kind": "test_drive" }
  ] }'`,
    },
    {
      title: "Create a booking",
      why: "A test drive or service booked in your own system shows up here and gets reminders.",
      code: `curl -X POST ${base}/bookings ${auth} \\
  -d '{
    "type": "test_drive", "starts_at": "2026-12-03T10:00:00+01:00",
    "contact": { "name": "Tunde Bello", "phone": "+2348091234567" },
    "notes": "Wants to compare with the GA4"
  }'`,
    },
    {
      title: "Read orders",
      why: "Pull paid orders into your accounting or EJO 100.",
      code: `curl "${base}/orders?status=paid&limit=50" -H "Authorization: Bearer ssk_live_YOUR_KEY"`,
    },
  ];

  const verify = `// Node.js: check that a webhook really came from Seseo
import { createHmac, timingSafeEqual } from "node:crypto";

function fromSeseo(rawBody, header, secret) {
  // header looks like: t=1764400000,v1=5f2b…
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=")));
  const expected = createHmac("sha256", secret).update(\`\${parts.t}.\${rawBody}\`).digest("hex");
  const fresh = Math.abs(Date.now() / 1000 - Number(parts.t)) < 300; // within 5 minutes
  const a = Buffer.from(expected);
  const b = Buffer.from(parts.v1 ?? "");
  return fresh && a.length === b.length && timingSafeEqual(a, b);
}`;

  return (
    <div className="mx-auto max-w-6xl">
      <PageHeader title="Integrations & API" subtitle="Connect your other software: EJO 100, your dealership website, your shop or accounting system." />

      <div className="grid gap-6 lg:grid-cols-2">
        <section className="card p-5" aria-labelledby="keys-h">
          <h2 id="keys-h" className="text-lg font-bold">API keys</h2>
          <p className="mt-1 text-sm text-ink-2">One key per piece of software, with only the permissions it needs. A key is shown once; we keep only a fingerprint of it.</p>
          <div className="mt-4">
            <OnceForm action={createApiKey} submit="Create key" testId="api-key-form" onceTestId="api-key-once">
              <div>
                <label className="label" htmlFor="key-name">Name</label>
                <input id="key-name" name="name" className="input" placeholder="EJO 100" maxLength={80} />
              </div>
              <fieldset>
                <legend className="label">Permissions</legend>
                <div className="grid gap-1.5 sm:grid-cols-2">
                  {API_SCOPES.map((s) => (
                    <label key={s} className="flex items-start gap-2 text-sm">
                      <input type="checkbox" name="scopes" value={s} className="mt-1" defaultChecked={s === "events:write" || s === "contacts:write"} />
                      <span>
                        <code className="text-xs">{s}</code>
                        <span className="block text-xs text-ink-3">{SCOPE_HELP[s]}</span>
                      </span>
                    </label>
                  ))}
                </div>
              </fieldset>
            </OnceForm>
          </div>
          <ul className="mt-5 space-y-2" data-testid="api-key-list">
            {keys.length ? (
              keys.map((k) => (
                <li key={k.id} className={`flex flex-wrap items-center gap-2 rounded-xl border border-line p-3 ${k.revokedAt ? "opacity-60" : ""}`}>
                  <span className="min-w-0 flex-1">
                    <span className="block font-semibold">{k.name}</span>
                    <span className="block text-xs text-ink-3">
                      <code>{k.prefix}…</code> · {k.revokedAt ? `revoked ${timeAgo(k.revokedAt)} ago` : k.lastUsedAt ? `last used ${timeAgo(k.lastUsedAt)} ago` : "never used"}
                    </span>
                    <span className="block text-xs text-ink-3">{k.scopes.join(", ")}</span>
                  </span>
                  {k.revokedAt ? null : (
                    <form action={revokeApiKey}>
                      <input type="hidden" name="id" value={k.id} />
                      <button className="btn-ghost px-3 py-1 text-xs text-bad">Revoke</button>
                    </form>
                  )}
                </li>
              ))
            ) : (
              <li className="text-sm text-ink-3">No keys yet.</li>
            )}
          </ul>
        </section>

        <section className="card p-5" aria-labelledby="wh-h">
          <h2 id="wh-h" className="text-lg font-bold">Webhooks: Seseo tells your software</h2>
          <p className="mt-1 text-sm text-ink-2">We send a signed POST to your address when something happens. Failed deliveries are retried with growing gaps.</p>
          <div className="mt-4">
            <OnceForm action={addWebhook} submit="Add webhook" testId="webhook-form" onceTestId="webhook-secret-once">
              <div>
                <label className="label" htmlFor="wh-url">Address</label>
                <input id="wh-url" name="url" type="url" className="input" placeholder="https://your-system.example.com/seseo" required />
              </div>
              <fieldset>
                <legend className="label">Events</legend>
                <div className="grid gap-1.5 sm:grid-cols-2">
                  {EVENT_TYPES.map((e) => (
                    <label key={e} className="flex items-start gap-2 text-sm">
                      <input type="checkbox" name="events" value={e} className="mt-1" defaultChecked={e === "order.paid" || e === "booking.created"} />
                      <span>
                        <code className="text-xs">{e}</code>
                        <span className="block text-xs text-ink-3">{EVENT_HELP[e]}</span>
                      </span>
                    </label>
                  ))}
                </div>
              </fieldset>
            </OnceForm>
          </div>
          <ul className="mt-5 space-y-2" data-testid="webhook-list">
            {hooks.length ? (
              hooks.map((h) => (
                <li key={h.id} className="rounded-xl border border-line p-3">
                  <p className="text-sm font-semibold break-all">{h.url}</p>
                  <p className="text-xs text-ink-3">
                    {h.active ? "on" : "off"} · {h.events.join(", ")} · secret saved •••• · {h.lastDeliveryAt ? `last delivered ${timeAgo(h.lastDeliveryAt)} ago` : "nothing delivered yet"}
                  </p>
                  {h.failures ? <p className="mt-1 text-xs text-bad">{h.failures} failed deliveries in a row{h.active ? "" : ": switched off"}</p> : null}
                  <div className="mt-2 flex gap-2">
                    <form action={toggleWebhook}>
                      <input type="hidden" name="id" value={h.id} />
                      <input type="hidden" name="active" value={h.active ? "0" : "1"} />
                      <button className="btn-ghost px-3 py-1 text-xs">{h.active ? "Turn off" : "Turn on"}</button>
                    </form>
                    <form action={deleteWebhook}>
                      <input type="hidden" name="id" value={h.id} />
                      <button className="btn-ghost px-3 py-1 text-xs text-bad">Delete</button>
                    </form>
                  </div>
                </li>
              ))
            ) : (
              <li className="text-sm text-ink-3">No webhooks yet.</li>
            )}
          </ul>
        </section>
      </div>

      <section className="card mt-6 p-5" aria-labelledby="connect-h" data-testid="connect-software">
        <h2 id="connect-h" className="text-lg font-bold">Connect your other software</h2>
        <p className="mt-1 text-sm text-ink-2">
          Copy these into EJO 100, your dealership website or any system that can make a web request. Replace <code className="text-xs">ssk_live_YOUR_KEY</code> with a key from above.
          Phone numbers can be local (0803…) or international (+234…).
        </p>
        <div className="mt-4 space-y-5">
          {examples.map((e) => (
            <div key={e.title}>
              <h3 className="font-semibold">{e.title}</h3>
              <p className="mb-2 text-sm text-ink-2">{e.why}</p>
              <Snippet code={e.code} />
            </div>
          ))}
          <div>
            <h3 className="font-semibold">Check that a webhook came from Seseo</h3>
            <p className="mb-2 text-sm text-ink-2">
              Every webhook carries a <code className="text-xs">Seseo-Signature</code> header: <code className="text-xs">t=&lt;unix time&gt;,v1=&lt;hex HMAC-SHA256 of &quot;t.body&quot;&gt;</code>, made with the signing secret
              you saw when you added the webhook. Compute it over the raw body exactly as received, and reject anything older than 5 minutes.
            </p>
            <Snippet code={verify} />
          </div>
        </div>
      </section>
    </div>
  );
}
