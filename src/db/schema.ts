import { sql } from "drizzle-orm";
import {
  boolean,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  unique,
  bigint,
  customType,
  pgSequence,
  bigserial,
} from "drizzle-orm/pg-core";

/**
 * Seseo's data model.
 *
 * Tenancy: an ACCOUNT is the paying customer (one owner may run several businesses). A BUSINESS is the
 * unit everything else belongs to: channels, customers, conversations, catalogue, payments. Every
 * business-owned table carries `business_id`, and every query goes through `scope()` in lib/tenancy.ts.
 *
 * Money is stored in minor units (kobo for NGN) as bigint, never as floating point.
 */

const id = () => text("id").primaryKey().default(sql`gen_random_uuid()::text`);
const created = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();
const updated = () => timestamp("updated_at", { withTimezone: true }).notNull().defaultNow();
const money = (name: string) => bigint(name, { mode: "number" });
const biz = () => text("business_id").notNull().references(() => businesses.id, { onDelete: "cascade" });

// ---------------------------------------------------------------- accounts, people, access

export const accounts = pgTable("accounts", {
  id: id(),
  name: text("name").notNull(),
  plan: text("plan").notNull().default("trial"), // trial | starter | growth | enterprise
  /** Partner who brought this account in, for commission. */
  partnerId: text("partner_id"),
  trialEndsAt: timestamp("trial_ends_at", { withTimezone: true }),
  createdAt: created(),
});

export const users = pgTable(
  "users",
  {
    id: id(),
    email: text("email").notNull(),
    name: text("name").notNull(),
    phone: text("phone"),
    passwordHash: text("password_hash").notNull(),
    /** Bumped on sign-out-everywhere and password change: older session tokens stop working. */
    sessionVersion: integer("session_version").notNull().default(1),
    failedLogins: integer("failed_logins").notNull().default(0),
    lockedUntil: timestamp("locked_until", { withTimezone: true }),
    lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
    isPlatformAdmin: boolean("is_platform_admin").notNull().default(false),
    createdAt: created(),
  },
  (t) => [uniqueIndex("users_email_uq").on(sql`lower(${t.email})`)],
);

export const businesses = pgTable(
  "businesses",
  {
    id: id(),
    accountId: text("account_id").notNull().references(() => accounts.id, { onDelete: "cascade" }),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    industry: text("industry").notNull().default("retail"), // automotive | retail | fashion | food | beauty | real_estate | services | education | health
    currency: text("currency").notNull().default("NGN"),
    timezone: text("timezone").notNull().default("Africa/Lagos"),
    country: text("country").notNull().default("NG"),
    /** Brand voice and rules the agent follows. See lib/agent/playbook.ts for the shape. */
    playbook: jsonb("playbook").notNull().default({}),
    /** Owner's phone/email for the morning money brief and urgent hand-overs. */
    briefTo: jsonb("brief_to").notNull().default({}),
    briefHour: integer("brief_hour").notNull().default(7),
    logoUrl: text("logo_url"),
    brandColor: text("brand_color").default("#1D4ED8"),
    /** Agent master switch: when false every message waits for a person. */
    agentEnabled: boolean("agent_enabled").notNull().default(true),
    /**
     * Monthly WhatsApp budget in USD micro-units (null = no limit). Paid templates stop when it is reached;
     * replies to customers inside the 24-hour window are never blocked. See lib/whatsapp-costs.ts.
     */
    waBudgetMicros: bigint("wa_budget_micros", { mode: "number" }),
    /** The month ("2026-11") the 80% budget alert was last sent, so it goes once. */
    waBudgetAlerted: text("wa_budget_alerted"),
    /** Most this business may spend on ads in a calendar month, minor units (null = no cap). Checked before every launch and budget increase. */
    adSpendCap: money("ad_spend_cap"),
    /** The business's own payment keys (Paystack/Flutterwave secret keys), sealed. Money goes straight to the business. */
    secrets: text("secrets").notNull().default(""),
    createdAt: created(),
    updatedAt: updated(),
  },
  (t) => [uniqueIndex("businesses_slug_uq").on(t.slug), index("businesses_account_idx").on(t.accountId)],
);

export const memberships = pgTable(
  "memberships",
  {
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    accountId: text("account_id").notNull().references(() => accounts.id, { onDelete: "cascade" }),
    /** owner | admin | manager | agent | viewer. See lib/permissions.ts. */
    role: text("role").notNull().default("agent"),
    /** Empty = every business in the account; otherwise only these. */
    businessIds: jsonb("business_ids").$type<string[]>().notNull().default([]),
    createdAt: created(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.accountId] })],
);

export const invites = pgTable("invites", {
  id: id(),
  accountId: text("account_id").notNull().references(() => accounts.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  role: text("role").notNull().default("agent"),
  tokenHash: text("token_hash").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  acceptedAt: timestamp("accepted_at", { withTimezone: true }),
  createdAt: created(),
});

// ---------------------------------------------------------------- channels

export const channels = pgTable(
  "channels",
  {
    id: id(),
    businessId: biz(),
    /** whatsapp | instagram | messenger | tiktok | linkedin | email | webchat | telegram | sms */
    kind: text("kind").notNull(),
    name: text("name").notNull(),
    /** The platform's id for this account: WhatsApp phone_number_id, Page id, IG user id, inbox address... */
    externalId: text("external_id").notNull(),
    /** Access tokens and app secrets, sealed with lib/secret-box. Never returned to the browser. */
    secrets: text("secrets").notNull().default(""),
    /** Non-secret settings: display handle, WABA id, verify token hint, widget colours, ... */
    config: jsonb("config").notNull().default({}),
    status: text("status").notNull().default("active"), // active | paused | error
    lastError: text("last_error"),
    lastEventAt: timestamp("last_event_at", { withTimezone: true }),
    createdAt: created(),
  },
  (t) => [uniqueIndex("channels_kind_external_uq").on(t.kind, t.externalId), index("channels_business_idx").on(t.businessId)],
);

// ---------------------------------------------------------------- customers and memory

export const contacts = pgTable(
  "contacts",
  {
    id: id(),
    businessId: biz(),
    name: text("name"),
    phone: text("phone"), // E.164
    email: text("email"),
    birthday: date("birthday"), // year may be 1900 when only day and month are known
    language: text("language").default("en"), // en | pcm (Pidgin) | yo | ha | ig | fr
    city: text("city"),
    /** lead | prospect | customer | vip | lost */
    stage: text("stage").notNull().default("lead"),
    tags: jsonb("tags").$type<string[]>().notNull().default([]),
    /** Short, human-readable summary the agent keeps up to date. */
    summary: text("summary"),
    lifetimeValue: money("lifetime_value").notNull().default(0),
    /** Marketing consent (NDPA 2023): null = never asked. Service replies don't need it; broadcasts do. */
    marketingConsent: boolean("marketing_consent"),
    consentAt: timestamp("consent_at", { withTimezone: true }),
    /** Where they first came from: ad id, campaign, partner link, channel. */
    source: jsonb("source").notNull().default({}),
    ownerUserId: text("owner_user_id"),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true }),
    /** Merged-into id when two records turned out to be the same person. */
    mergedInto: text("merged_into"),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    createdAt: created(),
    updatedAt: updated(),
  },
  (t) => [
    index("contacts_business_idx").on(t.businessId, t.lastSeenAt),
    index("contacts_phone_idx").on(t.businessId, t.phone),
    index("contacts_email_idx").on(t.businessId, t.email),
  ],
);

/** One person can be reached on several channels; each handle points back to one contact. */
export const contactIdentities = pgTable(
  "contact_identities",
  {
    id: id(),
    businessId: biz(),
    contactId: text("contact_id").notNull().references(() => contacts.id, { onDelete: "cascade" }),
    channelKind: text("channel_kind").notNull(),
    handle: text("handle").notNull(), // wa_id, IGSID, PSID, email, visitor id
    displayName: text("display_name"),
    createdAt: created(),
  },
  (t) => [uniqueIndex("identities_uq").on(t.businessId, t.channelKind, t.handle), index("identities_contact_idx").on(t.contactId)],
);

/**
 * What the agent knows about a customer: "prefers white", "birthday 14 March", "has 3 shops in Aba",
 * "wife's name is Ada", "budget ₦25m". Each fact links to the message it came from so a person can check it.
 */
export const contactFacts = pgTable(
  "contact_facts",
  {
    id: id(),
    businessId: biz(),
    contactId: text("contact_id").notNull().references(() => contacts.id, { onDelete: "cascade" }),
    /** preference | personal | budget | intent | objection | family | business | date | other */
    kind: text("kind").notNull().default("other"),
    label: text("label").notNull(),
    value: text("value").notNull(),
    confidence: integer("confidence").notNull().default(80), // 0..100
    sourceMessageId: text("source_message_id"),
    /** ai | person | import */
    addedBy: text("added_by").notNull().default("ai"),
    /** Sensitive facts (health, religion...) are never stored; see lib/agent/memory.ts. */
    createdAt: created(),
  },
  (t) => [index("facts_contact_idx").on(t.contactId), uniqueIndex("facts_label_uq").on(t.contactId, t.label)],
);

// ---------------------------------------------------------------- conversations

export const conversations = pgTable(
  "conversations",
  {
    id: id(),
    businessId: biz(),
    contactId: text("contact_id").notNull().references(() => contacts.id, { onDelete: "cascade" }),
    channelId: text("channel_id").notNull().references(() => channels.id, { onDelete: "cascade" }),
    /** dm | comment */
    kind: text("kind").notNull().default("dm"),
    /** For comment threads: the post or media id. */
    threadRef: text("thread_ref"),
    /** open | waiting_customer | needs_human | snoozed | closed */
    status: text("status").notNull().default("open"),
    /** ai | human: who is answering now. A person taking over pauses the agent for this chat. */
    mode: text("mode").notNull().default("ai"),
    assigneeId: text("assignee_id"),
    handoffReason: text("handoff_reason"),
    /** When the chat was handed to a person, and when the owner was told it is still waiting. */
    handoffAt: timestamp("handoff_at", { withTimezone: true }),
    escalatedAt: timestamp("escalated_at", { withTimezone: true }),
    priority: integer("priority").notNull().default(0),
    /** Platform window: WhatsApp/Instagram/Messenger only allow free-form replies within 24h of the customer's last message. */
    lastInboundAt: timestamp("last_inbound_at", { withTimezone: true }),
    lastMessageAt: timestamp("last_message_at", { withTimezone: true }).notNull().defaultNow(),
    lastPreview: text("last_preview"),
    unread: integer("unread").notNull().default(0),
    /** Ad that started it (Click-to-WhatsApp/Instagram referral), for attribution. */
    referral: jsonb("referral"),
    sentiment: integer("sentiment"), // -100..100, latest estimate
    createdAt: created(),
  },
  (t) => [
    index("conversations_inbox_idx").on(t.businessId, t.status, t.lastMessageAt),
    index("conversations_contact_idx").on(t.contactId),
    unique("conversations_thread_uq").on(t.channelId, t.contactId, t.kind, t.threadRef).nullsNotDistinct(),
  ],
);

export const messages = pgTable(
  "messages",
  {
    id: id(),
    businessId: biz(),
    conversationId: text("conversation_id").notNull().references(() => conversations.id, { onDelete: "cascade" }),
    direction: text("direction").notNull(), // in | out
    /** customer | ai | human | system */
    author: text("author").notNull(),
    authorUserId: text("author_user_id"),
    body: text("body").notNull().default(""),
    /** image | audio | video | document | location | interactive... */
    attachments: jsonb("attachments").$type<Array<{ type: string; url?: string; mime?: string; name?: string; mediaId?: string; caption?: string }>>().notNull().default([]),
    /** Platform message id; unique per channel so a re-delivered webhook is stored once. */
    externalId: text("external_id"),
    channelId: text("channel_id").notNull(),
    /** queued | sent | delivered | read | failed | received */
    status: text("status").notNull().default("received"),
    error: text("error"),
    /** For AI messages: which tools ran, model, latency, guardrail notes. */
    meta: jsonb("meta").notNull().default({}),
    /** WhatsApp pricing for this message once Meta reports it: category and what it cost (see lib/whatsapp-costs.ts). */
    pricing: jsonb("pricing").$type<{ billable: boolean; category: string; model?: string; costMicros: number; currency: string }>(),
    createdAt: created(),
  },
  (t) => [
    index("messages_conversation_idx").on(t.conversationId, t.createdAt),
    uniqueIndex("messages_external_uq").on(t.channelId, t.externalId),
  ],
);

/** Internal notes on a conversation, never sent to the customer. */
export const notes = pgTable("notes", {
  id: id(),
  businessId: biz(),
  conversationId: text("conversation_id").notNull().references(() => conversations.id, { onDelete: "cascade" }),
  userId: text("user_id"),
  body: text("body").notNull(),
  createdAt: created(),
});

// ---------------------------------------------------------------- what the agent sells and knows

export const products = pgTable(
  "products",
  {
    id: id(),
    businessId: biz(),
    sku: text("sku"),
    name: text("name").notNull(),
    category: text("category"),
    description: text("description").notNull().default(""),
    price: money("price").notNull(), // minor units
    /** Lowest price the agent may agree to without a person. Null = no discount at all. */
    floorPrice: money("floor_price"),
    stock: integer("stock"), // null = not tracked
    images: jsonb("images").$type<string[]>().notNull().default([]),
    attributes: jsonb("attributes").$type<Record<string, string>>().notNull().default({}),
    /** Bookable: offers a booking kind (e.g. "test_drive") with this product. */
    bookingKind: text("booking_kind"),
    /** Instalments allowed: number of months, or null. */
    instalmentMonths: integer("instalment_months"),
    active: boolean("active").notNull().default(true),
    createdAt: created(),
    updatedAt: updated(),
  },
  (t) => [index("products_business_idx").on(t.businessId, t.active)],
);

/** FAQs, policies, delivery areas, opening hours: anything the agent may quote. */
export const knowledge = pgTable(
  "knowledge",
  {
    id: id(),
    businessId: biz(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    tags: jsonb("tags").$type<string[]>().notNull().default([]),
    /** Answers a person approved from a real chat ("learned answers"). */
    origin: text("origin").notNull().default("manual"), // manual | learned | import
    approved: boolean("approved").notNull().default(true),
    createdAt: created(),
  },
  (t) => [index("knowledge_business_idx").on(t.businessId)],
);

// ---------------------------------------------------------------- orders and money

export const orders = pgTable(
  "orders",
  {
    id: id(),
    businessId: biz(),
    reference: text("reference").notNull(), // SO-2026-000123
    contactId: text("contact_id").notNull().references(() => contacts.id),
    conversationId: text("conversation_id"),
    items: jsonb("items").$type<Array<{ productId: string; name: string; qty: number; unitPrice: number }>>().notNull(),
    subtotal: money("subtotal").notNull(),
    discount: money("discount").notNull().default(0),
    total: money("total").notNull(),
    paid: money("paid").notNull().default(0),
    currency: text("currency").notNull().default("NGN"),
    /** pending | part_paid | paid | cancelled | refunded */
    status: text("status").notNull().default("pending"),
    /** ai | human | api */
    createdBy: text("created_by").notNull().default("ai"),
    /** Attribution: which ad, post, partner or campaign led here. */
    attribution: jsonb("attribution").notNull().default({}),
    /**
     * Instalment plan, if any: [{due: "2026-12-01", amount}]. `paid` is what has gone into this instalment so far
     * (see lib/payments/schedule.ts), `lateFee` a fee added when it went overdue (business setting, off by default).
     */
    schedule: jsonb("schedule").$type<Instalment[]>().notNull().default([]),
    note: text("note"),
    createdAt: created(),
    updatedAt: updated(),
  },
  (t) => [uniqueIndex("orders_ref_uq").on(t.businessId, t.reference), index("orders_business_idx").on(t.businessId, t.createdAt)],
);

export const payments = pgTable(
  "payments",
  {
    id: id(),
    businessId: biz(),
    orderId: text("order_id").references(() => orders.id),
    contactId: text("contact_id").references(() => contacts.id),
    /** paystack | flutterwave | transfer | cash | pos */
    provider: text("provider").notNull(),
    /** Our reference, sent to the provider; the webhook comes back with it. */
    reference: text("reference").notNull(),
    amount: money("amount").notNull(),
    currency: text("currency").notNull().default("NGN"),
    /** link_sent | pending_review | paid | failed | expired | refunded */
    status: text("status").notNull().default("link_sent"),
    linkUrl: text("link_url"),
    /** Proof of transfer the customer sent (an image or PDF). A person confirms it; the agent never does. */
    proofUrl: text("proof_url"),
    confirmedBy: text("confirmed_by"),
    providerData: jsonb("provider_data").notNull().default({}),
    paidAt: timestamp("paid_at", { withTimezone: true }),
    createdAt: created(),
  },
  (t) => [uniqueIndex("payments_ref_uq").on(t.reference), index("payments_business_idx").on(t.businessId, t.createdAt)],
);

// ---------------------------------------------------------------- bookings (test drives, visits, appointments)

export const bookingTypes = pgTable("booking_types", {
  id: id(),
  businessId: biz(),
  key: text("key").notNull(), // test_drive | showroom_visit | service | consultation | fitting | viewing
  name: text("name").notNull(),
  durationMin: integer("duration_min").notNull().default(60),
  /** Weekly hours: {"1":["09:00","17:00"], ...} keyed by ISO weekday (1 = Monday). */
  hours: jsonb("hours").$type<Record<string, [string, string]>>().notNull().default({}),
  /** How many can run at the same time (e.g. two demo vehicles). */
  capacity: integer("capacity").notNull().default(1),
  location: text("location"),
  requirements: text("requirements"), // "Bring a valid driver's licence"
  /**
   * Also tell this address about every booking, cancellation and change, with a calendar invite. Point it at
   * EJO's support mailbox (e.g. service@) and each booking becomes a support request for the service team.
   */
  notifyEmail: text("notify_email"),
  active: boolean("active").notNull().default(true),
});

export const bookings = pgTable(
  "bookings",
  {
    id: id(),
    businessId: biz(),
    reference: text("reference").notNull(),
    typeId: text("type_id").notNull().references(() => bookingTypes.id),
    contactId: text("contact_id").notNull().references(() => contacts.id),
    productId: text("product_id"),
    conversationId: text("conversation_id"),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    /** requested | confirmed | completed | no_show | cancelled */
    status: text("status").notNull().default("confirmed"),
    notes: text("notes"),
    createdBy: text("created_by").notNull().default("ai"),
    remindedAt: timestamp("reminded_at", { withTimezone: true }),
    createdAt: created(),
  },
  (t) => [uniqueIndex("bookings_ref_uq").on(t.businessId, t.reference), index("bookings_time_idx").on(t.businessId, t.startsAt)],
);

// ---------------------------------------------------------------- follow-ups and campaigns

/**
 * Something to say to a customer later: "remind me after payday", the day-before booking reminder,
 * "how is the truck?" 7 days after delivery, an unpaid-link nudge, a birthday greeting.
 */
export const followUps = pgTable(
  "follow_ups",
  {
    id: id(),
    businessId: biz(),
    contactId: text("contact_id").notNull().references(() => contacts.id, { onDelete: "cascade" }),
    conversationId: text("conversation_id"),
    /** nudge | booking_reminder | payment_reminder | after_sale | birthday | reengage | custom */
    kind: text("kind").notNull(),
    dueAt: timestamp("due_at", { withTimezone: true }).notNull(),
    /** What to say, or the brief for the agent to write it. */
    brief: text("brief").notNull(),
    /** Fixed text the agent must send as-is (used for approved templates). */
    fixedText: text("fixed_text"),
    templateName: text("template_name"),
    /** pending | sent | skipped | cancelled | failed */
    status: text("status").notNull().default("pending"),
    /** Cancel automatically when any of these happen: replied | paid | booked */
    cancelOn: jsonb("cancel_on").$type<string[]>().notNull().default(["replied"]),
    relatedId: text("related_id"),
    result: text("result"),
    createdBy: text("created_by").notNull().default("ai"),
    createdAt: created(),
  },
  (t) => [index("follow_ups_due_idx").on(t.status, t.dueAt), index("follow_ups_contact_idx").on(t.contactId)],
);

export const segments = pgTable("segments", {
  id: id(),
  businessId: biz(),
  name: text("name").notNull(),
  /** Filter: {stage:["customer"], tags:["fleet"], minValue, lastSeenDays, factLabel, consentOnly} */
  rule: jsonb("rule").notNull().default({}),
  createdAt: created(),
});

/** One message to many people (only those who agreed to marketing). */
export const broadcasts = pgTable("broadcasts", {
  id: id(),
  businessId: biz(),
  name: text("name").notNull(),
  segmentId: text("segment_id"),
  channelId: text("channel_id"),
  body: text("body").notNull(),
  templateName: text("template_name"),
  scheduledAt: timestamp("scheduled_at", { withTimezone: true }),
  status: text("status").notNull().default("draft"), // draft | scheduled | sending | sent | cancelled | failed
  stats: jsonb("stats").notNull().default({}),
  // feat/broadcast: sending options and timing (see lib/broadcasts.ts).
  /** {templateLanguage, templateParams[], templateCategory, subject, frequencyCap, ratePerSecond, allowPartial} */
  options: jsonb("options").$type<BroadcastOptions>().notNull().default({}),
  createdBy: text("created_by"),
  startedAt: timestamp("started_at", { withTimezone: true }),
  finishedAt: timestamp("finished_at", { withTimezone: true }),
  createdAt: created(),
});

// ---------------------------------------------------------------- content and distribution

export const posts = pgTable(
  "posts",
  {
    id: id(),
    businessId: biz(),
    /** Channels to publish to (ids of channels of kind instagram, messenger(=page), tiktok, linkedin). */
    channelIds: jsonb("channel_ids").$type<string[]>().notNull().default([]),
    caption: text("caption").notNull().default(""),
    media: jsonb("media").$type<Array<{ url: string; type: "image" | "video" }>>().notNull().default([]),
    productId: text("product_id"),
    scheduledAt: timestamp("scheduled_at", { withTimezone: true }),
    /** draft | scheduled | publishing | published | partly_published | failed | reminder_sent */
    status: text("status").notNull().default("draft"),
    /** auto = publish through the API; remind = send the owner the caption and media to post by hand. */
    mode: text("mode").notNull().default("auto"),
    results: jsonb("results").$type<Record<string, { ok: boolean; externalId?: string; url?: string; error?: string; pending?: boolean; state?: string; privacy?: string }>>().notNull().default({}),
    /** ai | human */
    createdBy: text("created_by").notNull().default("human"),
    campaign: text("campaign"),
    createdAt: created(),
  },
  (t) => [index("posts_due_idx").on(t.status, t.scheduledAt)],
);

export const adCampaigns = pgTable("ad_campaigns", {
  id: id(),
  businessId: biz(),
  name: text("name").notNull(),
  /** messages (click-to-chat) | sales (purchases from chats) | traffic (website visits). Legacy: retarget = messages to a group. */
  objective: text("objective").notNull().default("messages"),
  platform: text("platform").notNull().default("meta"),
  segmentId: text("segment_id"),
  productId: text("product_id"),
  dailyBudget: money("daily_budget").notNull().default(0),
  currency: text("currency").notNull().default("NGN"),
  creative: jsonb("creative").notNull().default({}), // {headline, primaryText, cta, media}
  /** draft | awaiting_approval | active | paused | ended | error. Spending always needs a person's approval. */
  status: text("status").notNull().default("draft"),
  approvedBy: text("approved_by"),
  externalIds: jsonb("external_ids").notNull().default({}),
  /** Synced from the platform plus what Seseo saw: {spend, impressions, clicks, conversations, orders, revenue} */
  stats: jsonb("stats").notNull().default({}),
  /** Destination, schedule, targeting and audience choices. See AdConfig in lib/ads.ts. */
  config: jsonb("config").notNull().default({}),
  /** The highest daily budget a person with ads.approve has agreed to. Raising above it needs approval again. */
  approvedBudget: money("approved_budget"),
  /** Plain-language reason the last Meta call failed, shown on the campaign. */
  lastError: text("last_error"),
  syncedAt: timestamp("synced_at", { withTimezone: true }),
  createdAt: created(),
});

// ---------------------------------------------------------------- the money brief

export const briefs = pgTable(
  "briefs",
  {
    id: id(),
    businessId: biz(),
    day: date("day").notNull(),
    figures: jsonb("figures").notNull(),
    narrative: text("narrative").notNull(),
    deliveredTo: jsonb("delivered_to").$type<string[]>().notNull().default([]),
    createdAt: created(),
  },
  (t) => [uniqueIndex("briefs_day_uq").on(t.businessId, t.day)],
);

// ---------------------------------------------------------------- partners (resellers)

export const partners = pgTable(
  "partners",
  {
    id: id(),
    userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    email: text("email").notNull(),
    phone: text("phone"),
    country: text("country").default("NG"),
    /** White-label landing page: brand name, logo, colours, headline, their own markup on top of list price. */
    page: jsonb("page").notNull().default({}),
    markupPercent: integer("markup_percent").notNull().default(0),
    commissionPercent: integer("commission_percent").notNull().default(20),
    status: text("status").notNull().default("active"), // pending | active | suspended
    payout: jsonb("payout").notNull().default({}), // bank name, account number (sealed), account name
    /** Most commission one referred account (deal) can earn, in kobo; null = the platform default (PLATFORM_COMMISSION_CAP). */
    commissionCap: money("commission_cap"),
    createdAt: created(),
  },
  (t) => [uniqueIndex("partners_slug_uq").on(t.slug)],
);

export const partnerLeads = pgTable("partner_leads", {
  id: id(),
  partnerId: text("partner_id").notNull().references(() => partners.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  company: text("company"),
  email: text("email"),
  phone: text("phone"),
  message: text("message"),
  /** new | contacted | demo | won | lost */
  status: text("status").notNull().default("new"),
  accountId: text("account_id"),
  dealValue: money("deal_value"),
  commission: money("commission"),
  commissionPaidAt: timestamp("commission_paid_at", { withTimezone: true }),
  createdAt: created(),
});

// ---------------------------------------------------------------- integrations

/** Keys other software (EJO, a dealership website, a shop) uses to call Seseo's API. */
export const apiKeys = pgTable(
  "api_keys",
  {
    id: id(),
    businessId: biz(),
    name: text("name").notNull(),
    /** First characters, shown so people can tell keys apart. */
    prefix: text("prefix").notNull(),
    /** SHA-256 of the full key. The key itself is shown once and never stored. */
    hash: text("hash").notNull(),
    scopes: jsonb("scopes").$type<string[]>().notNull().default([]),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdAt: created(),
  },
  (t) => [uniqueIndex("api_keys_hash_uq").on(t.hash)],
);

/** Where Seseo tells other software that something happened (order.paid, booking.created...). */
export const webhookEndpoints = pgTable("webhook_endpoints", {
  id: id(),
  businessId: biz(),
  url: text("url").notNull(),
  events: jsonb("events").$type<string[]>().notNull().default([]),
  /** Sealed signing secret. */
  secret: text("secret").notNull(),
  active: boolean("active").notNull().default(true),
  failures: integer("failures").notNull().default(0),
  lastDeliveryAt: timestamp("last_delivery_at", { withTimezone: true }),
  createdAt: created(),
});

// ---------------------------------------------------------------- platform plumbing

/**
 * The work queue. Web servers only add rows and answer the platform quickly; any number of workers
 * take rows with FOR UPDATE SKIP LOCKED, so work spreads across them without double handling.
 */
export const jobs = pgTable(
  "jobs",
  {
    id: id(),
    kind: text("kind").notNull(),
    payload: jsonb("payload").notNull().default({}),
    businessId: text("business_id"),
    /** Jobs with the same key never run at the same time (e.g. one conversation's replies stay in order). */
    lockKey: text("lock_key"),
    /** Same dedupe key while still waiting = added once. */
    dedupeKey: text("dedupe_key"),
    runAt: timestamp("run_at", { withTimezone: true }).notNull().defaultNow(),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(5),
    /** queued | running | done | failed | dead */
    status: text("status").notNull().default("queued"),
    lockedBy: text("locked_by"),
    lockedAt: timestamp("locked_at", { withTimezone: true }),
    lastError: text("last_error"),
    createdAt: created(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (t) => [
    index("jobs_ready_idx").on(t.status, t.runAt),
    uniqueIndex("jobs_dedupe_uq").on(t.dedupeKey).where(sql`status in ('queued','running') and dedupe_key is not null`),
  ],
);

/** Raw webhook bodies kept for 14 days, to replay or investigate. */
export const webhookEvents = pgTable(
  "webhook_events",
  {
    id: id(),
    source: text("source").notNull(),
    signatureOk: boolean("signature_ok").notNull(),
    body: jsonb("body").notNull(),
    processed: boolean("processed").notNull().default(false),
    error: text("error"),
    createdAt: created(),
  },
  (t) => [index("webhook_events_created_idx").on(t.createdAt)],
);

export const auditLogs = pgTable(
  "audit_logs",
  {
    id: id(),
    accountId: text("account_id"),
    businessId: text("business_id"),
    actor: text("actor").notNull(), // user id, "ai", "system", "api:<key prefix>"
    action: text("action").notNull(),
    target: text("target"),
    detail: jsonb("detail").notNull().default({}),
    createdAt: created(),
  },
  (t) => [index("audit_business_idx").on(t.businessId, t.createdAt)],
);

export const rateLimits = pgTable("rate_limits", {
  key: text("key").primaryKey(),
  count: integer("count").notNull().default(0),
  windowStart: timestamp("window_start", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * WhatsApp spend per business per month and category, so each client can be billed (or shown) exactly
 * what Meta charges for their messages. Amounts in micro-units of the rate currency (USD by default).
 */
export const messagingCosts = pgTable(
  "messaging_costs",
  {
    businessId: biz(),
    month: text("month").notNull(), // 2026-11
    channelKind: text("channel_kind").notNull().default("whatsapp"),
    category: text("category").notNull(), // marketing | utility | authentication | service | ...
    messages: integer("messages").notNull().default(0),
    billable: integer("billable").notNull().default(0),
    costMicros: bigint("cost_micros", { mode: "number" }).notNull().default(0),
    currency: text("currency").notNull().default("USD"),
  },
  (t) => [primaryKey({ columns: [t.businessId, t.month, t.channelKind, t.category] })],
);

export const usage = pgTable(
  "usage",
  {
    businessId: biz(),
    month: text("month").notNull(), // 2026-11
    aiReplies: integer("ai_replies").notNull().default(0),
    inbound: integer("inbound").notNull().default(0),
    outbound: integer("outbound").notNull().default(0),
    tokensIn: bigint("tokens_in", { mode: "number" }).notNull().default(0),
    tokensOut: bigint("tokens_out", { mode: "number" }).notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.businessId, t.month] })],
);

// ---------------- linkedin (feat/linkedin)

/**
 * "Continue with LinkedIn" when the member administers several Pages: the tokens and the Page list wait
 * here (sealed, 15 minutes) while the owner ticks which Pages to connect.
 */
export const linkedinPending = pgTable("linkedin_pending", {
  id: id(),
  businessId: biz(),
  userId: text("user_id").notNull(),
  /** Sealed JSON: the member's tokens. */
  secrets: text("secrets").notNull(),
  orgs: jsonb("orgs").$type<Array<{ id: string; name: string; vanityName?: string; logo?: string }>>().notNull().default([]),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: created(),
});

/**
 * Where each LinkedIn sync left off, per channel: `comments:<post urn>` (newest comment time seen),
 * `leads:<owner urn>` (newest lead submitted), and `run:<comments|leads|stats>` (last run, for scheduling).
 */
export const linkedinCursors = pgTable(
  "linkedin_cursors",
  {
    channelId: text("channel_id").notNull().references(() => channels.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    cursor: text("cursor").notNull().default(""),
    updatedAt: updated(),
  },
  (t) => [primaryKey({ columns: [t.channelId, t.key] })],
);

/** Daily LinkedIn Page analytics: post_urn '' is the Page itself (followers and all-post totals). */
export const linkedinStats = pgTable(
  "linkedin_stats",
  {
    businessId: biz(),
    channelId: text("channel_id").notNull().references(() => channels.id, { onDelete: "cascade" }),
    day: date("day").notNull(),
    postUrn: text("post_urn").notNull().default(""),
    followers: integer("followers"),
    impressions: integer("impressions").notNull().default(0),
    uniqueImpressions: integer("unique_impressions").notNull().default(0),
    clicks: integer("clicks").notNull().default(0),
    likes: integer("likes").notNull().default(0),
    comments: integer("comments").notNull().default(0),
    shares: integer("shares").notNull().default(0),
    /** LinkedIn's engagement rate (0..1). */
    engagement: text("engagement").notNull().default("0"),
    createdAt: created(),
  },
  (t) => [primaryKey({ columns: [t.channelId, t.day, t.postUrn] }), index("linkedin_stats_business_idx").on(t.businessId, t.day)],
);

// ---------------- broadcast (feat/broadcast)

export type BroadcastOptions = {
  templateLanguage?: string;
  /** Template body variables in order ({{1}}, {{2}}...), each may hold {{first_name}}, {{last_product}}, {{city}}. */
  templateParams?: string[];
  /** Meta category the template is billed as; broadcasts default to marketing. */
  templateCategory?: string;
  subject?: string;
  /** No more than this many marketing messages per customer in 7 days (default 2). */
  frequencyCap?: number;
  /** Messages per second on this channel (default 20). */
  ratePerSecond?: number;
  /** Over budget: send to as many as the budget allows instead of refusing. */
  allowPartial?: boolean;
};

/**
 * One row per customer a broadcast considered: who got it (and how far it went), who was left out and
 * why. Also the record the weekly frequency cap counts.
 */
export const broadcastRecipients = pgTable(
  "broadcast_recipients",
  {
    id: id(),
    businessId: biz(),
    broadcastId: text("broadcast_id").notNull().references(() => broadcasts.id, { onDelete: "cascade" }),
    contactId: text("contact_id").notNull().references(() => contacts.id, { onDelete: "cascade" }),
    conversationId: text("conversation_id"),
    messageId: text("message_id"),
    /** queued | sent | delivered | read | replied | failed | skipped */
    status: text("status").notNull().default("queued"),
    /** Why it was skipped or failed: no_consent | opted_out | no_address | frequency_cap | budget | error text */
    reason: text("reason"),
    /** Throttle slot: batch n goes out n seconds after the start. */
    batch: integer("batch").notNull().default(0),
    sentAt: timestamp("sent_at", { withTimezone: true }),
    repliedAt: timestamp("replied_at", { withTimezone: true }),
    costMicros: bigint("cost_micros", { mode: "number" }).notNull().default(0),
    createdAt: created(),
  },
  (t) => [
    uniqueIndex("broadcast_recipients_uq").on(t.broadcastId, t.contactId),
    index("broadcast_recipients_batch_idx").on(t.broadcastId, t.batch, t.status),
    index("broadcast_recipients_contact_idx").on(t.contactId, t.sentAt),
  ],
);

// ---------------- ads (feat/ads)

/**
 * One ad per creative variant. Several variants in one campaign share its ad set: an A/B test where Meta
 * spends more on the one that starts more chats.
 */
export const adVariants = pgTable(
  "ad_variants",
  {
    id: id(),
    businessId: biz(),
    campaignId: text("campaign_id").notNull().references(() => adCampaigns.id, { onDelete: "cascade" }),
    label: text("label").notNull().default("A"),
    headline: text("headline").notNull(),
    primaryText: text("primary_text").notNull(),
    description: text("description").notNull().default(""),
    cta: text("cta").notNull().default("WHATSAPP_MESSAGE"),
    language: text("language").notNull().default("en"), // en | pcm
    mediaUrl: text("media_url"),
    mediaType: text("media_type").notNull().default("image"), // image | video
    /** ai | human (edited by a person) */
    origin: text("origin").notNull().default("ai"),
    externalCreativeId: text("external_creative_id"),
    externalAdId: text("external_ad_id"),
    /** draft | paused | active | ended | error */
    status: text("status").notNull().default("draft"),
    createdAt: created(),
  },
  (t) => [index("ad_variants_campaign_idx").on(t.campaignId), index("ad_variants_ad_idx").on(t.businessId, t.externalAdId)],
);

/**
 * Audiences kept on the business's Meta ad account: one per customer group, the "buyers" audience
 * (refreshed weekly) and lookalikes of it. Only customers who agreed to marketing are ever uploaded, hashed.
 */
export const adAudiences = pgTable(
  "ad_audiences",
  {
    id: id(),
    businessId: biz(),
    /** segment | buyers | lookalike */
    kind: text("kind").notNull(),
    /** segment id, "buyers", or "lookalike:<percent>" so there is one of each per business. */
    sourceKey: text("source_key").notNull(),
    segmentId: text("segment_id"),
    name: text("name").notNull(),
    externalId: text("external_id"),
    /** Lookalike size, 1..5 (% of Nigeria's Meta users). */
    ratio: integer("ratio"),
    /** People sent in the last upload (after the consent filter). */
    uploaded: integer("uploaded").notNull().default(0),
    /** ready | syncing | error */
    status: text("status").notNull().default("ready"),
    lastError: text("last_error"),
    syncedAt: timestamp("synced_at", { withTimezone: true }),
    createdAt: created(),
  },
  (t) => [uniqueIndex("ad_audiences_source_uq").on(t.businessId, t.sourceKey)],
);

/** Daily results per ad from Meta's Insights API (restated days are overwritten). Money in minor units. */
export const adInsights = pgTable(
  "ad_insights",
  {
    businessId: biz(),
    campaignId: text("campaign_id").notNull().references(() => adCampaigns.id, { onDelete: "cascade" }),
    /** Meta ad id ("" when only campaign-level figures were available). */
    adId: text("ad_id").notNull().default(""),
    day: date("day").notNull(),
    spend: money("spend").notNull().default(0),
    impressions: integer("impressions").notNull().default(0),
    reach: integer("reach").notNull().default(0),
    clicks: integer("clicks").notNull().default(0),
    /** Click-through rate in basis points (1.25% = 125). */
    ctrBp: integer("ctr_bp").notNull().default(0),
    /** Cost per 1,000 impressions, minor units. */
    cpm: money("cpm").notNull().default(0),
    conversations: integer("conversations").notNull().default(0),
    currency: text("currency").notNull().default("NGN"),
    updatedAt: updated(),
  },
  (t) => [primaryKey({ columns: [t.campaignId, t.adId, t.day] }), index("ad_insights_business_day_idx").on(t.businessId, t.day)],
);

// ---------------- billing (feat/billing)
// Seseo selling itself: plans, subscriptions, Enterprise licences, invoices, partner assets, commission and payouts.
// Money is kobo. Seseo's own Paystack account (PLATFORM_PAYSTACK_SECRET) collects; see docs/BILLING.md.

/** Invoice numbers: SES-<year>-<sequence>. */
export const platformInvoiceSeq = pgSequence("platform_invoice_seq", { startWith: 1001 });

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });

/** One billing record per account: where it stands with Seseo. */
export const accountBilling = pgTable("account_billing", {
  accountId: text("account_id").primaryKey().references(() => accounts.id, { onDelete: "cascade" }),
  /** trial | starter | growth | enterprise */
  plan: text("plan").notNull().default("trial"),
  /** trialing | pilot | active | past_due | read_only | cancelled | comped */
  status: text("status").notNull().default("trialing"),
  trialEndsAt: timestamp("trial_ends_at", { withTimezone: true }),
  pilotEndsAt: timestamp("pilot_ends_at", { withTimezone: true }),
  currentPeriodStart: timestamp("current_period_start", { withTimezone: true }),
  currentPeriodEnd: timestamp("current_period_end", { withTimezone: true }),
  /** Set when a payment is missed: the account goes read-only when this passes. */
  graceEndsAt: timestamp("grace_ends_at", { withTimezone: true }),
  /** Switch to this plan at the next renewal (downgrades), or null. */
  pendingPlan: text("pending_plan"),
  cancelAtPeriodEnd: boolean("cancel_at_period_end").notNull().default(false),
  billingEmail: text("billing_email"),
  /** Paystack customer / subscription codes (Seseo's own account). */
  paystackCustomer: text("paystack_customer"),
  paystackSubscription: text("paystack_subscription"),
  paystackEmailToken: text("paystack_email_token"),
  /** The reusable card authorization, sealed with lib/secret-box. Display fields below are not secret. */
  authorization: text("authorization").notNull().default(""),
  cardBrand: text("card_brand"),
  cardLast4: text("card_last4"),
  cardExp: text("card_exp"),
  /** The owner allows Seseo to charge the saved card on due dates. */
  autoCharge: boolean("auto_charge").notNull().default(true),
  /** Notices already sent, e.g. {"usage:2026-11:80": "2026-11-20T..."} so each goes once. */
  notices: jsonb("notices").$type<Record<string, string>>().notNull().default({}),
  createdAt: created(),
  updatedAt: updated(),
});

/** Enterprise licence (₦2.5m list): outright or deposit + monthly instalments, each one an invoice. */
export const licences = pgTable("licences", {
  id: id(),
  accountId: text("account_id").notNull().references(() => accounts.id, { onDelete: "cascade" }),
  /** outright | instalments */
  mode: text("mode").notNull(),
  /** Licence price before VAT, kobo (list price plus any partner markup). */
  amount: money("amount").notNull(),
  depositPercent: integer("deposit_percent").notNull().default(100),
  months: integer("months").notNull().default(0),
  /** [{ no, due: "2026-12-30", amount }] before VAT. */
  schedule: jsonb("schedule").$type<Array<{ no: number; due: string; amount: number }>>().notNull().default([]),
  /** active | paid | defaulted | cancelled */
  status: text("status").notNull().default("active"),
  paidAt: timestamp("paid_at", { withTimezone: true }),
  createdAt: created(),
});

/** Seseo's invoices to its customers (subscriptions and licence payments). */
export const platformInvoices = pgTable(
  "platform_invoices",
  {
    id: id(),
    accountId: text("account_id").notNull().references(() => accounts.id, { onDelete: "cascade" }),
    /** SES-2026-000123, sequential, for the printed invoice. */
    number: text("number").notNull(),
    /** The payment reference used with Paystack. */
    reference: text("reference").notNull(),
    /** subscription | licence */
    kind: text("kind").notNull(),
    plan: text("plan").notNull(),
    description: text("description").notNull(),
    licenceId: text("licence_id").references(() => licences.id, { onDelete: "set null" }),
    instalmentNo: integer("instalment_no"),
    periodStart: timestamp("period_start", { withTimezone: true }),
    periodEnd: timestamp("period_end", { withTimezone: true }),
    /** List price part and the partner's markup part, both before VAT. subtotal = list + markup. */
    listAmount: money("list_amount").notNull(),
    markup: money("markup").notNull().default(0),
    subtotal: money("subtotal").notNull(),
    /** VAT in basis points (750 = 7.5%), fixed when the invoice is issued. */
    vatBps: integer("vat_bps").notNull().default(750),
    vat: money("vat").notNull().default(0),
    total: money("total").notNull(),
    currency: text("currency").notNull().default("NGN"),
    /** open | paid | void */
    status: text("status").notNull().default("open"),
    dueAt: timestamp("due_at", { withTimezone: true }).notNull(),
    paidAt: timestamp("paid_at", { withTimezone: true }),
    paidVia: text("paid_via"),
    /** Saved-card charge attempts. */
    attempts: integer("attempts").notNull().default(0),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true }),
    lastError: text("last_error"),
    /** Reminder keys already sent: "7d", "1d", "due", "overdue". */
    reminders: jsonb("reminders").$type<string[]>().notNull().default([]),
    providerData: jsonb("provider_data").notNull().default({}),
    billTo: jsonb("bill_to").$type<{ name?: string; email?: string }>().notNull().default({}),
    createdAt: created(),
  },
  (t) => [
    uniqueIndex("platform_invoices_number_uq").on(t.number),
    uniqueIndex("platform_invoices_reference_uq").on(t.reference),
    index("platform_invoices_account_idx").on(t.accountId, t.createdAt),
    index("platform_invoices_due_idx").on(t.status, t.dueAt),
    uniqueIndex("platform_invoices_instalment_uq").on(t.licenceId, t.instalmentNo),
  ],
);

/** Images a partner uploads for their page (logo, hero), served from /p/<slug>/logo and /p/<slug>/hero. */
export const partnerAssets = pgTable(
  "partner_assets",
  {
    id: id(),
    partnerId: text("partner_id").notNull().references(() => partners.id, { onDelete: "cascade" }),
    /** logo | hero */
    kind: text("kind").notNull(),
    contentType: text("content_type").notNull(),
    bytes: bytea("bytes").notNull(),
    size: integer("size").notNull(),
    sha256: text("sha256").notNull(),
    createdAt: created(),
  },
  (t) => [uniqueIndex("partner_assets_uq").on(t.partnerId, t.kind)],
);

/** A partner's earnings from one paid invoice of an account they referred. */
export const partnerCommissions = pgTable(
  "partner_commissions",
  {
    id: id(),
    partnerId: text("partner_id").notNull().references(() => partners.id, { onDelete: "cascade" }),
    accountId: text("account_id").notNull().references(() => accounts.id, { onDelete: "cascade" }),
    invoiceId: text("invoice_id").notNull().references(() => platformInvoices.id, { onDelete: "cascade" }),
    /** The list-price base (before VAT) the percentage applied to. */
    base: money("base").notNull(),
    percent: integer("percent").notNull(),
    /** Commission after the per-deal cap. */
    commission: money("commission").notNull(),
    capped: boolean("capped").notNull().default(false),
    /** The partner's own markup collected on the invoice: theirs in full. */
    markup: money("markup").notNull().default(0),
    /** commission + markup */
    amount: money("amount").notNull(),
    month: text("month").notNull(),
    /** earned | void */
    status: text("status").notNull().default("earned"),
    payoutId: text("payout_id"),
    createdAt: created(),
  },
  (t) => [uniqueIndex("partner_commissions_invoice_uq").on(t.invoiceId), index("partner_commissions_partner_idx").on(t.partnerId, t.month)],
);

/** A partner asking to be paid their balance. Bank details are sealed. */
export const partnerPayouts = pgTable(
  "partner_payouts",
  {
    id: id(),
    partnerId: text("partner_id").notNull().references(() => partners.id, { onDelete: "cascade" }),
    amount: money("amount").notNull(),
    /** Sealed JSON: { bank, accountNumber, accountName }. */
    bank: text("bank").notNull(),
    /** For display: "GTBank ••6789 (Tolu Ade)". */
    bankLabel: text("bank_label").notNull(),
    /** requested | approved | paid | rejected */
    status: text("status").notNull().default("requested"),
    note: text("note"),
    decidedBy: text("decided_by"),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    paidAt: timestamp("paid_at", { withTimezone: true }),
    paidReference: text("paid_reference"),
    createdAt: created(),
  },
  (t) => [index("partner_payouts_status_idx").on(t.status, t.createdAt)],
);

// ---------------- realtime (feat/realtime)

/**
 * Live updates for the dashboard and the website chat. Every change worth showing (a new message, a status,
 * a hand-over, the agent typing) is stored here and announced with pg_notify on one channel, so every web
 * replica's listener hears it. The id is the SSE event id: a browser that reconnects with Last-Event-ID
 * gets what it missed (rows are kept for a day). See lib/realtime and docs/REALTIME_AND_APP.md.
 */
export const realtimeEvents = pgTable(
  "realtime_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    businessId: biz(),
    type: text("type").notNull(),
    data: jsonb("data").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: created(),
  },
  (t) => [index("realtime_events_business_idx").on(t.businessId, t.id), index("realtime_events_created_idx").on(t.createdAt)],
);

/** A staff member's phone or browser that accepts Web Push (one row per device). */
export const pushSubscriptions = pgTable(
  "push_subscriptions",
  {
    id: id(),
    userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    endpoint: text("endpoint").notNull(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    /** "Chrome on Android", for the settings list. */
    label: text("label"),
    failures: integer("failures").notNull().default(0),
    lastSentAt: timestamp("last_sent_at", { withTimezone: true }),
    createdAt: created(),
  },
  (t) => [uniqueIndex("push_subscriptions_endpoint_uq").on(t.endpoint), index("push_subscriptions_user_idx").on(t.userId)],
);

/** Which phone alerts a person wants (hand-overs, approvals, transfers, the morning brief, new chats). */
export const notificationPrefs = pgTable("notification_prefs", {
  userId: text("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  prefs: jsonb("prefs").$type<Record<string, boolean>>().notNull().default({}),
  updatedAt: updated(),
});

/** The guided setup at /app/welcome: steps ticked by hand, and whether the owner closed it. */
export const onboardingProgress = pgTable("onboarding_progress", {
  businessId: text("business_id").primaryKey().references(() => businesses.id, { onDelete: "cascade" }),
  done: jsonb("done").$type<string[]>().notNull().default([]),
  dismissedAt: timestamp("dismissed_at", { withTimezone: true }),
  completedAt: timestamp("completed_at", { withTimezone: true }),
  updatedAt: updated(),
});

// ---------------- payments (feat/payments)

/** One instalment of an order's schedule (orders.schedule). Money in minor units. */
export type Instalment = {
  due: string;
  amount: number;
  paidAt?: string;
  /** Paid into this instalment so far (part payments). */
  paid?: number;
  /** Late fee added when it went overdue; owed on top of `amount` unless waived. */
  lateFee?: number;
  lateFeeWaived?: boolean;
  /** The due date before the first reschedule. */
  originalDue?: string;
};

/**
 * How a business collects money: personal account numbers (dedicated virtual accounts), card auto-debit,
 * instalment reminders, late fees and what customers may reschedule on their own. One row per business;
 * missing row = the defaults below (virtual accounts off, late fees off).
 */
export const collectionSettings = pgTable("collection_settings", {
  businessId: text("business_id").primaryKey().references(() => businesses.id, { onDelete: "cascade" }),
  /** Offer each customer their own account number (Paystack DVA / Flutterwave virtual account). */
  virtualAccounts: boolean("virtual_accounts").notNull().default(false),
  /** paystack | flutterwave */
  virtualAccountProvider: text("virtual_account_provider").notNull().default("paystack"),
  /** Paystack preferred_bank slug: wema-bank | titan-paystack (test-bank in test mode). */
  preferredBank: text("preferred_bank").notNull().default("wema-bank"),
  /** Offer card auto-debit for instalments to customers who opt in. */
  autoDebit: boolean("auto_debit").notNull().default(true),
  /** Instalment reminders 3 and 1 days before, and 1, 3 and 7 days overdue. */
  reminders: boolean("reminders").notNull().default(true),
  lateFeeEnabled: boolean("late_fee_enabled").notNull().default(false),
  /** Late fee in basis points of the instalment (500 = 5%) plus a flat amount. */
  lateFeeBps: integer("late_fee_bps").notNull().default(0),
  lateFeeFlat: money("late_fee_flat").notNull().default(0),
  lateFeeAfterDays: integer("late_fee_after_days").notNull().default(3),
  /** How many days a customer may push a due date on their own through the agent (0 = always a person). */
  customerRescheduleDays: integer("customer_reschedule_days").notNull().default(0),
  customerReschedulesPerOrder: integer("customer_reschedules_per_order").notNull().default(1),
  /** Local day the daily collection run last ran ("2026-11-30"). */
  lastRunDay: text("last_run_day"),
  updatedAt: updated(),
});

/** A customer's own account number. Created only after the customer agreed in chat (consent stored). */
export const virtualAccounts = pgTable(
  "virtual_accounts",
  {
    id: id(),
    businessId: biz(),
    contactId: text("contact_id").notNull().references(() => contacts.id, { onDelete: "cascade" }),
    /** paystack | flutterwave */
    provider: text("provider").notNull(),
    /** pending (waiting for the provider) | needs_validation (provider wants identity checks) | active | failed | deactivated */
    status: text("status").notNull().default("pending"),
    /** Paystack customer code (CUS_...) or Flutterwave order_ref. */
    providerCustomer: text("provider_customer"),
    /** Paystack dedicated account id or Flutterwave tx_ref used to create the account. */
    providerRef: text("provider_ref"),
    accountNumber: text("account_number"),
    accountName: text("account_name"),
    bankName: text("bank_name"),
    /** Plain-language reason when it failed or needs validation, shown to the owner. */
    failureReason: text("failure_reason"),
    consentAt: timestamp("consent_at", { withTimezone: true }).notNull(),
    consentMessageId: text("consent_message_id"),
    raw: jsonb("raw").notNull().default({}),
    createdAt: created(),
    updatedAt: updated(),
  },
  (t) => [
    uniqueIndex("virtual_accounts_contact_uq").on(t.businessId, t.contactId, t.provider),
    index("virtual_accounts_number_idx").on(t.provider, t.accountNumber),
    index("virtual_accounts_customer_idx").on(t.provider, t.providerCustomer),
  ],
);

/**
 * A reusable card authorization from a verified Paystack card payment. Only used for auto-debit once the
 * customer agreed (consentAt). The authorization code is sealed; only last4/bank/brand are ever shown.
 */
export const cardAuthorizations = pgTable(
  "card_authorizations",
  {
    id: id(),
    businessId: biz(),
    contactId: text("contact_id").notNull().references(() => contacts.id, { onDelete: "cascade" }),
    provider: text("provider").notNull().default("paystack"),
    /** Sealed authorization_code. */
    authorization: text("authorization").notNull(),
    /** Paystack's card signature: the same card seen twice is stored once. */
    signature: text("signature").notNull(),
    email: text("email").notNull(),
    last4: text("last4"),
    bank: text("bank"),
    brand: text("brand"),
    expMonth: text("exp_month"),
    expYear: text("exp_year"),
    reusable: boolean("reusable").notNull().default(false),
    /** The customer agreed to be charged automatically on due dates. Null = not (yet) agreed. */
    consentAt: timestamp("consent_at", { withTimezone: true }),
    /** active | revoked */
    status: text("status").notNull().default("active"),
    createdAt: created(),
  },
  (t) => [uniqueIndex("card_auth_uq").on(t.businessId, t.contactId, t.signature)],
);

/** Money a customer has with the business beyond what they owe (over-payments), and its use. Signed amounts. */
export const creditLedger = pgTable(
  "credit_ledger",
  {
    id: id(),
    businessId: biz(),
    contactId: text("contact_id").notNull().references(() => contacts.id, { onDelete: "cascade" }),
    amount: money("amount").notNull(),
    currency: text("currency").notNull().default("NGN"),
    /** overpayment | unmatched_transfer | applied | refund | adjustment */
    reason: text("reason").notNull(),
    paymentId: text("payment_id"),
    orderId: text("order_id"),
    createdAt: created(),
  },
  (t) => [index("credit_ledger_contact_idx").on(t.contactId), uniqueIndex("credit_ledger_payment_uq").on(t.paymentId, t.reason)],
);

/** Refunds and part refunds, always started by a person with payments.confirm and a reason. */
export const refunds = pgTable(
  "refunds",
  {
    id: id(),
    businessId: biz(),
    paymentId: text("payment_id").notNull().references(() => payments.id),
    orderId: text("order_id"),
    contactId: text("contact_id"),
    provider: text("provider").notNull(),
    amount: money("amount").notNull(),
    currency: text("currency").notNull().default("NGN"),
    reason: text("reason").notNull(),
    /** pending | processed | failed | manual (paid back outside a provider, e.g. a bank transfer) */
    status: text("status").notNull().default("pending"),
    providerRef: text("provider_ref"),
    requestedBy: text("requested_by").notNull(),
    raw: jsonb("raw").notNull().default({}),
    createdAt: created(),
    updatedAt: updated(),
  },
  (t) => [index("refunds_payment_idx").on(t.paymentId), index("refunds_business_idx").on(t.businessId, t.createdAt)],
);

/**
 * What the collections run did for one instalment (reminders, late fee, auto-debit attempts). Unique per
 * instalment, due date and kind, so a rerun never sends a reminder twice or charges a card twice.
 */
export const instalmentEvents = pgTable(
  "instalment_events",
  {
    id: id(),
    businessId: biz(),
    orderId: text("order_id").notNull().references(() => orders.id, { onDelete: "cascade" }),
    idx: integer("idx").notNull(),
    due: text("due").notNull(),
    /** remind:-3 | remind:-1 | remind:+1 | remind:+3 | remind:+7 | late_fee | autodebit:1.. | credit */
    kind: text("kind").notNull(),
    detail: jsonb("detail").notNull().default({}),
    createdAt: created(),
  },
  (t) => [uniqueIndex("instalment_events_uq").on(t.orderId, t.idx, t.due, t.kind), index("instalment_events_business_idx").on(t.businessId, t.createdAt)],
);
