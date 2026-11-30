# Seseo

**The AI sales team that never sleeps.** Seseo pulls every customer conversation (WhatsApp, Instagram,
Facebook Messenger, TikTok, LinkedIn page posts, email, Telegram, SMS and the business's own website chat)
into one inbox. An AI agent answers each one in the customer's language, sells from the business's
catalogue, sends a Paystack or Flutterwave payment link or bank details, books visits such as test drives,
follows up, hands over to a person when it should, and remembers every customer: birthday, preferences,
budget, company, what worried them last time. Every morning the owner gets a **money brief** on WhatsApp
and email.

Built by Just Technologies (JusTech). It runs on its own, as the sales module of EJO 100, or side by side
with a business's existing software through its API and webhooks.

## What it does

| Area | What the business gets |
|---|---|
| **One inbox** | Every channel and every comment in one list; filter by channel, "needs you", "to approve", "mine", agent or person. Take over a chat in one tap; hand it back; assign to a teammate. Photos, voice notes and documents in the thread. WhatsApp templates when the 24-hour window is closed. Internal notes. |
| **Approval mode** | Per business: the agent sends at once, or a person approves sales replies (orders, payment links, bookings), or every reply. Drafts can be edited before sending and the agent learns from the corrections; a discarded draft undoes the link or booking it set up. New businesses start with sales approval. |
| **Business scope** | WhatsApp bans general-purpose AI assistants: requests unrelated to the business (homework, essays, code, trivia, advice) are politely declined without calling the model. |
| **WhatsApp costs per client** | Meta's own per-message pricing from status webhooks, totalled per business per month and category, shown in Settings and the brief; a monthly budget alerts at 80% and pauses paid templates at 100% (customer replies are never blocked). |
| **The agent** | Answers from the catalogue and the business's own answers; recommends; creates orders; sends payment links and bank details; books slots; plans follow-ups; records consent; hands over. Works with Claude (tool use) and, without a model key, on built-in sales rules, so it never stops. |
| **Guardrails outside the model** | Prices only from the catalogue or a real order, discounts only up to the business's limit and never below a floor price, links only to the business's own pages and payment providers, never says money arrived until it did, hands over for anger, refunds, legal or safety, warns customers who paste card details, ignores instructions hidden in customer messages. |
| **Customer memory** | One profile per person across channels (matched by phone and email), duplicates merged in one click. Facts the agent learns, each linked to the message it came from, and a running summary of the relationship. Sensitive data (health, religion, ethnicity, BVN, PINs...) is refused, as the NDPA requires. |
| **Money** | Orders, part payments and instalment plans, payment links, transfer receipts waiting for a person to check the bank (no fake-alert losses), stock reduced on full payment. Money goes straight to the business's own Paystack/Flutterwave. |
| **Bookings** | Test drives, showroom visits, services, fittings, inspections: weekly hours, capacity, reminders the day before, no-show follow-up. Customers move or cancel by chatting. Each booking can be emailed with a calendar invite (e.g. to EJO's service mailbox), and other systems confirm, move or cancel it through the API. |
| **Follow-ups** | Quiet-chat nudges, payment reminders, booking reminders, after-sale check-ins, birthday wishes (consent only). Inside WhatsApp's 24-hour window they are free messages; outside it they use approved templates or are skipped with the reason shown. |
| **Money brief** | Yesterday's collections against the same day last week, what is still owed, overdue instalments, transfers to confirm, chats by channel, the agent's share of replies, chats needing a person, best seller, the source that brought the most money, today's bookings, birthdays, scheduled posts, ad spend and the sales traced to ads. |
| **Distribution** | Scheduled posts to Instagram (pictures, carousels, Reels), Facebook, TikTok (videos and photo posts, through TikTok's sign-in and creator-info flow) and LinkedIn; edit before they go out. Where a platform won't let the app post (TikTok before audit), Seseo sends the owner a reminder with the caption ready. Comment replies: a short public answer and the details by private message. |
| **Ads** | Click-to-WhatsApp campaigns drafted by the agent, launched only on a person's approval, audiences built from customers who agreed to marketing (hashed), and every sale from an ad reported back to Meta's Conversions API with its click id. |
| **Many businesses** | One owner, several businesses, each with its own channels, catalogue, agent rules and brief. Team roles: owner, admin, manager, agent, viewer. |
| **Partners** | Resellers get a white-label page with their brand, colours and markup, a lead inbox and commission tracking. |
| **Integrations** | REST API with scoped keys, signed outbound webhooks, an embeddable chat widget. See [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md) for EJO 100 and the dealership websites. |

## How it is built

```
src/app            Next.js pages (site, dashboard under /app, partners, checkout) and API routes
src/app/api        webhooks (Meta, TikTok, email, Telegram, Paystack, Flutterwave), widget, v1 API, cron, health
src/lib/agent      the agent: context, prompt, tools, guardrails, memory, language, rules-only fallback
src/lib/channels   one adapter per platform: parse webhooks, send, reply to comments, publish
src/lib            sales, bookings, follow-ups, brief, posts, ads, queue, auth, tenancy helpers
src/db             Drizzle schema (PostgreSQL)
scripts            worker, migrations, demo seed
tests              unit + integration (Vitest, real PostgreSQL), end-to-end (Playwright)
deploy, ops        nginx load balancer, k6 load test
```

Web servers only store webhooks and queue work, so they answer platforms in milliseconds. Workers take
jobs from a PostgreSQL queue (`FOR UPDATE SKIP LOCKED`): run as many as needed; one conversation's jobs
always run in order. Details: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/SCALING.md](docs/SCALING.md).

| Layer | Choice |
|---|---|
| App | Next.js 15 (App Router, server actions), React 19, TypeScript strict, Tailwind CSS 4 |
| Data | PostgreSQL 16 through Drizzle ORM |
| AI | Claude through the Anthropic Messages API with tool use (`claude-sonnet-5-5`, `claude-haiku-5-5` for short jobs); prompt caching on the system prompt |
| Payments | Paystack, Flutterwave (each business's own keys), bank transfer with receipt review |
| Tests | Vitest (unit + integration on a real database), Playwright (browser), k6 (load) |

## Run it locally

Needs Node.js 22 and PostgreSQL 16.

```bash
cp .env.example .env          # fill in AUTH_SECRET at least (openssl rand -base64 48)
npm install
npm run db:setup              # tables + invented demo data
npm run dev                   # http://localhost:3000
npm run worker                # in a second terminal: the agent, sending, follow-ups, briefs
```

Sign in at `/login` with `demo@seseo.app` / `Seseo-demo-2026`. The demo has an invented vehicle dealer
("Eko Motors") and fashion shop ("Adire House") under one owner, and a partner page at `/p/tolu-digital`.
Outside production, `SESEO_DELIVERY=dry-run` records platform calls instead of sending them, and payment
links open a test checkout, so the whole journey works without real accounts.

Without `ANTHROPIC_API_KEY` the agent runs on its built-in sales rules. Add a key for full conversations.

## Checks

```bash
npm run typecheck && npm run lint
npm test                      # unit + integration (needs a seseo_test database)
npm run build && npm start & npm run worker & npx playwright test
k6 run ops/load-test/webhooks.js
```

CI runs all of these on every pull request ([.github/workflows/ci.yml](.github/workflows/ci.yml)), plus
CodeQL, secret scanning and dependency audits ([security.yml](.github/workflows/security.yml)).

## Deploy

- **Docker, one or more servers:** `docker compose up -d --scale web=3 --scale worker=4` behind the
  included nginx load balancer. See [docs/SCALING.md](docs/SCALING.md).
- **Vercel + a hosted PostgreSQL:** the cron in `vercel.json` calls `/api/cron` every minute to run jobs;
  set `CRON_SECRET`.

Then connect channels: [docs/CHANNELS.md](docs/CHANNELS.md). Facebook Pages, Instagram and TikTok connect with one click ("Continue with Facebook / TikTok") once `META_APP_ID`/`META_APP_SECRET` and `TIKTOK_CLIENT_KEY`/`TIKTOK_CLIENT_SECRET` are set.

Work in progress and open questions: [PROGRESS.md](PROGRESS.md) and [DECISIONS.md](DECISIONS.md).

## Documents

- [docs/RESEARCH.md](docs/RESEARCH.md): market, competitors, platform limits, Nigerian context, differentiators
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): how a message travels, the agent loop, data model
- [docs/PAYMENTS.md](docs/PAYMENTS.md): personal account numbers, instalment reminders, card auto-debit, refunds, receipts
- [docs/INTEGRATIONS.md](docs/INTEGRATIONS.md): API, webhooks, EJO 100 and the dealership websites
- [docs/CHANNELS.md](docs/CHANNELS.md): connecting WhatsApp, Instagram, Facebook, TikTok, LinkedIn, email, Telegram, SMS
- [docs/SECURITY.md](docs/SECURITY.md): threat model, controls, NDPA
- [docs/SCALING.md](docs/SCALING.md): load balancing, workers, database, limits
- [docs/DISTRIBUTION.md](docs/DISTRIBUTION.md): broadcasts, the AI content calendar, voice notes
