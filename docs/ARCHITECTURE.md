# Architecture

## How a message travels

1. **Webhook in.** Meta (WhatsApp, Instagram, Messenger), TikTok, an email provider or Telegram POSTs to
   `/api/webhooks/*`. The route checks the signature on the raw body (HMAC-SHA256 for Meta, HMAC-SHA256
   with timestamp for TikTok, a per-channel token for email and Telegram), stores the body in
   `webhook_events`, queues an `inbound.process` job and answers 200. Website chat posts straight to
   `/api/widget/<key>/messages`.
2. **Inbound job.** The channel adapter turns the platform's shape into `InboundMessage`, `InboundComment`
   or `StatusUpdate` (`src/lib/channels`). `handleInbound()` finds the channel, then the customer
   (by channel handle, then phone, then email, so one person is one record across channels), stores the
   message once (unique on channel + platform id; re-delivered webhooks are ignored), learns facts, cancels
   follow-ups that a reply makes pointless, emits `message.received`, and queues `agent.reply` with a short
   delay so a burst of messages gets one answer.
3. **Agent job.** `runAgent()` (`src/lib/agent/engine.ts`) loads everything for this one business and one
   customer (`context.ts`), then:
   - skips if the business switched the agent off or a person has taken the chat;
   - warns about pasted card details; notes prompt-injection attempts;
   - hands over at once for anger, refunds, legal, safety, a request for a person, or the business's own keywords;
   - asks the model (Claude with tool use, up to six tool calls) or, without a model, the rules engine
     (`offline.ts`); both act only through `tools.ts`;
   - checks the reply outside the model (`guardrails.ts`): links, amounts, payment claims, length;
     a failing reply is held back and the chat handed to a person;
   - queues the reply (`message.send`), and plans a gentle nudge if the chat goes quiet.
4. **Send job.** `deliver()` sends through the adapter, respecting the platform's 24-hour window (WhatsApp
   needs an approved template outside it). Retryable failures (429, 5xx, network) go back to the queue
   with backoff; permanent ones mark the message failed and the chat "needs you".
5. **Status updates** (delivered, read, failed) update the stored message.

## The agent's tools

`search_catalogue`, `search_knowledge`, `remember_fact`, `update_customer`, `check_availability`, `book`,
`create_order`, `send_payment_link`, `bank_transfer_details`, `pay_by_transfer`, `my_balance`, `request_reschedule`,
`auto_debit`, `schedule_follow_up`, `set_marketing_consent`,
`handoff_to_human`. Each runs inside the chat's business and customer; the model cannot name another.
Rules are enforced in the tool (discount caps, floor prices, instalment limits, approval thresholds,
booking capacity), not in the prompt.

## Money

`createOrder` prices from the catalogue; `paymentLink` creates a Paystack or Flutterwave link with the
business's own keys (or the test checkout in dry-run). Provider webhooks are verified by signature and then
by a server-to-server verify call; the amount is taken from the provider, never from the webhook alone.
`markPaid` is idempotent and transactional: payment, order balance and instalments, stock, the customer's
lifetime value and stage, then a thank-you, an after-sale follow-up, an `order.paid` event, and a
Conversions API event when the chat came from a Click-to-WhatsApp ad. Bank transfers are stored as
`pending_review` with the receipt; only a person confirms them. Personal account numbers, instalment collections,
auto-debit, refunds and receipts: [PAYMENTS.md](PAYMENTS.md).

## Background work

The `jobs` table is the queue (`src/lib/queue.ts`). `claim()` uses `FOR UPDATE SKIP LOCKED`; jobs with
the same `lock_key` (one conversation) run one at a time, oldest first; `dedupe_key` stops duplicates while
waiting; failures back off 15 s, 1 min, 4 min... up to 6 h, then the job is marked dead. A minute-by-minute
`sweep` queues due follow-ups and posts, builds morning briefs at each business's local hour, plans
birthday greetings, puts back jobs whose worker died, and prunes old rows.

## Data model (main tables)

`accounts` (the paying customer) → `businesses` (one owner can have several) → `channels`, `contacts`
(+ `contact_identities`, `contact_facts`), `conversations` → `messages`, `notes`; `products`, `knowledge`;
`orders`, `payments`; `booking_types`, `bookings`; `follow_ups`, `segments`, `broadcasts`; `posts`,
`ad_campaigns`; `briefs`; `api_keys`, `webhook_endpoints`; `partners`, `partner_leads`; `jobs`,
`webhook_events`, `audit_logs`, `rate_limits`, `usage`. Money is integer minor units (kobo).
