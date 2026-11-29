# Progress

## Summary (latest: 2026-11-29)

**Built.** All eight steps of the build order are done, tested and pushed to `claude/sales-robot-repo-setup-mfxgzv`. Nothing is on `main`.

1. **Unified inbox** for WhatsApp, Instagram and Facebook:
   - WhatsApp per-message costs tracked per client, plus a monthly budget per client.
   - Instagram and Facebook sender names are fetched automatically.
   - Photos, voice notes and documents show in the thread.
   - Templates can be sent when the 24-hour window is closed; chats can be assigned; "Mine" and "To approve" filters.
2. **AI replies:**
   - **Approval mode** (auto / approve sales / approve everything); new clients start on approve sales.
   - Drafts can be edited, and the agent learns from the edits; discarded drafts undo their payment link or booking.
   - Hand-over to a person, with an alert to the owner when a customer has waited too long.
   - A **business-scope guard** for WhatsApp's ban on general-purpose AI.
3. **Payments:**
   - Paystack and Flutterwave payments are double-checked with the provider before being marked paid; wrong currency or a short payment goes to a person.
   - Bank-transfer receipts sent on WhatsApp are filed for a person to check.
4. **Customer memory:** running summaries and one-click merging of duplicate customers.
5. **Morning brief:**
   - One combined brief per owner, even with several businesses.
   - It now goes through WhatsApp's template rules, and is sent free when the owner has messaged the business that day.
   - WhatsApp charges are included.
6. **Bookings linked to EJO:**
   - Bookings are emailed with a calendar invite to EJO's service mailbox.
   - EJO, or any system, can confirm, move or cancel through the API, and the customer is told.
   - Customers can reschedule or cancel by chatting.
   - EJO's service-due reminders and job-card moments reach Seseo (opt-in).
7. **Scheduled posting:** Instagram carousels and Reels (waiting for Meta to process videos), editing, "posted by hand" after a reminder, and a daily cap.
8. **TikTok:**
   - "Continue with TikTok", with tokens refreshed automatically.
   - Creator info is checked before each post, as TikTok requires; videos and photo posts are supported, and their status is followed until TikTok confirms them.
   - TikTok messages are beta.

**Also added:**
- "Continue with Facebook" connects Pages and their Instagram accounts and subscribes them to webhooks.
- Fixed four bugs that showed up in testing:
  - the website chat showed unapproved drafts to customers;
  - the dashboard could open the wrong business;
  - the agent offered "Buy now" on out-of-stock items;
  - two copies of a first message arriving at once created duplicate customers.
- Next.js upgraded to 15.5.29; production dependencies have 0 known vulnerabilities.

**Checks (all passing):** typecheck, lint, migrations in sync, 102 unit and integration tests on real PostgreSQL (15 files), and 12 browser tests on the production build.

**What's left:**
- Ads and LinkedIn (deferred, as you asked).
- One-click WhatsApp connection (needs Meta Tech Provider status).
- TikTok messages: they need TikTok partner access.
- Voice-note transcription, Paystack dedicated accounts, broadcasts (see `docs/ROADMAP.md`).
- A rare React hydration warning on `/app/customers` (no visible effect).

**What I need from you:** the decisions are in `DECISIONS.md`. Most urgent:
- **#2:** confirm the WhatsApp rate card for Nigeria (or set `WHATSAPP_RATES_JSON`).
- **#4:** whether to pass WhatsApp charges to clients at cost or with a margin.
- **#9:** confirm the email-to-EJO-support route for bookings, or ask for a direct EJO endpoint.
- **#12 and #14:** register the TikTok app and pass its audit; start Meta Tech Provider onboarding.

Accounts and keys needed for live use:
- a Meta app: `META_APP_ID`, `META_APP_SECRET`, `META_VERIFY_TOKEN`;
- approved WhatsApp templates: `money_brief`, `first_contact`, `booking_reminder`, `payment_reminder`, `follow_up`, `booking_update`;
- a TikTok developer app: `TIKTOK_CLIENT_KEY`, `TIKTOK_CLIENT_SECRET`;
- each client's Paystack/Flutterwave keys;
- an `ANTHROPIC_API_KEY`;
- SMTP settings.

---

## Build order (from the owner)

1. WhatsApp + Instagram + Facebook unified inbox
2. AI replies with human hand-over and approval mode
3. Payment links (Paystack / Flutterwave)
4. Customer memory
5. Morning brief
6. Booking flows linked to EJO
7. Scheduled posting
8. TikTok
Later: ads, LinkedIn.

## Log

### 1. Unified inbox (WhatsApp, Instagram, Facebook): done
- Already in place: one inbox with channel filters, take over / hand back, notes, customer panel, signed webhooks, re-delivery safe.
- Added: **WhatsApp per-message cost tracking** per client (Meta's own `pricing` on status webhooks × rate card → `messaging_costs` per business/month/category; shown in Settings and the brief).
- Added: statuses never go backwards (read → delivered out of order).
- Added: **Instagram/Facebook sender names** fetched from the Graph API (they arrive as bare ids).
- Added: **photos, voice notes, video, documents** viewable in the thread through a private media route (WhatsApp media is fetched with the business's token; files are sandboxed).
- Added: **template sender** when WhatsApp's 24-hour window is closed; **assign to a teammate** and a **Mine** filter; **blue ticks** when a person opens a WhatsApp chat.
- Tests: `tests/unit/whatsapp-costs.test.ts`, `tests/integration/inbox.test.ts`.

### 2. AI replies, hand-over and approval mode: done
- **Approval mode** per business: `auto`, `approve_sales` (orders, payment links, bank details, bookings wait for a person) or `approve_all`. Drafts appear in the thread with Approve & send / edit / Discard, and under a "To approve" inbox filter with a badge.
- Discarding (or a newer customer message replacing) a draft **undoes what it set up**: the payment link expires, its reminders are cancelled, a booked slot is freed.
- Edited drafts become **suggested answers** the agent learns from after approval.
- **Business scope guard** (WhatsApp's ban on general-purpose AI): homework, essays, code, trivia, advice etc. get a polite refusal in the customer's language without calling the model; the system prompt also restricts scope.
- **Escalation**: the owner is told once (WhatsApp + email) when a handed-over customer waits longer than the business's limit.
- Follow-ups also become drafts in approve_all mode.
- Tests: `tests/integration/approval.test.ts`, scope/approval unit tests.

### 3. Payment links (Paystack / Flutterwave): done
- Links with each business's own keys; webhooks verified (Paystack HMAC-SHA512, Flutterwave verif-hash) and then **re-verified with the provider's API**; the amount comes from the provider, never the webhook.
- New checks: the reference must belong to that provider; **wrong currency** or **short payment** goes to a person (pending review) instead of being marked paid; retried webhooks change nothing.
- New: **transfer receipts on WhatsApp**: a picture/PDF sent while an order is unpaid is filed under "Transfers to confirm", the customer is told it's being checked (in their language), the owner is alerted. The agent never confirms a transfer.
- Tests: `tests/integration/payments.test.ts` drives the real webhook routes with Paystack/Flutterwave's APIs simulated.
- Needs from you: each client's Paystack/Flutterwave keys (entered in Settings, stored encrypted) and the webhook URLs pasted into their dashboards.

### 4. Customer memory: done
- Already: facts learned from every message (name, phone, email, birthday, city, budget, colour, quantity, timing, company) and through the agent's `remember_fact` tool; sensitive data refused (NDPA); one customer across channels by phone/email.
- New: **running summary** per customer, refreshed 10 minutes after the agent replies (the model writes it when a key is set; otherwise built from facts and orders), plus a "Rewrite the summary" button.
- New: **merge duplicates** (same person on Instagram and WhatsApp): suggested matches by phone, email or name; merging moves conversations (combining same-channel threads), identities, facts, orders, payments, bookings and follow-ups; future messages land on the kept record.
- Tests: `tests/integration/memory.test.ts`.

### 5. Morning brief: done
- Already: collections vs same day last week, what's owed, overdue instalments, transfers to confirm, chats by channel, agent share, hand-overs, best seller, top source, bookings, birthdays, posts, ad spend; written by the model when a key is set; stored per day; page with history and "Build now".
- New: **one brief per owner** across all their businesses (grouped by recipient) with a combined total.
- New: fixed the WhatsApp delivery: template variables can't contain line breaks, so the brief is flattened for the template; when the owner has messaged the business in the last 24h it goes as a **free normal message**.
- New: WhatsApp charges this month appear in the brief; the brief links to the full page.
- Tests: `tests/integration/brief.test.ts`.

### 6. Booking flows linked to EJO: done
- Bookings made in **approval mode** are held as "requested" and only confirmed (and announced) when a person approves the reply.
- Each booking type can **email every booking, move and cancellation with a calendar invite** to an address, meant for EJO's service mailbox (becomes an EJO support request; one thread per booking reference).
- **API for EJO** (or anything else): `GET/PATCH /api/v1/bookings/<reference>` to confirm, move, complete, mark no-show or cancel; the customer is told in their chat.
- Customers **reschedule or cancel by chatting**; reminders move with the booking. New agent tools: `my_bookings`, `reschedule_booking`, `cancel_booking`.
- New webhook `booking.updated`.
- **EJO side** (branch `claude/sales-robot-repo-setup-mfxgzv` in ejo100): service-due reminders also go to Seseo, which offers a slot on WhatsApp (plus the earlier ready-for-collection and checkout links). All no-ops until configured.
- Tests: `tests/integration/bookings-ejo.test.ts`.

### 7. Scheduled posting: done
- Already: schedule posts for Instagram, Facebook Pages, TikTok and LinkedIn; AI caption drafts from the catalogue; "Publish now"; per-channel results; reminder mode with the caption sent to the owner.
- New: **Instagram carousels** (up to 10 pictures/videos) and **video processing**: waits until Meta finishes processing before publishing; a broken file fails clearly, a slow one is retried by the queue. Published posts link to their Instagram permalink.
- New: **edit** drafts, scheduled and failed posts; **"Posted ✓"** to record a post made by hand after a reminder; **daily posting cap** per account (`DAILY_POST_LIMIT`, default 25); only public https media links accepted.
- Tests: `tests/integration/posts.test.ts`.

### 8. TikTok: done (posting); messages are beta
- **"Continue with TikTok"** sign-in (OAuth, signed state bound to the browser); tokens stored encrypted and **refreshed automatically** (TikTok tokens last 24 hours).
- Posts follow TikTok's required flow: **creator info first**, then post with a privacy level TikTok offers that account (private until the app is audited), respecting the account's duet/stitch/comment settings.
- **Videos and photo posts** (up to 35 pictures). Publishing is asynchronous: Seseo follows the status every 30 s for up to 30 minutes and also takes TikTok's `post.publish.*` webhooks; finished posts link to the video.
- Remind mode stays the default until TikTok audits the app (DECISIONS.md #12). DMs/comments via TikTok's Business API are beta (#13).
- Tests: `tests/integration/tiktok.test.ts`.
- Needs from you: a TikTok developer app (client key/secret in `TIKTOK_CLIENT_KEY`/`TIKTOK_CLIENT_SECRET`, redirect URI `<APP_URL>/api/oauth/tiktok/callback`) and its audit.

### Verification pass after steps 1–8
- Full browser suite on a production build: 12 tests, including a new **approval-mode test** (agent drafts → owner edits and approves → customer receives it).
- Bugs found by the tests and fixed:
  - the **website chat showed unapproved drafts** to the customer (now hidden, together with discarded/failed replies; no endless "typing…" while a draft waits);
  - the agent's own history could include an unsent draft (now excluded);
  - with no business picked, the dashboard could open a **different business** after data changed (now always the oldest first);
  - the agent offered **"Buy now" on out-of-stock items** (now says it's out of stock, suggests an in-stock alternative in the same category, remembers they're waiting).
- Known, not fixed: a rare React hydration warning (#418) on `/app/customers`, seen in 2 of ~6 full runs, never in isolation or in development mode; no visible effect. CI retries once.

### Extra: one-click connection for Facebook Pages and Instagram
- **"Continue with Facebook"**: long-lived token, the Pages the owner ticked on Facebook's screen, each Page **subscribed to the webhooks automatically**, Messenger + linked Instagram channels saved with tokens encrypted; reconnecting updates rather than duplicates; a Page owned by another business is refused.
- Channels page now opens with one-click buttons for Facebook/Instagram and TikTok.
- WhatsApp one-click (Embedded Signup) needs Meta Tech Provider status (DECISIONS.md #14).
- Tests: `tests/integration/meta-connect.test.ts`.

### Extra: WhatsApp budget per client
- Monthly budget (US$) per business in Settings, with a progress bar. At **80%** the owner is alerted once a month (WhatsApp + email). At 100% **paid templates pause** (the message is marked failed with the reason, the chat flagged for a person); **replies inside the 24-hour window are never blocked**.
- Test in `tests/integration/inbox.test.ts`.
