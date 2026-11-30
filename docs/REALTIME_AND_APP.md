# Real time, the app, Seso and the getting-started guide

The founder's brief: respond in real time on the web and in "the application", a premium feel, the
mascot moving, and a splash of blue. This is how each part works.

## 1. Live updates (no more waiting for a poll)

```
 conversations.ts, sales.ts, engine.ts, inbox actions          any web replica or worker
        │  publish(businessId, type, {ids…})
        ▼
 insert into realtime_events … ; pg_notify('seseo_rt', {id, b, type, data})     (one SQL statement)
        │
        ▼  LISTEN seseo_rt — one connection per web process (lib/realtime/hub.ts)
 hub.dispatch(event) ──► only the subscribers of event.b (the business id)
        │
        ├─► /api/realtime            dashboard, session cookie, the person's current business
        └─► /api/widget/<key>/stream website chat, one visitor's own conversation only
```

- **What is announced** (`lib/realtime/events.ts`): `message.created`, `message.updated` (sent, delivered,
  read, failed, approved, discarded), `conversation.created`, `conversation.updated`,
  `conversation.handoff`, `approval.waiting`, `payment.paid`, `payment.review`, `typing` (the agent is
  writing a reply) and `resync`. Payloads carry ids, statuses and a short label (a name for a toast), never
  message text, and stay far below NOTIFY's 8000-byte limit (`compact()` cuts strings at 120 characters and
  drops anything that isn't a string, number or boolean).
- **Where they come from:** `handleInbound` (new chat, new message, platform statuses), `sendMessage`
  (messages and drafts), `deliver` (sent / failed), `setMode`, `handoff`, `approveDraft`, `discardDraft`,
  the inbox actions (close, assign, hand back), `transferProof` and `markPaid`, the widget marking replies
  delivered, and `runAgent` (typing on, then off however the run ends). `publish()` never throws: a live
  update failing must not stop a message being stored or sent.
- **Scoping:** the hub hands an event only to subscribers registered for its business id, the stream's
  business comes from the session (`currentWorkspace`, which respects per-business memberships and ignores a
  business cookie the person has no access to), and replay by `Last-Event-ID` reads `realtime_events` with
  `business_id = …`. Tests prove no event of business B reaches business A's stream (unit, route and replay).
  Payment events are withheld from roles without `payments.read`.
- **The stream** (`lib/realtime/sse.ts`): `retry: 3000`, a heartbeat comment every 20 s, events with
  `id:` = `realtime_events.id`. It subscribes first and buffers, replays what was missed since
  `Last-Event-ID` (header on automatic reconnects, `?lastEventId=` on manual ones; up to 500, else a
  `resync`), then flushes the buffer, so nothing falls in the gap. Streams end after
  `REALTIME_MAX_STREAM_SECONDS` (default 600); the browser reconnects at once with `Last-Event-ID`, which
  also re-checks the session (signing out everywhere takes effect within that time). Headers:
  `Cache-Control: no-cache, no-transform` (stops compression from buffering) and `X-Accel-Buffering: no`
  (nginx).
- **The browser** (`components/realtime/RealtimeProvider.tsx`, mounted in the dashboard layout, keyed by
  business so switching business opens a new stream): one `EventSource` per tab. Each event re-renders the
  current page with `router.refresh()` when it shows that kind of data (inbox and threads, the playground,
  orders), at most about once a second. Toasts (bottom of the sidebar on desktop, under the top bar on
  phones; polite live region, pause on hover or focus) announce hand-overs, approvals, new chats, payments
  and transfers to confirm, with Seso in the matching mood. The agent playground's own test chat raises no
  toast. A "Seso is typing" row shows under the thread while the agent works.
- **Fallback:** `AutoRefresh` (already on the inbox and thread pages) now polls only while the stream is not
  live: no `EventSource`, three failed attempts, a refused stream, or the server reporting it cannot
  `LISTEN`. Retries back off up to a minute and reconnect when a phone brings the app back to the
  foreground. The listener itself reconnects with backoff and tells every browser to `resync`.

### Website chat

`public/widget.js` opens `/api/widget/<key>/stream?visitor=…` while the chat panel is open. The stream
says only `update` (something new in *your* chat: fetch it) or `typing` (on/off); it never carries text or
ids, so the existing fetch, with its filters (no drafts, no discarded or failed messages, nothing from other
chats), stays the only way messages reach a visitor. Drafts and the widget's own "delivered" ticks are
ignored. Polling remains: every 2.5 s without a stream, every 20 s with one, and the widget stops trying
the stream after three failures. CORS follows the channel's `allowedOrigins` like the messages endpoint.
Rate limit: 30 stream opens a minute per address.

### Running it at scale

- Each web process keeps **one extra PostgreSQL connection** for `LISTEN`, whatever the number of open
  streams. `LISTEN` needs a session connection: behind PgBouncer in transaction mode set `DIRECT_URL` to the
  database itself (the variable migrations already use).
- Any replica can serve any browser: an event published by a worker or another replica reaches all of them
  through PostgreSQL. No sticky sessions, no Redis.
- `realtime_events` keeps a day of events for reconnects; `prune()` deletes older rows. One row per event
  (statuses included) is small next to the message rows themselves.
- On serverless hosting a function cannot hold a stream for long: set `REALTIME_MAX_STREAM_SECONDS` below
  the platform's limit (e.g. 280 on Vercel Pro); reconnects are seamless. Polling still works everywhere.

## 2. The application (PWA) and phone alerts

- **Manifest** `src/app/manifest.ts` → `/manifest.webmanifest`: standalone, starts at `/app`, theme
  `#155eef`, shortcuts (Needs you, To approve, Money brief), icons drawn from Seso by
  `scripts/make-icons.ts` (sharp, which ships with Next.js) into `public/icons/`: any-purpose and maskable
  192/512 PNG, SVG, Apple touch icon, favicon, and a white monochrome badge for Android notifications.
- **Service worker** `public/sw.js`: caches only the public shell (`/offline.html`, icons, hashed
  `/_next/static/` files). Pages are always fetched from the network (they are private and live), falling
  back to the offline page; `/api`, the live streams, media and data are never cached. It shows push
  notifications and opens (or focuses) the right page when one is tapped. Registered from the dashboard in
  production builds only.
- **Install prompt** (`components/pwa/PwaClient.tsx`): uses `beforeinstallprompt` where the browser offers
  it, and on iPhone Safari explains Share → Add to Home Screen. "Not now" is remembered for 30 days (local
  storage, guarded).
- **CSP:** `worker-src 'self'` and `manifest-src 'self'` were added to `middleware.ts`; nothing else
  changed (scripts still need the per-request nonce).

### Web Push (no new dependency)

`lib/push/webpush.ts` implements RFC 8291 message encryption (aes128gcm, RFC 8188) and RFC 8292 VAPID with
`node:crypto` only. The test suite checks it byte for byte against the worked example in RFC 8291
Appendix A, decrypts round trips, and verifies the VAPID signature.

```bash
npx tsx scripts/vapid-keys.ts     # prints VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, VAPID_SUBJECT
```

Keep the keys stable: changing them invalidates every device's subscription. Without them, phone alerts
are off and the settings page says so.

| Alert | Sent from | Who gets it (role permission) | Default |
|---|---|---|---|
| A customer needs a person | `handoff()`; again from `escalateWaiting()` when still waiting | `inbox.reply` | on |
| Reply waiting for approval | `sendMessage(..., { draft: true })` | `inbox.reply` | on |
| Transfer to confirm | `transferProof()` | `payments.confirm` | on |
| Morning money brief | the `brief.build` job, after WhatsApp/email | `brief.read` | on |
| Every new chat | `handleInbound()` for a new conversation | `inbox.read` | off |

Only members who can open that business (all businesses, or it is in their list) are considered; each person
chooses their alerts at **Phone alerts** (`/app/notifications`), where they also turn this device on or
off, send a test and remove old devices. `alertTeam()` in `notify.ts` queues a `push.send` job (with a
dedupe key per event), so no request waits on push services. Subscriptions answered with 404/410 are
deleted; others after five failures in a row. In `dry-run` delivery mode alerts are recorded, not sent.
The playground's test chat never sends alerts. Lock-screen text says no more than the customer's name.

Tables: `push_subscriptions` (one row per device, unique endpoint; a device signing in as someone else
moves to them) and `notification_prefs` (per person).

## 3. Seso, with movements

`components/mascot-svg.ts` is the single source: one SVG with every expression, switched by
`data-mood` in plain CSS. Moods: `idle` (float and blink), `wave`, `thinking`/`typing` (dots),
`celebrate` (jump, both arms up, confetti), `sleeping` (closed eyes, "z z z"), `alert` (red antenna
with "!", head shake, raised hand). `prefers-reduced-motion` stops every animation and keeps the pose.
The CSS is added once in the root layout. `scripts/sync-widget-mascot.ts` copies the markup and CSS into
`public/widget.js` (a test fails if they drift).

Where he appears: the website chat launcher and header (waves when opened, types while the agent writes),
the inbox empty state (asleep at night in the business's time zone), the toasts, the thread's typing row,
the agent playground (thinking while it answers), the payment page (celebrates when paid, thinks while
confirming), the getting-started guide and the phone alerts page.

**Palette.** Brand blue moved from `#1d4ed8` to a brighter `#155eef` (white text 5.4:1, on the page
5.1:1), with a sky accent `#38bdf8` and a blue `bg-splash` gradient (every stop keeps white text above
4.5:1). In dark mode buttons use `#2563eb` (white 5.2:1) while brand-coloured text uses `--brand-text`
`#6ea8ff` (7.6:1 on the panels), so both pass AA.

## 4. Getting started (/app/welcome)

New sign-ups land on `/app/welcome`. Eight steps, each with its one-click action: connect WhatsApp,
Instagram or Facebook (Continue with Facebook), add products (quick add and CSV on the catalogue page),
payment details, rules and answers, try the playground, put the chat on your website, invite a teammate,
the money-brief WhatsApp number. Steps tick themselves from the business's data (`lib/welcome.ts`
`detectSteps`; the playground does not count as the website chat being live, starter answers don't count as
teaching); any step can be ticked by hand. Progress is saved per business (`onboarding_progress`), the guide
can be closed and reopened, and until it is finished or closed the inbox shows a progress card and the
sidebar a "Get started" item.

## Tests

- `tests/integration/realtime.test.ts`: NOTIFY payload limits; hub delivers only to the event's business;
  replay scoped by business; events from `conversations.ts`; playground flag; `/api/realtime` refuses
  missing or forged sessions, streams only the person's business, replays after `Last-Event-ID`, ignores a
  business cookie for a business the person doesn't belong to; widget stream filter and route (404, 422,
  CORS, no text or ids on the wire).
- `tests/unit/webpush.test.ts`: RFC 8291 vector, round trip, key validation, VAPID signature, headers, 410.
- `tests/integration/push.test.ts`: subscription CRUD and device moves, preferences, recipients by role,
  business access and choice, encrypted delivery and clean-up, dry-run, no keys, queued once per event.
- `tests/integration/welcome.test.ts`, `tests/unit/mascot.test.ts`, `tests/unit/live-rules.test.ts`.
- `tests/e2e/realtime-and-app.spec.ts`: the inbox shows a new WhatsApp chat (and its toast) without a
  reload while the stream is live; the stream needs a session; the widget shows Seso and uses its stream;
  manifest, icons, service worker, offline page and CSP; the guide and alert settings open.
