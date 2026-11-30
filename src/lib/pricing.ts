/** List prices in naira (kobo internally). Partners add their own markup on top on their white-label pages. */
export const PLANS = [
  {
    key: "starter",
    name: "Starter",
    monthly: 45_000_00,
    blurb: "One business getting every chat answered.",
    features: ["1 business", "WhatsApp, Instagram, Facebook and website chat", "1,500 agent replies a month", "Payment links and bank transfer tracking", "Customer memory and follow-ups", "Morning money brief"],
  },
  {
    key: "growth",
    name: "Growth",
    monthly: 150_000_00,
    blurb: "For owners running several businesses or a busy sales team.",
    features: ["Up to 10 businesses", "Every channel, comments and post scheduling", "10,000 agent replies a month", "Bookings and reminders (test drives, visits, appointments)", "Ads that learn from real buyers", "API and webhooks for your other software", "Team roles and hand-over"],
    highlight: true,
  },
  {
    key: "enterprise",
    name: "Enterprise",
    oneOff: 2_500_000_00,
    blurb: "Dealer groups and large organisations: we train it on how you sell.",
    features: ["Up to 50 businesses and branches", "30-day guided pilot: we train the agent with your team", "Connects to EJO, SAP or your ERP", "Dedicated WhatsApp templates and approvals", "Pay outright or in instalments", "Priority support"],
  },
] as const;

export type PlanKey = "trial" | "starter" | "growth" | "enterprise";
export const PAID_PLANS = ["starter", "growth", "enterprise"] as const;

/** Every channel kind Seseo supports. */
export const ALL_CHANNELS = ["whatsapp", "instagram", "messenger", "tiktok", "linkedin", "email", "webchat", "telegram", "sms"] as const;

/**
 * What each plan includes. Agent replies are counted per account per calendar month (UTC) in the usage
 * table. Above the reply limit the agent keeps working but every reply waits for a person (soft cap).
 * The trial lets people test every channel; Starter is the four core ones.
 */
export const LIMITS: Record<PlanKey, { businesses: number; replies: number; channels: readonly string[] }> = {
  trial: { businesses: 3, replies: 1_000, channels: ALL_CHANNELS },
  starter: { businesses: 1, replies: 1_500, channels: ["whatsapp", "instagram", "messenger", "webchat"] },
  growth: { businesses: 10, replies: 10_000, channels: ALL_CHANNELS },
  enterprise: { businesses: 50, replies: 50_000, channels: ALL_CHANNELS },
};

export function limitsFor(plan: string) {
  return LIMITS[(plan in LIMITS ? plan : "trial") as PlanKey];
}

export function planInfo(key: string) {
  return PLANS.find((p) => p.key === key);
}

/** List price of a plan in kobo before VAT: monthly for Starter/Growth, the licence for Enterprise. */
export function listPrice(key: string) {
  const p = planInfo(key);
  if (!p) return 0;
  return "monthly" in p ? p.monthly : p.oneOff;
}
