# Distribution: broadcasts, the content calendar and voice notes

Three features that take Seseo from answering customers to reaching them: broadcasts on WhatsApp, email
and SMS; an AI content calendar for social posts; and voice notes the agent can understand.

## Broadcasts (`/app/broadcasts`)

One marketing message to a group of customers, on WhatsApp (an approved template), email or SMS.
Code: `src/lib/broadcasts.ts`, actions in `src/lib/actions/distribution.ts`.

### Flow

1. **Compose**: name, channel, customer group (a segment from Ads, or all customers), WhatsApp template
   name, language and variables, or the email/SMS text and email subject, the weekly cap and the send rate.
   Saving opens the broadcast's page.
2. **Check before sending** (the page, live every time it opens):
   - who will receive it and who is left out, with the reason for each (never agreed to marketing,
     opted out, no number/email for that channel, already had the weekly maximum, over budget);
   - how it reads for three real customers;
   - the cost in US$ and ₦, by country, from the WhatsApp rate card (`WHATSAPP_RATES_JSON`) and each
     number's country code; email is free, SMS uses `SMS_COST_NGN`;
   - the WhatsApp budget: what is left this month and whether it covers everyone.
3. **Send now or schedule.** A broadcast the budget can't cover is refused, unless "send to as many as
   the budget allows" was ticked. Then the cheapest recipients come first so the budget reaches the most people.
4. **Sending**: at the scheduled time the sweep queues `broadcast.dispatch`, which works out the audience
   again, records every customer in `broadcast_recipients` (queued, or skipped with the reason) and queues
   one `broadcast.batch` job per one-second batch of `ratePerSecond` messages (default 20, max 80; env
   `BROADCAST_RATE_PER_SECOND`). Batches of one channel share a lock key, so they never run side by side.
   Each batch checks consent, the cap and the budget again per customer right before their message goes,
   then stores the message in that customer's conversation (`meta.broadcastId`) and sends it through the
   normal `deliver()` path. Retryable platform errors go back to the queue; a re-run batch never sends twice.
5. **Results**: each recipient's status follows its message (sent → delivered → read, or failed) and turns
   to *replied* when the customer writes within 7 days. The page shows delivered/read/replied rates, the
   real cost (Meta's pricing once reported, the estimate until then), and orders and money from
   recipients within 7 days of their message. Each recipient links to the conversation.

### Rules

| Rule | Where |
|---|---|
| **Consent (NDPA 2023)**: only `contacts.marketing_consent = true`. `null` (never asked) and `false` are left out and counted. | `exclusionOf()` |
| **Opt-out**: "STOP", "unsubscribe", "comot me"... sets consent to false as the message arrives (`learnFromMessage`), so every later batch and broadcast skips them. Email and SMS end with "Reply STOP to stop these messages." | `conversations.ts`, `runBatch()` |
| **Frequency cap**: at most N marketing messages per customer per 7 days (default 2, per broadcast, env `BROADCAST_WEEKLY_CAP`). Counts sent/delivered/read/replied broadcast messages; failed ones don't count. | `recentMarketing()` |
| **Budget**: only WhatsApp. Checked before scheduling, at dispatch (recipients beyond the budget are skipped as "budget") and per message. Category is `marketing` unless the form or the channel's `templateCategories` says otherwise. | `previewBroadcast()`, `validate()` |
| **Inbox noise**: a broadcast message that can't be delivered is reported on the broadcast, not flagged as "needs you". | `deliver()` |

### Personalisation

`{{first_name}}`, `{{name}}`, `{{city}}`, `{{last_product}}` (the first item of their latest order) and
`{{business}}`, in the message, the email subject and each WhatsApp template variable. A fallback follows a
bar: `{{city|Lagos}}`. Without one: "there", "your area", "your last order". WhatsApp variables are
flattened to one line (Meta rejects line breaks).

### Roles

Composing and sending need `ads.edit` (owner, admin, manager), the same as drafting ads.

## AI content calendar (`/app/content`)

Code: `src/lib/content-calendar.ts`.

- **Plan my week / month** creates draft posts (status `draft`, with a suggested date and time, campaign
  `plan:<start>`). Nothing is published until a person presses **Schedule as planned** (or edits and saves
  it with a date). Days that already have planned drafts are left alone; times already past are skipped.
- **Mix**: product, education (from the business's approved answers, then industry tips), social proof
  (real order counts only when there are at least 10 in 90 days) and offers. Offers never invent a
  discount: instalments ("pay small small"), "this week's pick", "only N left" from real stock.
- **Products**: best sellers of the last 90 days first, then in-stock items; media are the product's own
  public https pictures.
- **Times** (Africa/Lagos by default): weekdays 19:00 (education at 12:30 lunchtime), Saturday 11:00,
  Sunday 16:00, special days 09:00.
- **Nigerian dates**: New Year, Valentine's Day, Mothering Sunday (3 weeks before Easter), Good Friday,
  Easter, Workers' Day, Children's Day, Democracy Day, Father's Day, Independence Day, Black Friday,
  Christmas, Boxing Day, New Year's Eve, Eid al-Fitr and Eid al-Adha (Sallah), and "salary week" from the
  25th of every month. Sallah dates follow the moon and are announced close to the day: the table holds the
  expected dates for 2025–2030 (±1 day); a person moves the draft if needed.
- **Channels**: every connected Facebook Page and LinkedIn account; Instagram only when the post has a
  picture; TikTok is left out (it needs a video; add one and pick TikTok when editing).
- **With Claude** (`ANTHROPIC_API_KEY`) the captions are rewritten in the business's voice from the same
  facts; any failure falls back to the templates.
- **Repurpose** ("Versions for each platform") turns one post into four drafts: Instagram (long caption +
  hashtags, Nigerian ones included), TikTok (a short hook, remind mode), Facebook (conversational, invites a
  message) and LinkedIn (professional, no slang or emojis). Each draft targets that platform's account.

## Voice notes

Code: `src/lib/ai/transcribe.ts` (provider), `src/lib/voice.ts` (job and decisions), `runAgent()`.

1. A customer sends a voice note (WhatsApp `audio`, or an Instagram/Messenger audio attachment).
2. The agent's turn sees a voice note without words. With a provider configured it queues
   `voice.transcribe` and a fallback agent turn `TRANSCRIBE_WAIT_MS` later (default 60 s), and waits.
3. The job downloads the audio (WhatsApp through `downloadWhatsAppMedia` with the channel's token;
   Instagram/Messenger from the link, only from Meta's own file servers, at most 25 MB), sends it to
   `TRANSCRIBE_API_URL` as multipart (`file`, `model`, `language`, `response_format=json`) and stores the
   words in `messages.meta.transcript`. Facts are learned from the words like typed text, and the agent is
   asked to answer.
4. The agent answers the transcript as the customer's text; the model sees it as `(voice note) ...`.
   The inbox shows the transcript under the audio player.
5. **No provider, failure or timeout**: the agent asks, in the customer's language, "Could you type that
   for me?". After two voice notes in a row without words, the chat is handed to a person. Typed text sent
   alongside a voice note is answered as usual.

Provider settings: `TRANSCRIBE_API_URL` (base URL, `/v1` URL or full endpoint), `TRANSCRIBE_API_KEY`
(Bearer), `TRANSCRIBE_MODEL` (default `whisper-1`), `TRANSCRIBE_LANGUAGE` (default hint). The customer's
language is sent as the hint for English, Yorùbá, Hausa and French; Pidgin and Igbo are auto-detected.

## Jobs

| Kind | What it does |
|---|---|
| `broadcast.dispatch` | Audience at sending time, recipient records, one batch job per second |
| `broadcast.batch` | Sends one second's messages, rechecking consent, cap and budget |
| `voice.transcribe` | Downloads and transcribes a voice note, then asks the agent to answer |

The sweep queues due broadcasts and refreshes the figures of recent ones.

## Tests

`tests/integration/broadcasts.test.ts`, `content-calendar.test.ts`, `voice.test.ts`.
