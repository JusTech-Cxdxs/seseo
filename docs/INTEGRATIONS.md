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

EJO runs the workshop (job cards, service visits with a supervisor and approvals); Seseo talks to customers.
What is wired today (all optional on the EJO side: nothing happens until `SESEO_API_URL` and
`SESEO_API_KEY` are set in EJO):

| When | What happens | Where |
|---|---|---|
| EJO sends a service-due reminder email | EJO also sends `service.due` to Seseo; the agent follows up on WhatsApp and offers a service slot | `apps/portal/lib/service-reminders-core.ts` |
| A job card reaches *ready for collection* | `job.completed`: the customer is told on WhatsApp | `apps/portal/lib/actions/workshop.ts` |
| A job card is checked out | `service.completed` with a follow-up three days later ("how is the vehicle running?") | same |
| The agent books a service (or test drive, visit...) | The booking type's **notify address** gets an email with a calendar invite, subject `[BK-…] New vehicle service: name, time`. Point it at EJO's service support mailbox: EJO turns it into a support request for the service team, who create the service visit with its supervisor as usual. Moves and cancellations arrive on the same thread | Seseo: Bookings → booking type → "Also email every booking to" |
| EJO staff confirm, move, complete, mark no-show or cancel | `PATCH /api/v1/bookings/<BK-reference>` with `status` and/or `starts_at` (+ `reason`); Seseo tells the customer in their chat (inside the 24 h window, or with the channel's `booking_update` template) | Seseo API |
| Anything changes on a booking | Webhooks `booking.created`, `booking.updated`, `booking.cancelled` for systems that want them | Seseo webhooks |

Why not create EJO service visits directly? EJO requires an accountable supervisor and approvals at
creation; an outside system creating them would skip those rules. The email-to-support route keeps EJO's
process intact and needs no EJO change. A direct EJO endpoint can be added later if you want it
(DECISIONS.md #9).

Customers can also move or cancel their own bookings by chatting ("I can't make it, please reschedule");
the agent offers free times and the reminder moves with the booking.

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
