# Ads (Meta Marketing API)

Seseo runs Click-to-WhatsApp, Messenger and Instagram Direct ads (and website-visit ads) on **each business's
own Meta ad account**, aimed with what the business already knows about the customers who pay it, and
reports every sale that came from an ad back to Meta. The agent drafts; **a person approves every naira spent**.

Code: `src/lib/ads.ts` (campaign lifecycle, guardrails, Conversions API), `src/lib/meta-ads/` (`graph.ts`
API calls and error messages, `audiences.ts`, `creative.ts`, `insights.ts`, `account.ts`), actions in
`src/lib/actions/ads.ts`, pages under `src/app/app/ads/`. Graph API version: `META_GRAPH_VERSION` (default `v23.0`).

## Setting up a business (once)

1. **Meta Business portfolio, verified.** In Meta Business Settings → Security Centre, complete business
   verification (CAC certificate, utility bill or bank statement with the same name and address). Unverified
   portfolios get low spending limits, and Meta needs verification for Custom Audience terms and for WhatsApp.
2. **Ad account** in the business's portfolio, **billing in NGN** (the currency of the Seseo business),
   with a working payment method (card or prepaid funds). Seseo refuses to launch when the account currency
   differs or the account is disabled, unpaid or under review, and says which.
3. **Facebook Page** owned by the portfolio. Click-to-WhatsApp ads also need the **WhatsApp Business number
   linked to the Page** (Page → Settings → Linked accounts → WhatsApp). Instagram Direct ads need the Instagram
   professional account connected to the Page.
4. **System user + token.** Business Settings → Users → System users → Add (Admin). Assign it the ad account
   (Manage campaigns), the Page and the dataset. Generate a token for the Seseo Meta app with
   **`ads_management`**, `ads_read`, `business_management`, `pages_read_engagement`, `pages_manage_ads`,
   `pages_show_list` (and `whatsapp_business_management` for the dataset/CTWA). Choose "never expire".
   The Seseo app needs **Advanced Access** to `ads_management` (Meta app review) to manage other businesses'
   ad accounts.
5. **Custom Audience terms.** In Ads Manager → Audiences, accept the Customer List Custom Audience terms for the
   ad account. Without this Meta refuses audience uploads (Seseo explains the error).
6. **Dataset (Conversions API).** Events Manager → Connect data → Messaging (WhatsApp) creates a dataset linked
   to the WhatsApp Business Account. Its id goes in Seseo.
7. In Seseo, **Settings → Payment and ads keys**: Meta ads access token, ad account ID (`act_…` or digits),
   dataset ID, and optionally the Page ID and the WhatsApp number (otherwise the connected Facebook Page and
   WhatsApp channel are used). Keys are sealed (`lib/secret-box.ts`) and never shown again.
8. **Settings → Ad spend cap**: the most ads may spend in a calendar month (recommended for every client).

## The flow

1. **Wizard** (Ads page): goal (*Start chats* = `OUTCOME_ENGAGEMENT`, *Get sales* = `OUTCOME_SALES`,
   *Website visits* = `OUTCOME_TRAFFIC`) and where the chat opens → product and language (English or Pidgin)
   → audience (everyone in Nigeria, a customer group, past buyers, or a 1–5% lookalike of buyers; states,
   cities, age, gender, interests; "leave out people who already bought") → daily budget and dates → ad copy
   → review with a plain-language summary and the estimated spend in ₦.
2. **Ad copy**: the agent drafts three versions (benefit / price-value / social proof or convenience) from the
   catalogue and from what has been selling (paid orders in the last 30 days and the morning brief's best
   sellers). Any amount in the copy must be a real catalogue price, checked outside the model; a version that
   breaks a rule is replaced by a plain one. A person ticks and edits versions; **each ticked version becomes
   its own ad in the same ad set** (an A/B test; Meta shifts spend to the one that starts more chats).
3. **Saving** stores the campaign as *awaiting approval*. Nothing is sent to Meta.
4. Optional **"Upload to Meta, paused"** (ads.edit): creates audiences, campaign, ad set, creatives and ads,
   all `PAUSED`, so Meta can review the ads early. Spends nothing.
5. **"Approve & launch"** (ads.approve: owner/admin): checks the Page/WhatsApp number, media, end date,
   ad account status and currency and the **monthly spend cap**, creates anything not yet created (paused),
   then switches the ads, the ad set and, **last**, the campaign to `ACTIVE`. Ids are saved after each step,
   so a launch that failed half-way resumes on the next attempt without duplicates.
6. **Pause** (ads.edit) stops spending at once; **Approve & resume** needs ads.approve and the cap check.
   **Stop for good** archives the campaign on Meta; results stay in Seseo.
7. **Budget**: lowering applies at once. Raising it above the last amount a person approved needs ads.approve
   and passes the cap check; a manager's increase waits as a request an owner/admin approves or turns down.

Meta objects created (Graph v23.0):

| Step | Call | Key fields |
|---|---|---|
| Audience | `POST act_<id>/customaudiences` then `POST <aud>/users` (`/usersreplace` on refresh) | `subtype: CUSTOM`, `customer_file_source: USER_PROVIDED_ONLY`; session + batches of 10,000 |
| Lookalike | `POST act_<id>/customaudiences` | `subtype: LOOKALIKE`, `origin_audience_id: <buyers>`, `lookalike_spec: {ratio: 0.01–0.05, country: NG}` |
| Campaign | `POST act_<id>/campaigns` | `objective`, `status: PAUSED`, `special_ad_categories`, `is_adset_budget_sharing_enabled: false` |
| Ad set | `POST act_<id>/adsets` | `daily_budget` (kobo), `optimization_goal: CONVERSATIONS`, `destination_type: WHATSAPP / MESSENGER / INSTAGRAM_DIRECT`, `promoted_object: {page_id, whatsapp_phone_number}`, `targeting`, `start_time/end_time`, `status: PAUSED` |
| Creative | `POST act_<id>/adcreatives` (videos first via `POST act_<id>/advideos` with `file_url`) | `object_story_spec: {page_id, link_data or video_data, call_to_action: {type: WHATSAPP_MESSAGE, value: {app_destination: WHATSAPP}}}` |
| Ad | `POST act_<id>/ads` | `adset_id`, `creative: {creative_id}`, `status: PAUSED` |
| Launch | `POST <ad>`, `POST <adset>`, `POST <campaign>` | `status: ACTIVE` (campaign last) |

States and cities are resolved to Meta location keys with `GET search?type=adgeolocation`, interests with
`GET search?type=adinterest`.

## Audiences and consent

- Only contacts with **`marketing_consent = true`** (not deleted, not merged) are ever uploaded, whatever the
  customer group's own rule says. Uploads contain only SHA-256 hashes of normalised values: phone (digits with
  234, no + or leading 0), email (trimmed, lower case), first and last name, city, country.
- **Buyers** = consenting contacts with a paid payment or lifetime value above zero. Created on first use or
  from the Ads page, **refreshed weekly** by the sweep (`ads.audience` job, `usersreplace`, so people who
  withdrew consent drop out).
- **Lookalikes** (1–5% of Nigeria) are built from the buyers audience and need at least 100 consenting buyers.
- **Acquisition campaigns** (everyone / lookalike) can exclude the buyers audience.
- **Special ad categories**: real estate businesses get `HOUSING`; a campaign ticked "offers loans, credit or
  financing" gets `FINANCIAL_PRODUCTS_SERVICES`. Seseo then targets ages 18–65, all genders, no interests, no
  lookalikes, no exclusions, cities with a 25 km radius, as Meta requires.

## Results and attribution

- `ads.sync` runs **every 3 hours** per business with launched campaigns (queued by the sweep). It reads
  `GET act_<id>/insights?level=ad&time_increment=1` (the last 7 days, 28 on the first sync, since Meta restates
  recent days) into `ad_insights` (spend, impressions, reach, clicks, CTR, CPM in kobo,
  `onsite_conversion.messaging_conversation_started_7d` as chats started).
- **Attribution**: an order belongs to an ad when its chat's referral (or, failing that, the contact's
  first-touch source) carries the ad id, or the ad's headline. Each order counts once.
  **ROAS = money paid on attributed orders ÷ spend**; cost per chat = spend ÷ chats started; cost per sale =
  spend ÷ attributed orders with a payment.
- The sync also ends campaigns past their end date and, if the month's spend has reached the cap, **pauses
  every running campaign** and tells the owner.
- **Conversions API**: every paid order that came from an ad queues `conversion.send` (deduplicated per order).
  It sends a `Purchase` with `action_source: business_messaging`, `event_id: purchase-<order reference>` (Meta
  deduplicates on it) and the click id (`ctwa_clid` + WABA id for WhatsApp; Page-scoped id for Messenger;
  IG-scoped id for Instagram), once the order is fully paid (or at the first payment of an instalment plan).
  Seseo records `capiSentAt` on the order so it is never sent twice.
- The **morning brief** shows yesterday's ad spend, chats started, paid sales traced to ads and the return.

## Errors

Meta errors are turned into sentences the owner can act on (expired token, missing permission, Custom
Audience terms, no payment method, WhatsApp number not linked to the Page), keeping Meta's own
`error_user_title`/`error_user_msg` and the code, e.g. *"Meta refused the request. Budget too low: … (Meta error
100/1885272)"*. The last error shows on the campaign. Rate limits and 5xx are retried by the queue.

## Dry-run

Outside production (`SESEO_DELIVERY=dry-run`) no call leaves the server: calls are recorded and fake ids
returned, so the whole flow (including "Approve & launch") works in the demo without an ad account.
