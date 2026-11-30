# Progress

## Summary (latest: 2026-11-30)

**Everything from the original recording is now built**, on top of the eight-step build order. It was built by seven parallel workers, then merged, re-tested together and pushed to `claude/sales-robot-repo-setup-mfxgzv`. Nothing is on `main`.

| From the recording | Where |
|---|---|
| All chats (WhatsApp, Instagram, Facebook, TikTok, **LinkedIn**, email, website) in one dashboard, answered by the agent | Inbox; LinkedIn comments and lead forms (`docs/CHANNELS.md`) |
| Sells, sends payment links, collects money without you being active | Payments + **personal account numbers that match transfers by themselves**, **instalment reminders and card auto-debit**, refunds, receipts (`docs/PAYMENTS.md`) |
| Knows every customer (birthday, preferences) and when to call a person | Customer memory, summaries, merging; hand-over and approval mode |
| Money brief every morning / how the business is performing | Money brief + **Performance dashboard** with funnel, agent speed, channels, products, CSV (`/app/performance`) |
| Running ads with your AI agent, retargeting people who paid | **Meta ads engine**: WhatsApp-click campaigns, buyer and lookalike audiences, AI copy, approval before spend, spend cap, ROAS (`docs/ADS.md`) |
| Distribution: scheduled posts, reminders | Posting + **broadcasts** (consent, cost, budget) + **AI content calendar** with Nigerian dates (`docs/DISTRIBUTION.md`) |
| Real-time, web or "the application itself", premium mascot with movements, splash of blue | **Live inbox**, installable **phone app with push alerts**, **animated Seso**, new brighter blue, **getting-started guide** (`docs/REALTIME_AND_APP.md`) |
| Selling for ₦2.5m outright or in instalments, 1-month pilot | **Seseo billing**: plans, licence with instalments, pilot, invoices with VAT, plan limits (`docs/BILLING.md`) |
| Resellers: upload logo, add your own price on top, earn up to ₦1m commission | **Partner programme**: logo upload, page builder, automatic commission with cap, payouts; **JusTech admin console** at `/admin` |
| Voice notes (common in Nigeria) | **Voice-note transcription** (any Whisper-style provider) |

**Checks on the merged code (all passing):** typecheck, lint, migrations in sync, **269 unit and integration tests** on real PostgreSQL, **22 browser tests** on the production build.

**Bugs fixed during the merge:**
- short-notice bookings got no reminder;
- follow-ups read "reminder about about…";
- a browser test could pick the wrong chat.

**What I need from you:** `DECISIONS.md` now has 26 entries. The new ones (#17 to #26) cover:
- LinkedIn approval;
- dashboard definitions;
- broadcast rules;
- the voice provider;
- ad consent and approval;
- VAT on ₦2.5m and when the licence is paid;
- commission rules;
- phone-alert keys;
- account numbers;
- instalments.

Accounts and keys for live use:
- Meta: the app with `ads_management` Advanced Access, plus WhatsApp templates;
- TikTok: the app and its audit;
- LinkedIn: the app plus the Lead Sync product;
- Paystack: Seseo's own key plus each client's keys;
- a transcription provider;
- VAPID keys;
- an Anthropic key;
- SMTP.

**Not built:**
- one-click WhatsApp connection (needs Meta Tech Provider status);
- TikTok direct messages (partner access);
- the separate "edit video by chatting" product from the end of the recording, which is a different product from Seseo.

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
