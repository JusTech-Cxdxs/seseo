# Connecting channels

All channels are connected under **Channels** in the dashboard. Tokens are sealed and never shown again.

## WhatsApp (Cloud API)

1. In Meta's developer dashboard, create (or use) a Business app and add WhatsApp.
2. Webhook URL: `https://YOUR-SESEO/api/webhooks/meta`, verify token = `META_VERIFY_TOKEN`; subscribe to
   `messages`. Set `META_APP_SECRET` from the app's settings so signatures can be checked.
3. In Seseo, add the phone number id, WABA id, a permanent system-user token and the display number.
4. Approve templates in WhatsApp Manager and enter their names: `first_contact`, `booking_reminder`,
   `payment_reminder`, `follow_up`, `booking_update`, and `money_brief` (utility, one variable `{{1}}`) for
   the owner's brief. Outside the 24-hour window
   only templates can be sent; Seseo skips free-form follow-ups there and says why.
5. Click-to-WhatsApp ads: the click id arrives with the first message and is used to report the sale back.

WhatsApp's 2026 policy allows AI assistants that serve one business's own customers (not general chat
bots). Keep the agent on the business's own products and services.

## Instagram and Facebook

**One click:** set `META_APP_ID` and `META_APP_SECRET`, add `<APP_URL>/api/oauth/meta/callback` as a valid
OAuth redirect URI in the Meta app, then press **Continue with Facebook** under Channels. The owner ticks
the Pages to share; Seseo saves each Page and its linked Instagram account and subscribes them to the
webhooks. Manual set-up below still works.

Same Meta app and webhook. Subscribe to `messages`, `comments` (Instagram) and `feed` (Page). Add the
Instagram professional account id (Instagram Login) or the Page id with a Page token. Private replies to
comments are one message per comment within 7 days; Seseo answers in public briefly and sends the detail
privately.

## TikTok

Create a TikTok developer app with Login Kit and the Content Posting API (scopes `user.info.basic`,
`video.publish`, `video.upload`), redirect URI `<APP_URL>/api/oauth/tiktok/callback`, and set
`TIKTOK_CLIENT_KEY` / `TIKTOK_CLIENT_SECRET`. Owners press **Continue with TikTok**; tokens (24 hours) are
refreshed automatically. Seseo reads the account's creator info before each post and only uses a privacy
level TikTok offers that account; videos and photo posts are supported, and Seseo follows each post until
TikTok confirms it (status endpoint and webhooks).

Webhook URL `https://YOUR-SESEO/api/webhooks/tiktok` with `TIKTOK_CLIENT_SECRET`. Until TikTok audits the
app, posts can only be private, so the channel defaults to **remind** mode: at the scheduled time the owner
gets the caption and the video link to post by hand. Direct messages need TikTok's Business Messaging
access, which is partner-only and not available in every country.

## LinkedIn

**What LinkedIn allows, and what it doesn't.** LinkedIn does not let third-party apps send or read member
direct messages, so there are no LinkedIn DMs in Seseo. Everything else a company Page can do is wired:

| | How |
|---|---|
| Connect | **Continue with LinkedIn** (3-legged OAuth). The owner signs in, Seseo lists the Pages they administer (`organizationAcls?q=roleAssignee&role=ADMINISTRATOR`) and, if there are several, asks which to connect. Each Page is one channel (id = organization id, with its vanity name and logo). |
| Tokens | Sealed. Access tokens last 60 days; where LinkedIn grants a refresh token Seseo renews a week before expiry. Without one, the channel card warns a week ahead and the owner presses Continue with LinkedIn again. |
| Posting | Posts API as the Page: text, an article link (first `https://` link in the caption), one picture, up to 20 pictures, or a video (Images / Videos API uploads). The post's URN and feed link are saved; LinkedIn 429/5xx are retried by the queue. |
| Comments | Every 10 minutes Seseo reads new comments on the Page's posts of the last 30 days (`socialActions/{urn}/comments`, a cursor per post) into the inbox. The agent replies **in public** as the Page; as there are no private replies, the reply ends with an invitation to WhatsApp, email or the website. Member names show where LinkedIn lets apps read them, otherwise "LinkedIn member". |
| Lead Gen Forms | Every 15 minutes (and at once on a lead webhook) responses become customers tagged `linkedin-lead`, with company, job title and other answers as facts, and a follow-up so the agent writes to them on WhatsApp (or email). Page forms are read by default; add ad account ids on the channel card for sponsored forms. |
| Analytics | Daily: followers, and impressions, clicks, likes, comments and shares for the Page and each recent post, shown on the channel card and under Posts. |

Set-up:

1. Create an app at developer.linkedin.com, associate it with your company Page, and request the
   **Community Management API** product (scopes `w_organization_social r_organization_social
   rw_organization_admin r_organization_admin`) plus **Sign In with LinkedIn using OpenID Connect**
   (`openid profile email`).
2. Authorized redirect URL: `<APP_URL>/api/oauth/linkedin/callback`. Set `LINKEDIN_CLIENT_ID` and
   `LINKEDIN_CLIENT_SECRET`. `LINKEDIN_API_VERSION` (YYYYMM) picks LinkedIn's monthly API version; update
   it about once a year.
3. Lead forms need LinkedIn's **Lead Sync API** product: add `r_marketing_leadgen_automation` to
   `LINKEDIN_EXTRA_SCOPES` once approved (asking for a scope the app doesn't have makes sign-in fail).
   Without it the channel card says LinkedIn refused access and Seseo checks again daily.
4. Optional lead webhooks: in the app's Webhooks tab use `https://YOUR-SESEO/api/webhooks/linkedin`.
   LinkedIn's validation challenge is answered automatically, and every notification is checked against
   `X-LI-Signature` (HMAC-SHA256 of the raw body with the client secret).

Manual set-up (organization id and token under LinkedIn → Connect) still works for testing.

## Email

Add the inbox address; Seseo shows an inbound webhook URL with a secret token. Point your provider's
inbound route (Postmark, Mailgun, SendGrid, Resend) at it. Replies go out over SMTP.

## Telegram, SMS

Telegram: a bot token from BotFather; Seseo shows the `setWebhook` call with a secret. SMS: Termii sender id
and API key (send only).

## Website chat

Every business gets one. Paste the snippet on the site and list the site's address under allowed origins.
