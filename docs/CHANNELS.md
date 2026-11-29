# Connecting channels

All channels are connected under **Channels** in the dashboard. Tokens are sealed and never shown again.

## WhatsApp (Cloud API)

1. In Meta's developer dashboard, create (or use) a Business app and add WhatsApp.
2. Webhook URL: `https://YOUR-SESEO/api/webhooks/meta`, verify token = `META_VERIFY_TOKEN`; subscribe to
   `messages`. Set `META_APP_SECRET` from the app's settings so signatures can be checked.
3. In Seseo, add the phone number id, WABA id, a permanent system-user token and the display number.
4. Approve templates in WhatsApp Manager and enter their names: `first_contact`, `booking_reminder`,
   `payment_reminder`, `follow_up`, and `money_brief` for the owner's brief. Outside the 24-hour window
   only templates can be sent; Seseo skips free-form follow-ups there and says why.
5. Click-to-WhatsApp ads: the click id arrives with the first message and is used to report the sale back.

WhatsApp's 2026 policy allows AI assistants that serve one business's own customers (not general chat
bots). Keep the agent on the business's own products and services.

## Instagram and Facebook

Same Meta app and webhook. Subscribe to `messages`, `comments` (Instagram) and `feed` (Page). Add the
Instagram professional account id (Instagram Login) or the Page id with a Page token. Private replies to
comments are one message per comment within 7 days; Seseo answers in public briefly and sends the detail
privately.

## TikTok

Webhook URL `https://YOUR-SESEO/api/webhooks/tiktok` with `TIKTOK_CLIENT_SECRET`. Until TikTok audits the
app, posts can only be private, so the channel defaults to **remind** mode: at the scheduled time the owner
gets the caption and the video link to post by hand. Direct messages need TikTok's Business Messaging
access, which is partner-only and not available in every country.

## LinkedIn

Company Page posts (Community Management API). LinkedIn does not allow third-party apps to send direct
messages; capture LinkedIn leads with the website chat, a lead form posting to `/api/v1/events`, or email.

## Email

Add the inbox address; Seseo shows an inbound webhook URL with a secret token. Point your provider's
inbound route (Postmark, Mailgun, SendGrid, Resend) at it. Replies go out over SMTP.

## Telegram, SMS

Telegram: a bot token from BotFather; Seseo shows the `setWebhook` call with a secret. SMS: Termii sender id
and API key (send only).

## Website chat

Every business gets one. Paste the snippet on the site and list the site's address under allowed origins.
