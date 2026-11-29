# Decisions waiting for the owner

Each entry: the question, the safe choice made so work could continue, and how to change it.

| # | Date | Question | What was chosen for now | How to change |
|---|---|---|---|---|
| 1 | 2026-11-29 | Which branch to work on | All work stays on the feature branch `claude/sales-robot-repo-setup-mfxgzv`; nothing goes to `main` | Merge through a pull request when you're happy |
| 2 | 2026-11-29 | WhatsApp rate card (USD per delivered message) for Nigeria and other markets | Placeholder rates in `src/lib/whatsapp-costs.ts` (NG marketing $0.0516, utility/authentication $0.0067, service free). Not verified against Meta's current card; Meta also started charging some service messages from Oct 2026 (unconfirmed for Nigeria). Category and billable flag always come from Meta's own webhook, so only the price per category is uncertain | Set `WHATSAPP_RATES_JSON` in the environment, e.g. `{"NG":{"marketing":0.0516,"utility":0.0067,"authentication":0.0067,"service":0}}` |
| 3 | 2026-11-29 | Exchange rate for showing WhatsApp costs in naira | Display only, default ₦1,600 per US$1; costs are stored in USD as Meta bills them | Set `USD_NGN_RATE` |
| 4 | 2026-11-29 | Whether to pass WhatsApp charges to clients at cost or with a margin | At cost, shown per client per month (Settings → WhatsApp charges, and in the morning brief). No invoicing is built | Tell me the billing rule and I'll add invoices |
| 5 | 2026-11-29 | Should a new client's agent send sales replies on its own from day one? | New businesses start in **approve_sales**: replies that create an order, send a payment link or bank details, or book a slot wait for a person; ordinary answers go out at once. Matches the one-month pilot where you train each client's agent. The demo business stays on "auto" | Agent → Train the agent → "Before the agent replies" (auto / approve sales / approve everything) |
| 6 | 2026-11-29 | How long a customer may wait for a person before the owner is alerted | 30 minutes, once per hand-over, by WhatsApp template and email | Per business on the agent page (0 = never) |
| 7 | 2026-11-29 | What counts as "general-purpose" (refused under WhatsApp's 2026 policy) | Homework/exams, essays and creative writing, code, trivia and news, jokes/betting tips, medical advice, "act as" requests, free translation. Refused politely without calling the model, unless the message also names something the business sells | Patterns in `src/lib/agent/guardrails.ts` (`offTopic`) |
