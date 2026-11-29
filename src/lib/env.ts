/** One place for configuration, read lazily so builds work without a full environment. */
const clean = (v: string | undefined) => (v ?? "").trim().replace(/^(['"`])([\s\S]*)\1$/, "$2").trim();

export const env = {
  get appUrl() {
    return (clean(process.env.APP_URL) || "http://localhost:3000").replace(/\/+$/, "");
  },
  get authSecret() {
    const s = clean(process.env.AUTH_SECRET);
    if (!s || s.length < 32) throw new Error("AUTH_SECRET must be set to a random string of at least 32 characters.");
    return s;
  },
  get anthropicKey() {
    return clean(process.env.ANTHROPIC_API_KEY || process.env.SESEO_LLM_API_KEY);
  },
  get model() {
    return clean(process.env.SESEO_LLM_MODEL) || "claude-sonnet-5-5";
  },
  get fastModel() {
    return clean(process.env.SESEO_LLM_FAST_MODEL) || "claude-haiku-5-5";
  },
  get llmBaseUrl() {
    return (clean(process.env.SESEO_LLM_BASE_URL) || "https://api.anthropic.com").replace(/\/+$/, "");
  },
  /** Meta app (WhatsApp, Instagram, Messenger share one app). */
  get metaAppSecret() {
    return clean(process.env.META_APP_SECRET);
  },
  get metaVerifyToken() {
    return clean(process.env.META_VERIFY_TOKEN);
  },
  get graphVersion() {
    return clean(process.env.META_GRAPH_VERSION) || "v23.0";
  },
  get paystackSecret() {
    return clean(process.env.PAYSTACK_SECRET_KEY);
  },
  get flutterwaveSecret() {
    return clean(process.env.FLUTTERWAVE_SECRET_KEY);
  },
  get flutterwaveHash() {
    return clean(process.env.FLUTTERWAVE_WEBHOOK_HASH);
  },
  get cronSecret() {
    return clean(process.env.CRON_SECRET);
  },
  /** "live" sends to platforms; "dry-run" records what would be sent (default outside production). */
  get deliveryMode(): "live" | "dry-run" {
    const v = clean(process.env.SESEO_DELIVERY);
    if (v === "live" || v === "dry-run") return v;
    return process.env.NODE_ENV === "production" ? "live" : "dry-run";
  },
  get trustedIpHeader() {
    return clean(process.env.TRUSTED_IP_HEADER).toLowerCase();
  },
};
