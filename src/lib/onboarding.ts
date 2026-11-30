import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, schema } from "@/db";
import { INDUSTRY_PACKS, playbookSchema } from "@/lib/agent/playbook";
import { slugify } from "@/lib/refs";

/** A new business with its industry's starting rules, booking types, answers and a website chat channel. */
export async function createBusiness(input: { accountId: string; name: string; industry: string; timezone?: string; currency?: string }) {
  const pack = INDUSTRY_PACKS[input.industry] ?? INDUSTRY_PACKS.retail;
  let slug = slugify(input.name);
  for (let i = 0; ; i++) {
    const s = i ? `${slug}-${i + 1}` : slug;
    const [taken] = await db.select({ id: schema.businesses.id }).from(schema.businesses).where(eq(schema.businesses.slug, s));
    if (!taken) {
      slug = s;
      break;
    }
  }
  // New businesses start with a person approving every sale (DECISIONS.md #5); switch to "auto" after the pilot.
  const playbook = playbookSchema.parse({ rules: pack.rules, replyMode: "approve_sales" });
  const [business] = await db
    .insert(schema.businesses)
    .values({ accountId: input.accountId, name: input.name, slug, industry: input.industry in INDUSTRY_PACKS ? input.industry : "retail", playbook, timezone: input.timezone ?? "Africa/Lagos", currency: input.currency ?? "NGN" })
    .returning();
  if (pack.bookingTypes.length) {
    await db.insert(schema.bookingTypes).values(pack.bookingTypes.map((t) => ({ businessId: business.id, key: t.key, name: t.name, durationMin: t.durationMin, requirements: t.requirements ?? null, capacity: t.capacity ?? 1 })));
  }
  if (pack.knowledge.length) await db.insert(schema.knowledge).values(pack.knowledge.map((k) => ({ businessId: business.id, ...k })));
  await db.insert(schema.channels).values({ businessId: business.id, kind: "webchat", name: "Website chat", externalId: `wc_${randomBytes(12).toString("base64url")}`, config: { color: "#1D4ED8", greeting: `Hi! How can we help you today?` } });
  return business;
}

export async function createAccount(input: { name: string; email: string; passwordHash: string; businessName: string; industry: string; partnerSlug?: string | null; phone?: string | null }) {
  return db.transaction(async () => {
    let partnerId: string | null = null;
    if (input.partnerSlug) {
      // Only an active partner earns from a sign-up; slugs are matched case-insensitively.
      const [p] = await db.select({ id: schema.partners.id, status: schema.partners.status }).from(schema.partners).where(eq(schema.partners.slug, input.partnerSlug.trim().toLowerCase()));
      partnerId = p?.status === "active" ? p.id : null;
    }
    const [account] = await db.insert(schema.accounts).values({ name: input.businessName, partnerId, trialEndsAt: new Date(Date.now() + 30 * 86400_000) }).returning();
    const [user] = await db.insert(schema.users).values({ email: input.email.toLowerCase(), name: input.name, phone: input.phone ?? null, passwordHash: input.passwordHash }).returning();
    await db.insert(schema.memberships).values({ userId: user.id, accountId: account.id, role: "owner" });
    const business = await createBusiness({ accountId: account.id, name: input.businessName, industry: input.industry });
    await db.update(schema.businesses).set({ briefTo: { email: input.email.toLowerCase(), whatsapp: input.phone ?? undefined } }).where(eq(schema.businesses.id, business.id));
    return { account, user, business };
  });
}
