# Scaling and load balancing

## Shape

```
          platforms (Meta, TikTok, Paystack...)         customers' browsers (widget), staff
                              │                                   │
                        ┌─────▼───────────────────────────────────▼─────┐
                        │          load balancer (nginx, least_conn)     │
                        └─────┬──────────────┬──────────────┬───────────┘
                           web 1          web 2   ...    web N        stateless: store, queue, answer
                              └──────────────┼──────────────┘
                                       PostgreSQL  ◄── PgBouncer when N + workers > ~20
                              ┌──────────────┼──────────────┐
                          worker 1       worker 2   ...  worker M    agent replies, sending, follow-ups, briefs
```

- **Web servers are stateless.** Sessions are signed cookies; rate limits live in the database; nothing is
  kept in memory between requests. Add replicas freely: `docker compose up -d --scale web=4`.
- **Webhooks stay fast under load.** A webhook does two inserts and answers; the agent's model calls never
  sit in the request path. Meta retries slow webhooks, so this matters most on busy days (target in the k6
  test: p95 under 300 ms at 300 webhooks a second).
- **Workers scale out.** Each claims jobs with `FOR UPDATE SKIP LOCKED`; any number can run. Jobs for one
  conversation keep their order through `lock_key`. Concurrency per worker: `WORKER_CONCURRENCY` (default 8).
  Workers stop cleanly on SIGTERM, finishing what they hold; a crashed worker's jobs return after 2 minutes.
- **Database.** One PostgreSQL 16 handles the queue and the data for thousands of businesses; the hot
  indexes are on `jobs(status, run_at)`, `conversations(business_id, status, last_message_at)` and
  `messages(conversation_id, created_at)`. Put PgBouncer (transaction mode) in front when the total pool
  (`DATABASE_POOL_MAX` × processes) passes about 100 connections. Read replicas can serve the brief and
  reports later.
- **Model calls.** Claude calls are the slowest step (seconds). They run in workers, with a fallback model
  when the main one is busy, and the rules engine when no model answers, so a model outage never leaves a
  customer unanswered. The system prompt is cached per business.
- **Live updates.** The dashboard and website chat stream changes over Server-Sent Events fed by
  PostgreSQL `LISTEN/NOTIFY`, so any replica can serve any browser without sticky sessions or Redis. Each
  web process holds one extra connection for `LISTEN` (set `DIRECT_URL` when behind PgBouncer in
  transaction mode). See docs/REALTIME_AND_APP.md.
- **Serverless.** On Vercel, `/api/cron` runs every minute and works through the queue for ~45 seconds.
  For steady high volume, run at least one long-lived worker as well.

## Health and monitoring

- `GET /api/health`: 200 when the database answers (used by the load balancer and Docker).
- `GET /api/health?detail=1` with `Authorization: Bearer $CRON_SECRET`: queue counts by status. Alert when
  `queued` keeps growing or `dead` is non-zero.
- Logs: one line per job with kind, result and duration.

## Load test

```bash
BASE=https://staging.example META_APP_SECRET=... k6 run ops/load-test/webhooks.js
```
