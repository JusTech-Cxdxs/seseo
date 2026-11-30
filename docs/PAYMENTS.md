# Payments: collecting money without the owner being there

> "Collecting payments without you having to always be active… people pay instalmentally."

Seseo collects money through each business's **own** Paystack or Flutterwave account. Money never passes
through Seseo. Three rules hold everywhere:

1. **Nothing is marked paid without the provider's verify call or a person.** Webhooks are signature-checked
   and then re-verified server to server. The amount always comes from the verify call, never from the webhook.
2. **Every handler is idempotent.** Retried webhooks, re-run jobs and double clicks change nothing. Payment
   references are unique, and instalment actions are claimed in `instalment_events` before they happen.
3. **Money is integer kobo.** Instalment progress is derived from the order's `paid` (see
   `src/lib/payments/schedule.ts`).

Code: `src/lib/payments/` (`virtual-accounts.ts`, `collections.ts`, `refunds.ts`, `receipts.ts`,
`schedule.ts`, `api.ts`), with `src/lib/sales.ts` (`markPaid`, `confirmFromProvider`, `paymentLink`).

## 1. Personal account numbers (dedicated virtual accounts)

Nigerian customers like to pay by bank transfer, and fake transfer alerts and edited receipts are common.
With **personal account numbers** switched on (Orders & payments → Instalment book → Collection rules), each
customer can get their own NUBAN. A transfer into it is matched to their order automatically, so there are no
receipts to check.

**Consent first.** The agent never creates an account on its own. `pay_by_transfer` first returns "ask"; the
customer sees *"Shall I create a personal account number just for you?"* with Yes/No buttons. Only a clear yes
calls it again with `consent=true`. The consent time and message id are stored on `virtual_accounts`, with an
audit entry. The customer's full name (first and last) is needed. BVN is **never** asked for in chat.

**Paystack** (`virtualAccountProvider = paystack`):

1. `POST /customer` (email or a per-customer placeholder, first/last name, phone) gives the customer code.
2. `POST /dedicated_account` with `preferred_bank` (`wema-bank`, `titan-paystack`; `test-bank` with test keys).
   - If the account number comes back, the account is `active` and the customer gets it in chat.
   - "In progress" means `pending` until `dedicatedaccount.assign.success` (active, customer told) or
     `dedicatedaccount.assign.failed` (failed, owner told).
   - "Customer validation required" (some business categories) means `needs_validation`, with Paystack's
     message shown to the owner and a plain explanation. When `customeridentification.success` arrives, Seseo
     asks for the account again. `customeridentification.failed` keeps it in `needs_validation` with the reason.

**Flutterwave** (`virtualAccountProvider = flutterwave`) works behind the same functions: `POST
/virtual-account-numbers` with `is_permanent: true` and a `tx_ref` stored as `provider_ref`. Flutterwave
requires a BVN for permanent accounts. Seseo doesn't collect one, so it usually ends in `needs_validation`
with Flutterwave's message (see open decisions). Transfers arrive as `charge.completed` carrying the account's
`tx_ref`. They are verified with `GET /transactions/{id}/verify` and recorded as `FLW-<id>`.

**Reconciliation** (`reconcileVirtualTransfer`) for `charge.success` with `channel = dedicated_nuban`:

1. If the provider reference is already recorded, nothing happens (`already`).
2. Verify with Paystack. If it isn't successful, or Paystack doesn't know it, it is **refused and nothing is
   recorded**. This blocks replayed or forged "alerts". The verified `channel` must be `dedicated_nuban`.
3. Find the account by the receiving account number (or customer code). If the account is unknown or the
   currency is wrong, the money is recorded as `pending_review` and the owner is told.
4. Match among the customer's open orders, oldest first:
   - **by amount**: the next instalment's remaining amount, or the whole balance;
   - **then by narration**: it contains an order reference;
   - **otherwise the oldest open order**;
   - with no open order, the payment has no order and all of it becomes **credit**.
5. `markPaid`:
   - **under-payment**: a part payment, and instalments fill oldest first;
   - **over-payment**: the order is capped at its total and the extra goes to `credit_ledger`;
   - the customer gets a thank-you with the balance, the next due date and a **receipt link**; the owner gets a
     WhatsApp/email note.

Credit is used automatically by the daily collection run when an instalment is within 3 days or late, as a
`credit` payment that is not counted twice in lifetime value.

When personal account numbers are off, or not available for a customer, `pay_by_transfer` gives the
business's own bank account. The receipt is then checked by a person under *Transfers to confirm*, as before.

## 2. Instalment collections

Orders with a schedule (`orders.schedule`: `{due, amount, paid, paidAt, lateFee, lateFeeWaived,
originalDue}`) are handled by `runCollections(businessId)`. The sweep queues `collections.run` once a day per
business with open plans, from 08:00 local time (`collection_settings.last_run_day`).

| When (local day) | What happens |
|---|---|
| 3 days and 1 day before | Reminder: statement, then how to pay (card to be charged, their account number, or a Paystack/Flutterwave link for **exactly** the next instalment) |
| Due date (and later, if never tried) | Card auto-debit, if the customer agreed |
| 1, 3 and 7 days late | Reminder marked overdue, with a link, plus "If you need more time, just reply here." |
| N days late (setting) | Late fee, once per instalment, **only if switched on** (off by default): % of the instalment + flat |

- Reminders are `payment_reminder` follow-ups with fixed text. Inside WhatsApp's 24-hour window they are free
  messages. Outside it they need the channel's `payment_reminder` utility template, or they are skipped with
  the reason shown (unchanged follow-up rules). They are cancelled when the order is paid. Each is claimed in
  `instalment_events` (`remind:-3`, `remind:+7`...), so it is never sent twice. A reschedule re-arms them for
  the new date.
- **Statement:** *"You've paid ₦20,000 of ₦50,000 for order SO-2026-ABC; next ₦15,000 due 5 Dec."*

**Card auto-debit (Paystack `charge_authorization`):**

- After a **verified** card payment with a reusable authorization, the card is stored in `card_authorizations`.
  The `authorization_code` is sealed with AES-GCM; only the brand, last 4 digits and bank are ever shown. If the
  order still has instalments, the customer is asked *"Would you like us to charge your visa card ending 4081
  (GTBank) automatically…?"* with Yes/No buttons. Only a yes (`auto_debit` tool) sets `consent_at`.
  "Stop auto-debit" turns it off.
- On the due date the run queues `autodebit.charge`. The attempt is claimed first (`autodebit:<n>`), so a
  crashed or retried job never charges twice. It is skipped while an earlier charge is still processing.
- A `success` is counted only after `confirmFromProvider` verifies it. `send_otp`/`pending` wait for the webhook.
- On failure the payment is marked failed with the gateway's reason. Retries come after **24 h** and then
  **72 h**. The customer gets a link after the first and the last failure. After the third failure the owner is
  told and retries stop. A network error or 5xx is verified before it is treated as failed.

**Rescheduling and waivers:**

- **Owner** (Instalment book → Plans → Edit schedule, permission `payments.confirm`): move a due date (today
  up to a year ahead, reason required) or waive a late fee (reason required). Each change is in the audit log
  and shown under the plan.
- **Customer via the agent** ("can I pay the rest next month?"): `request_reschedule` is allowed only within
  *the agent may move a due date by up to N days*, *N times per order* (default 0: a person decides). Anything
  outside that is handed to a person. The audit actor is `ai`.

**Owner view:** `/app/sales?tab=instalments` shows due this week, overdue (days late, late fee),
collected in the last 30 days, every plan with its schedule editor and history, customer account numbers
with their status and what to do, and the collection rules.

## 3. Refunds

Refunds are started only by a person with **`payments.confirm`**, on the Payments tab, with an amount and a
**reason**. The agent hands refund requests over and never refunds.

- **Paystack:** `POST /refund {transaction, amount}`. `refund.processed` marks the refund done.
  `refund.failed` puts the money back on the order (total, paid, schedule and lifetime value) and alerts the owner.
- **Flutterwave:** `POST /transactions/{id}/refund {amount}` (the transaction id comes from the verified payment).
- **Transfer, cash, POS:** recorded as `manual`, and the business pays the money back itself.
- **Full refund** of what was paid: the order becomes `refunded`.
- **Part refund:** the order's total and paid both go down. The amount comes off the instalments already paid,
  so nothing refunded is owed again and future instalments are unchanged.
- In every case the payment becomes `refunded` or `part_refunded`, lifetime value goes down, an audit entry is
  written, and the customer is told.

## 4. Receipts

`/r/<payment reference>?t=<token>` is a public, printable page (Print / save as PDF). The token is an HMAC of
the reference with the server secret, so it can't be guessed; without it the page returns 404. The page shows
the business logo (https) or initial, the name, items, discount, refunds or late fees, the amount paid, the
method (card, auto-debit, personal account number, transfer…), paid so far, the balance and the next due date.
The link is added to every thank-you message after a payment, and to the Payments table.

## 5. The agent

| Customer says | Tool | Offline rules |
|---|---|---|
| "How much do I still owe?" / "my balance" | `my_balance`: statement per open order + credit | yes |
| "Send your account number" / "I want to transfer" | `pay_by_transfer`: personal account (consent first) or the business account | yes (Yes/No buttons) |
| "Can I pay the rest next month / next week / in 10 days?" | `request_reschedule`: within the rules, else `handoff_to_human` | yes |
| Yes/no to auto-debit, "stop auto-debit" | `auto_debit` | yes (buttons) |
| "Refund" | hand-over (guardrail) | yes |

The prompt lists each open order's next instalment and the business's collection rules. All amounts the
agent quotes come from tools, so the outgoing amount check still applies. `pay_by_transfer` needs approval in
"approve sales" mode, like bank details.

## Webhooks to configure (per business)

- Paystack, Settings → API Keys & Webhooks: `<APP_URL>/api/webhooks/paystack/<businessId>`. It receives
  `charge.success`, `dedicatedaccount.assign.*`, `customeridentification.*` and `refund.*`.
- Flutterwave, Settings → Webhooks, with the secret hash: `<APP_URL>/api/webhooks/flutterwave/<businessId>`.
- WhatsApp: approve a **utility** template for `payment_reminder` and set it on the channel, so reminders
  reach customers outside the 24-hour window.

## Test mode

With `SESEO_DELIVERY=dry-run` (default outside production):

- payment links open the test checkout;
- account numbers are simulated (`99…`, "Test Bank");
- auto-debit succeeds without calling Paystack;
- refunds of test payments complete at once.

## Tests

- `tests/integration/virtual-accounts.test.ts`: consent → creation, validation flow, assign webhooks,
  matching by amount and by narration, over- and under-payment, credit, idempotency, unverifiable or forged
  transfers refused, unknown account sent for review, Flutterwave.
- `tests/integration/instalments.test.ts`: reminder schedule (once each), the link for exactly the next
  instalment, the guardrail-checked send, late fee off by default then on and waived, credit, auto-debit
  consent, success, failure, retry and give-up, statements, customer and owner reschedules.
- `tests/integration/refunds.test.ts`: full, part, failed-later, refused, Flutterwave, manual, permissions.
- `tests/unit/schedule.test.ts`: allocation, next instalment, statements, fees, dates, part-refund trimming.
- `tests/e2e/payments.spec.ts`: owner instalment book, reschedule with audit, rules, test payment, receipt
  (and 404 without the token), part refund.
