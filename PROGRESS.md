# Progress

_Summary is kept at the top and updated as work lands._

## Build order (from the owner)

1. WhatsApp + Instagram + Facebook unified inbox
2. AI replies with human hand-over and approval mode
3. Payment links (Paystack / Flutterwave)
4. Customer memory
5. Morning brief
6. Booking flows linked to EJO
7. Scheduled posting
8. TikTok
Later: ads, LinkedIn.

## Log

### 1. Unified inbox (WhatsApp, Instagram, Facebook): done
- Already in place: one inbox with channel filters, take over / hand back, notes, customer panel, signed webhooks, re-delivery safe.
- Added: **WhatsApp per-message cost tracking** per client (Meta's own `pricing` on status webhooks × rate card → `messaging_costs` per business/month/category; shown in Settings and the brief).
- Added: statuses never go backwards (read → delivered out of order).
- Added: **Instagram/Facebook sender names** fetched from the Graph API (they arrive as bare ids).
- Added: **photos, voice notes, video, documents** viewable in the thread through a private media route (WhatsApp media is fetched with the business's token; files are sandboxed).
- Added: **template sender** when WhatsApp's 24-hour window is closed; **assign to a teammate** and a **Mine** filter; **blue ticks** when a person opens a WhatsApp chat.
- Tests: `tests/unit/whatsapp-costs.test.ts`, `tests/integration/inbox.test.ts`.
