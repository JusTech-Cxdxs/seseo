/** Platform billing settings: Seseo's own Paystack account and invoice terms. Read lazily from the environment. */
const clean = (v: string | undefined) => (v ?? "").trim().replace(/^(['"`])([\s\S]*)\1$/, "$2").trim();
const num = (v: string | undefined, d: number) => {
  const n = Number(clean(v));
  return clean(v) !== "" && Number.isFinite(n) && n >= 0 ? n : d;
};

export const billingConfig = {
  /** Seseo's own Paystack secret key (not a business's). Signs platform webhooks too. */
  get paystackSecret() {
    return clean(process.env.PLATFORM_PAYSTACK_SECRET);
  },
  /** Optional Paystack plan codes: when set, Paystack runs the monthly subscription itself. */
  paystackPlan(plan: string) {
    return clean(process.env[`PLATFORM_PAYSTACK_PLAN_${plan.toUpperCase()}`]);
  },
  /** VAT in basis points: 7.5% = 750. PLATFORM_VAT_PERCENT=0 switches the line off. */
  get vatBps() {
    return Math.round(num(process.env.PLATFORM_VAT_PERCENT, 7.5) * 100);
  },
  get graceDays() {
    return num(process.env.PLATFORM_GRACE_DAYS, 7);
  },
  get trialDays() {
    return num(process.env.PLATFORM_TRIAL_DAYS, 30);
  },
  get pilotDays() {
    return num(process.env.PLATFORM_PILOT_DAYS, 30);
  },
  /** Most commission one referred account can earn a partner, in kobo (default ₦1,000,000). */
  get commissionCap() {
    return Math.round(num(process.env.PLATFORM_COMMISSION_CAP, 1_000_000) * 100);
  },
  /** Smallest payout a partner can ask for, in kobo (default ₦5,000). */
  get minPayout() {
    return Math.round(num(process.env.PLATFORM_MIN_PAYOUT, 5_000) * 100);
  },
  /** Who the invoice is from. */
  get seller() {
    return {
      name: clean(process.env.PLATFORM_LEGAL_NAME) || "Just Technologies Ltd (Seseo)",
      address: clean(process.env.PLATFORM_ADDRESS) || "Lagos, Nigeria",
      tin: clean(process.env.PLATFORM_TIN),
      email: clean(process.env.PLATFORM_BILLING_EMAIL) || "billing@seseo.app",
    };
  },
};

export const DAY = 86_400_000;
