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
