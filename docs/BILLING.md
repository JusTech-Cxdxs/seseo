# Billing: Seseo selling itself

Seseo bills its own customers with **Seseo's own Paystack account** (`PLATFORM_PAYSTACK_SECRET`). This is
separate from the businesses' Paystack/Flutterwave keys, which only ever collect their customers' money.
All amounts are kobo integers; prices are VAT-exclusive.

## Plans (src/lib/pricing.ts)

| Plan | Price (before VAT) | Businesses | Agent replies / month | Channels |
|---|---|---|---|---|
| Trial (30 days) | free | 3 | 1,000 | all |
| Starter | ₦45,000 / month | 1 | 1,500 | WhatsApp, Instagram, Facebook, website chat |
| Growth | ₦150,000 / month | 10 | 10,000 | all |
| Enterprise | ₦2,500,000 licence (outright or instalments) + 30-day guided pilot | 50 | 50,000 | all |

VAT is a separate invoice line: 7.5% by default (`PLATFORM_VAT_PERCENT`; `0` removes it). Accounts referred by
a partner are priced at list + the partner's markup (the same prices the partner's page shows).

## Where an account stands

One `account_billing` row per account (created at first use, or by the sweep). The status is worked out from
dates and unpaid invoices every time it is read (`evaluate()` in `src/lib/billing/core.ts`), so it is right
even if the sweep runs late:

```
trialing ──trial ends unpaid──▶ past_due ──7 days──▶ read_only
pilot (Enterprise, 30 days) ──deposit unpaid when the pilot ends──▶ past_due ──▶ read_only
active ──month ends unpaid / an instalment is overdue──▶ past_due ──▶ read_only
any ──paid──▶ active          cancelled (paid period over after "cancel") = read_only
comped: never changes (the demo and accounts that had a plan before billing existed)
```

- **past_due**: everything works; a banner counts down the grace days (`PLATFORM_GRACE_DAYS`, default 7); email.
- **read_only / cancelled**: the agent pauses (`runAgent` skips), people can't send from the inbox
  (`sendMessage` refuses author "human"), the agent's follow-ups are kept as drafts; every chat stays readable.
  Paying the overdue invoice switches everything back on at once.
- Banners appear across the dashboard for trial ending (last 7 days), pilot, overdue, read-only and reply usage.

## Subscriptions (Starter, Growth)

1. The owner picks a plan on **/app/billing** (`billing.manage`, owners only). An invoice is created and the
   owner goes to Paystack's checkout (`/transaction/initialize`, reference = invoice reference). In dry-run the
   checkout is Seseo's test page `/app/billing/pay/<ref>`, which also saves a test card.
2. Paystack calls **`/api/webhooks/platform-paystack`**. The `x-paystack-signature` header must be the
   HMAC-SHA512 of the raw body with `PLATFORM_PAYSTACK_SECRET`; anything else is a 401. `charge.success` is
   then **verified with Paystack** (`/transaction/verify`): the amount and currency come from that call, never
   the webhook. Coming back from checkout (`/app/billing?reference=…`) verifies at once too.
3. Paid: the plan starts (days left on the trial are kept), the reusable card authorization is saved
   **sealed** (only brand/last 4/expiry are shown), a receipt is emailed, partner commission is recorded.
   Replays change nothing.
4. **Renewals**: at the end of each month the sweep creates the next invoice and, if the owner allows
   auto-charge and a card is saved, charges it with `/transaction/charge_authorization` (once a day, up to 4
   tries). A failure emails the owner and the grace clock runs from the end of the paid period.
5. Upgrades are invoiced now and start when paid; Growth → Starter takes effect at the next renewal and is
   refused while the account has more businesses than Starter allows. "Cancel at the end of this period" keeps
   the paid days, then the account becomes read-only.

Optional: set `PLATFORM_PAYSTACK_PLAN_STARTER` / `_GROWTH` to Paystack plan codes and the checkout creates a
Paystack subscription instead (accounts with no partner markup). Seseo then handles `subscription.create`
(stores the subscription code), `subscription.disable` / `subscription.not_renew` (cancel at period end),
`invoice.payment_failed` (owner told; grace) and the renewal `charge.success` events Paystack sends with its own
references (matched by Paystack customer code). Seseo does not charge those accounts itself.

## Enterprise licence and instalments

The owner chooses **outright** or **deposit + monthly instalments** (deposit 20–90%, default 40%; 1–12 months,
default 3). The 30-day guided pilot starts immediately; the deposit (or the full price) is due when the pilot
ends and each instalment a month apart. Every payment is its own invoice (`platform_invoices`, kind `licence`),
created up front with its own VAT line; the schedule is kept on the `licences` row. When all are paid the
licence is `paid` (perpetual).

Reminders by email: 7 days before, the day before, on the due date, and 3 days late (each once). With a saved
card and auto-charge on, the card is charged on the due date. An instalment unpaid 7 days after its due date
makes the account read-only until it is paid.

## Invoices

`/app/billing` lists every invoice; `/app/billing/invoices/<id>` is the printable invoice (Print → Save as PDF
prints only the invoice) and `/app/billing/invoices/<id>/download` gives a standalone HTML file. Numbers are
`SES-<year>-<sequence>` from a database sequence. Seller details come from `PLATFORM_LEGAL_NAME`,
`PLATFORM_ADDRESS`, `PLATFORM_TIN`, `PLATFORM_BILLING_EMAIL`. Only the account's owner can open them.

## Plan limits

- **Businesses**: `addBusiness` refuses above the plan's limit.
- **Channels**: connecting a channel kind the plan doesn't include is refused (manual connect and TikTok sign-in).
- **Agent replies** are counted per account per month (sum of `usage.ai_replies` over its businesses). At 80%
  and 100% the owner is told once a month (WhatsApp + email through `notifyOwner`). **Above 100% the soft cap**:
  the agent keeps answering, but every reply becomes a draft that a person approves (the safest choice:
  nothing is lost and nothing unchecked goes out). The business's own reply-mode setting is not changed, so it
  goes back to normal next month or as soon as the account upgrades.

## Partners (resellers)

- **Referral**: a visit to `/p/<slug>` or `/signup?partner=<slug>` sets the `seseo_partner` cookie for 60 days
  (first partner wins); the signup form's own field still overrides. Only an active partner is credited
  (`accounts.partner_id`), slugs case-insensitive.
- **Page builder** (`/partners/dashboard`): brand, headline, about, colour and accent, WhatsApp, button text,
  three testimonials, markup %, **logo and hero image uploads**. Images are stored in `partner_assets` and
  served from `/p/<slug>/logo` and `/p/<slug>/hero` with the right content type, `nosniff` and a sandboxing CSP.
  PNG, JPEG and WebP are recognised by their bytes; SVG is accepted only when it has no scripts, event
  handlers, links, external references, embedded content or entities (otherwise refused, never "cleaned").
  Logo ≤ 512 KB, hero ≤ 900 KB.
- **Earnings**: each paid invoice of a referred account creates one `partner_commissions` row:
  commission = `commission_percent` (default 20%) of the list price, capped per referred account at
  `partners.commission_cap` or `PLATFORM_COMMISSION_CAP` (default ₦1,000,000), **plus the partner's markup in
  full** (not capped: it is their own money on top). Suspended partners earn nothing new.
- **Payouts**: the partner requests the whole available balance (minimum `PLATFORM_MIN_PAYOUT`, default
  ₦5,000) with bank name, 10-digit NUBAN and account name; bank details are sealed. A platform admin approves,
  pays by transfer and marks it paid with the reference; rejecting returns the money to the balance.
- The dashboard shows leads, sign-ups, earnings by month, each payment, the balance and payouts.

## Platform admin console (/admin)

For `users.is_platform_admin` only; everyone else gets a 404. Accounts (plan, status, MRR, trial end, paid
until, businesses, partner, unpaid, last activity), revenue (MRR, licence revenue, outstanding instalments,
overdue, VAT, commission owed), partners (approve/suspend, commission % and cap) and the payouts queue.
No impersonation: read-only views plus those decisions, each audited.

## Background work

The minute sweep queues a `billing.sweep` job every 5 minutes: billing rows for new accounts, renewal
invoices, saved-card charges, instalment reminders, status changes (past_due, read_only) with emails, and usage
notices.

## Configuration

See `.env.example`: `PLATFORM_PAYSTACK_SECRET`, `PLATFORM_PAYSTACK_PLAN_STARTER`, `PLATFORM_PAYSTACK_PLAN_GROWTH`,
`PLATFORM_VAT_PERCENT`, `PLATFORM_GRACE_DAYS`, `PLATFORM_TRIAL_DAYS`, `PLATFORM_PILOT_DAYS`,
`PLATFORM_COMMISSION_CAP`, `PLATFORM_MIN_PAYOUT`, `PLATFORM_LEGAL_NAME`, `PLATFORM_ADDRESS`, `PLATFORM_TIN`,
`PLATFORM_BILLING_EMAIL`. In Paystack (Seseo's account) set the webhook URL to
`<APP_URL>/api/webhooks/platform-paystack`.

## Tests

`tests/integration/billing.test.ts`: signed webhook flow and replays, short payments refused, Paystack
subscription events, failed renewal → grace → read-only → paid, unpaid trial, instalment schedule, reminders
and due-date card charge, licence completion, business/channel/reply limits (the agent's reply becomes a
draft), referral cookie and partner credit, commission + markup and the per-deal cap, payouts and admin-only
decisions, admin 404s, image validation and serving.
