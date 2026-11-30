import { eq, sql } from "drizzle-orm";
import { db, schema } from "@/db";

/**
 * The guided setup after sign-up (/app/welcome). Most steps tick themselves from what the business has
 * actually done (a channel connected, products added...); any step can also be ticked by hand. Progress is
 * saved per business, and the owner can close the guide at any time.
 */
export const STEPS = [
  { key: "channels", title: "Connect WhatsApp, Instagram or Facebook", why: "One click with Facebook: your Pages, Instagram and WhatsApp number come together.", href: "/app/channels", cta: "Connect a channel" },
  { key: "products", title: "Add what you sell", why: "Quick-add a few items, or upload your whole list as a CSV. The agent quotes from it.", href: "/app/catalogue", cta: "Add products" },
  { key: "payments", title: "Set how customers pay you", why: "Your bank details for transfers, or your Paystack or Flutterwave key for payment links.", href: "/app/agent#bankName", cta: "Payment details" },
  { key: "rules", title: "Teach your rules and answers", why: "Delivery areas, opening hours, discounts you allow: the agent sticks to them.", href: "/app/agent", cta: "Train the agent" },
  { key: "playground", title: "Try your agent", why: "Chat with it as a customer would. Nothing is sent to anyone.", href: "/app/agent#pg-h", cta: "Open the playground" },
  { key: "widget", title: "Put the chat on your website", why: "One line of code adds Seso's chat bubble to your site.", href: "/app/channels", cta: "Get the code" },
  { key: "teammate", title: "Invite a teammate", why: "Share the inbox; each person gets their own sign-in and alerts.", href: "/app/team", cta: "Invite someone" },
  { key: "brief", title: "Choose where your money brief goes", why: "A WhatsApp number for your morning figures (email works too).", href: "/app/settings#brief-h", cta: "Set the number" },
] as const;
export type StepKey = (typeof STEPS)[number]["key"];
export const isStep = (k: string): k is StepKey => STEPS.some((s) => s.key === k);

/** What the data already shows is done, step by step. */
export async function detectSteps(businessId: string): Promise<Record<StepKey, boolean>> {
  const r = await db.execute<Record<StepKey, boolean>>(sql`
    select
      exists(select 1 from channels where business_id = b.id and kind in ('whatsapp','instagram','messenger') and status = 'active') as channels,
      exists(select 1 from products where business_id = b.id) as products,
      (b.secrets <> '' or coalesce(b.playbook #>> '{payments,bank,accountNumber}', '') <> '') as payments,
      exists(select 1 from knowledge where business_id = b.id and created_at > b.created_at + interval '1 minute') as rules,
      exists(select 1 from contact_identities where business_id = b.id and channel_kind = 'webchat' and handle like 'playground-%') as playground,
      exists(
        select 1 from conversations c join channels ch on ch.id = c.channel_id and ch.kind = 'webchat'
        where c.business_id = b.id
          and not exists (select 1 from contact_identities i where i.contact_id = c.contact_id and i.handle like 'playground-%')
      ) as widget,
      ((select count(*) from memberships m where m.account_id = b.account_id) > 1 or exists(select 1 from invites v where v.account_id = b.account_id)) as teammate,
      coalesce(b.brief_to ->> 'whatsapp', '') <> '' as brief
    from businesses b where b.id = ${businessId}`);
  const row = r.rows[0] ?? {};
  return Object.fromEntries(STEPS.map((s) => [s.key, Boolean((row as Record<string, unknown>)[s.key])])) as Record<StepKey, boolean>;
}

export async function onboardingStatus(businessId: string) {
  const [[progress], auto] = await Promise.all([
    db.select().from(schema.onboardingProgress).where(eq(schema.onboardingProgress.businessId, businessId)),
    detectSteps(businessId),
  ]);
  const manual = new Set(progress?.done ?? []);
  const steps = STEPS.map((s) => ({ ...s, auto: auto[s.key], done: auto[s.key] || manual.has(s.key) }));
  const done = steps.filter((s) => s.done).length;
  const complete = done === steps.length;
  if (complete && !progress?.completedAt) {
    await db
      .insert(schema.onboardingProgress)
      .values({ businessId, completedAt: new Date() })
      .onConflictDoUpdate({ target: schema.onboardingProgress.businessId, set: { completedAt: new Date(), updatedAt: new Date() } });
  }
  return {
    steps,
    done,
    total: steps.length,
    percent: Math.round((done / steps.length) * 100),
    complete,
    dismissed: !!progress?.dismissedAt,
    /** Show the guide (and the inbox card) until it is finished or closed. */
    active: !complete && !progress?.dismissedAt,
    next: steps.find((s) => !s.done) ?? null,
  };
}

export async function markStep(businessId: string, key: StepKey, done = true) {
  const [p] = await db.select().from(schema.onboardingProgress).where(eq(schema.onboardingProgress.businessId, businessId));
  const set = new Set(p?.done ?? []);
  if (done) set.add(key);
  else set.delete(key);
  const next = STEPS.map((s) => s.key).filter((k) => set.has(k));
  await db
    .insert(schema.onboardingProgress)
    .values({ businessId, done: next })
    .onConflictDoUpdate({ target: schema.onboardingProgress.businessId, set: { done: next, updatedAt: new Date() } });
  return next;
}

export async function dismissOnboarding(businessId: string, dismissed = true) {
  const at = dismissed ? new Date() : null;
  await db
    .insert(schema.onboardingProgress)
    .values({ businessId, dismissedAt: at })
    .onConflictDoUpdate({ target: schema.onboardingProgress.businessId, set: { dismissedAt: at, updatedAt: new Date() } });
}
