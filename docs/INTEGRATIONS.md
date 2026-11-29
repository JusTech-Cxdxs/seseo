# Integrations: on its own, as a module, or side by side

Seseo is useful three ways:

1. **On its own.** A business signs up, connects its channels, adds its catalogue. Nothing else needed.
2. **As the sales module of EJO 100.** EJO runs the workshop, parts, warranty and the plant; Seseo runs the
   conversations and the selling. Customers, vehicles sold, service due dates and finished jobs flow from
   EJO to Seseo as events; orders, bookings and hand-overs flow back as webhooks.
3. **Side by side with a website or shop.** A dealership website keeps its own enquiry inbox and sends a
   copy of each enquiry to Seseo, which opens the conversation on WhatsApp and follows up.

## API

Create a key under **Integrations & API** with only the permissions it needs, then send
`Authorization: Bearer ssk_live_…`. Keys are stored hashed and rate-limited (600 requests a minute by
default, `API_RATE_PER_MIN`).

| Method | Path | Permission | Use |
|---|---|---|---|
| POST | `/api/v1/events` | `events:write` | `enquiry`, `vehicle.delivered`, `service.due`, `job.completed`, `invoice.due`, or your own type with `follow_up` |
| POST | `/api/v1/contacts` | `contacts:write` | create/update a customer, matched by phone then email; tags, consent, facts, `external_ref` |
| GET | `/api/v1/contacts?phone=` | `contacts:read` | what Seseo knows about a customer |
| POST | `/api/v1/messages` | `messages:send` | send on WhatsApp, email, SMS or Telegram (template outside WhatsApp's 24 h window) |
| POST | `/api/v1/products` | `catalogue:write` | upsert up to 500 catalogue items by SKU (prices in kobo) |
| GET | `/api/v1/bookings/availability?type=` | `bookings:write` | free slots |
| POST | `/api/v1/bookings` | `bookings:write` | book; reminders follow |
| GET | `/api/v1/orders` | `orders:read` | orders, payments, instalment schedules, attribution |
| POST | `/api/v1/follow-ups` | `followups:write` | plan a message |

Errors are JSON `{ "error": "…" }` with 401 (key), 403 (permission), 404, 409 (conflict such as a taken
slot), 422 (invalid input, with `issues`), 429 (rate limit).

## Webhooks from Seseo

Events: `contact.created`, `contact.updated`, `conversation.handoff`, `message.received`, `order.created`,
`order.paid`, `payment.pending_review`, `booking.created`, `booking.cancelled`, `post.published`.

Each delivery is a POST with JSON `{ id, type, created, businessId, data }` and the header
`Seseo-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "<t>.<body>">`. Reject anything older than five minutes.
Deliveries retry with backoff for about a day; an endpoint is switched off after 50 failures in a row.
Only public `https://` addresses are accepted (private networks and cloud metadata addresses are refused).

## EJO 100

EJO already has customers, vehicles, job cards and its own assistant (Enyo) for staff. The link:

| When this happens in EJO | EJO calls | Seseo does |
|---|---|---|
| A customer is created or updated | `POST /api/v1/contacts` with `external_ref` = EJO customer id | One customer record across both systems |
| A vehicle is delivered (PDI passed) | `POST /api/v1/events` `vehicle.delivered` | After-sale check-in a week later, service reminder later |
| A job card is closed | `POST /api/v1/events` `job.completed` | "Your vehicle is ready" on WhatsApp |
| A service falls due | `POST /api/v1/events` `service.due` | Offers a service booking |
| Parts catalogue changes | `POST /api/v1/products` | The agent quotes current prices |

| When this happens in Seseo | Webhook | EJO does |
|---|---|---|
| A service booking is made | `booking.created` (type `service`) | Creates the appointment / job card at check-in |
| An order is paid | `order.paid` | Records the receipt; the daily SAP postings file picks it up |
| A chat needs a person | `conversation.handoff` | Raises a support request in EJO's support centre |

Put the Seseo key in EJO's environment (`SESEO_API_URL`, `SESEO_API_KEY`) and the webhook secret in
`SESEO_WEBHOOK_SECRET`; nothing else changes in EJO's own flows. Enyo stays the staff assistant; Seseo is
the customer-facing sales agent.

## Dealership websites (Isuzu Nigeria, Kewalram, Chanrai)

These sites already save every enquiry with a reference (for example `IZ-2026-000123`) and route it to a
desk. To work side by side, set `SESEO_API_URL` and `SESEO_API_KEY` on the site; each new enquiry is
then also sent to Seseo as an `enquiry` event with the model, the desk and the reference. Seseo opens the
chat on WhatsApp with the business's `first_contact` template, and from the customer's first reply the
agent sells, books the test drive and follows up. The site's own inbox, emails and morning reminder keep
working unchanged; if Seseo is unreachable the enquiry is still saved on the site.

The website chat can also be replaced or complemented by Seseo's widget:

```html
<script src="https://YOUR-SESEO/widget.js" data-seseo="YOUR_CHANNEL_KEY" async></script>
```

Add the site's address under the chat channel's allowed origins.
