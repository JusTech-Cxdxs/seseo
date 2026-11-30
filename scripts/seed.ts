/**
 * Demo data: an invented vehicle dealer and an invented fashion shop under one owner, with channels,
 * a catalogue, customers, chats, orders and a partner. Safe to run again: it skips when the demo owner exists.
 * Every name, number and company here is made up.
 *
 *   npm run db:seed            (SEED_RESET=1 to wipe the demo account first)
 */
import "./load-env";
import { eq } from "drizzle-orm";
import bcrypt from "bcryptjs";
import { db, pool, schema } from "@/db";
import { readPlaybook } from "@/lib/agent/playbook";
import { createBusiness } from "@/lib/onboarding";
import { seal } from "@/lib/secret-box";

const EMAIL = process.env.SEED_EMAIL ?? "demo@seseo.app";
const PASSWORD = process.env.SEED_PASSWORD ?? "Seseo-demo-2026";
const m = (naira: number) => naira * 100;

async function main() {
  const [existing] = await db.select().from(schema.users).where(eq(schema.users.email, EMAIL));
  if (existing && process.env.SEED_RESET !== "1") {
    console.log(`Demo owner ${EMAIL} already exists; nothing to do (SEED_RESET=1 to rebuild).`);
    return;
  }
  if (existing) {
    const ms = await db.select().from(schema.memberships).where(eq(schema.memberships.userId, existing.id));
    for (const x of ms) await db.delete(schema.accounts).where(eq(schema.accounts.id, x.accountId));
    await db.delete(schema.users).where(eq(schema.users.id, existing.id));
    await db.delete(schema.partners).where(eq(schema.partners.slug, "tolu-digital"));
  }

  const [account] = await db.insert(schema.accounts).values({ name: "Eko Group (demo)", plan: "growth" }).returning();
  const [user] = await db.insert(schema.users).values({ email: EMAIL, name: "Demo Owner", passwordHash: await bcrypt.hash(PASSWORD, 12), isPlatformAdmin: true }).returning();
  await db.insert(schema.memberships).values({ userId: user.id, accountId: account.id, role: "owner" });

  // ---------------------------------------------------------------- an invented vehicle dealer
  const motors = await createBusiness({ accountId: account.id, name: "Eko Motors", industry: "automotive" });
  const pb = readPlaybook(motors.playbook);
  await db
    .update(schema.businesses)
    .set({
      playbook: {
        ...pb,
        // The demo shows the agent selling on its own; real new businesses start in approve_sales.
        replyMode: "auto",
        agentName: "Ada",
        maxDiscountPercent: 2,
        approvalAbove: m(80_000_000),
        businessHours: "Monday to Friday 8am–5pm, Saturday 9am–2pm",
        address: "12 Demo Avenue, Victoria Island, Lagos",
        website: "ekomotors.example",
        payments: { providers: ["paystack", "transfer"], bank: { bank: "Demo Bank", accountNumber: "0123456789", accountName: "Eko Motors Ltd" }, allowInstalments: true, minDepositPercent: 30 },
      },
      briefTo: { email: EMAIL, whatsapp: "+2348000000001" },
      secrets: seal(JSON.stringify({ paystackSecret: "sk_test_demo" })),
    })
    .where(eq(schema.businesses.id, motors.id));

  const channelRows = [
    { kind: "whatsapp", name: "WhatsApp · Sales line", externalId: "100000000000001", config: { display: "+234 800 000 0001", wabaId: "200000000000001", templates: { booking_reminder: "booking_reminder", payment_reminder: "payment_reminder", nudge: "follow_up" } } },
    { kind: "instagram", name: "Instagram · @ekomotors", externalId: "17840000000000001", config: { handle: "@ekomotors" } },
    { kind: "messenger", name: "Facebook · Eko Motors", externalId: "300000000000001", config: {} },
    { kind: "tiktok", name: "TikTok · @ekomotors", externalId: "tt_ekomotors", config: { publishMode: "remind" } },
    { kind: "linkedin", name: "LinkedIn · Eko Motors", externalId: "90000001", config: {} },
    { kind: "email", name: "Email · sales@", externalId: "sales@ekomotors.example", config: {} },
  ];
  const channels = await db
    .insert(schema.channels)
    .values(channelRows.map((c) => ({ ...c, businessId: motors.id, secrets: seal(JSON.stringify({ accessToken: "demo-token" })) })))
    .returning();
  const [web] = await db.select().from(schema.channels).where(eq(schema.channels.businessId, motors.id)).then((r) => r.filter((c) => c.kind === "webchat"));
  await db.update(schema.channels).set({ externalId: "wc_demo_ekomotors" }).where(eq(schema.channels.id, web.id));

  const products = await db
    .insert(schema.products)
    .values([
      { businessId: motors.id, sku: "TRK-N55", name: "Demo N55 Light Truck", category: "Trucks", price: m(38_500_000), floorPrice: m(37_800_000), stock: 6, bookingKind: "test_drive", instalmentMonths: 12, description: "3.5-tonne light truck for city deliveries. Diesel, manual, 5-speed.", attributes: { Payload: "3.5 t", Engine: "3.0L diesel", Gearbox: "5-speed manual", Warranty: "3 years / 100,000 km" }, images: [] },
      { businessId: motors.id, sku: "TRK-F90", name: "Demo F90 Heavy Truck", category: "Trucks", price: m(72_000_000), floorPrice: m(70_500_000), stock: 2, bookingKind: "test_drive", instalmentMonths: 18, description: "Heavy-duty truck for haulage and construction.", attributes: { Payload: "16 t", Engine: "7.8L diesel", Gearbox: "6-speed manual" }, images: [] },
      { businessId: motors.id, sku: "PKP-D2", name: "Demo D2 Pickup", category: "Pickups", price: m(29_900_000), floorPrice: m(29_300_000), stock: 9, bookingKind: "test_drive", instalmentMonths: 12, description: "Double-cab pickup, 4x4, built for Nigerian roads.", attributes: { Drive: "4x4", Engine: "1.9L diesel", Seats: "5", Colours: "white, silver, red" }, images: [] },
      { businessId: motors.id, sku: "BUS-18", name: "Demo 18-Seater Bus", category: "Buses", price: m(45_000_000), stock: 3, bookingKind: "test_drive", description: "18-seat staff and school bus with air conditioning.", attributes: { Seats: "18", Engine: "3.0L diesel" }, images: [] },
      { businessId: motors.id, sku: "SRV-MIN", name: "Minor service package", category: "Service", price: m(185_000), description: "Oil, filters and a 40-point check.", attributes: { Duration: "2 hours" }, bookingKind: "service", images: [] },
    ])
    .returning();
  await db.insert(schema.knowledge).values([
    { businessId: motors.id, title: "Delivery", body: "Vehicles are delivered within Lagos in 3 to 5 working days after full payment, and nationwide in 7 to 10 days. Delivery is free within Lagos.", tags: ["delivery", "shipping"] },
    { businessId: motors.id, title: "Warranty", body: "Every new vehicle comes with the manufacturer's 3-year or 100,000 km warranty, whichever comes first, serviced at our workshop.", tags: ["warranty", "guarantee"] },
    { businessId: motors.id, title: "Documents", body: "We register the vehicle for you. You need a valid ID, proof of address, and for companies the CAC certificate.", tags: ["registration", "papers", "documents"] },
  ]);

  // Customers and a few chats so the inbox, profile and brief have something to show.
  const wa = channels.find((c) => c.kind === "whatsapp")!;
  const ig = channels.find((c) => c.kind === "instagram")!;
  const people = [
    { name: "Chidi Okafor", phone: "+2348000000101", stage: "customer", lifetimeValue: m(38_500_000), birthday: "1900-" + new Date().toISOString().slice(5, 10), marketingConsent: true, city: "Lagos", summary: "Runs a logistics company with 4 trucks. Bought an N55 in October; considering two more for Q1." },
    { name: "Aisha Bello", phone: "+2348000000102", stage: "prospect", lifetimeValue: 0, city: "Abuja", summary: "Comparing the D2 Pickup with a competitor. Wants white. Asked about financing." },
    { name: "Tunde Adeyemi", phone: "+2348000000103", stage: "lead", lifetimeValue: 0, city: "Ibadan", summary: "School proprietor looking for an 18-seater bus." },
  ];
  const contacts = await db.insert(schema.contacts).values(people.map((p) => ({ ...p, businessId: motors.id, lastSeenAt: new Date(), source: { channel: "whatsapp" } }))).returning();
  await db.insert(schema.contactIdentities).values(contacts.map((c) => ({ businessId: motors.id, contactId: c.id, channelKind: "whatsapp", handle: c.phone!.slice(1), displayName: c.name })));
  await db.insert(schema.contactFacts).values([
    { businessId: motors.id, contactId: contacts[0].id, kind: "business", label: "Company", value: "Okafor Haulage", addedBy: "ai" },
    { businessId: motors.id, contactId: contacts[0].id, kind: "intent", label: "Quantity interested", value: "2", addedBy: "ai" },
    { businessId: motors.id, contactId: contacts[0].id, kind: "family", label: "Daughter", value: "Ngozi, just started university", addedBy: "ai" },
    { businessId: motors.id, contactId: contacts[1].id, kind: "preference", label: "Colour preference", value: "white", addedBy: "ai" },
    { businessId: motors.id, contactId: contacts[1].id, kind: "objection", label: "Price concern", value: "Thinks the competitor's pickup is cheaper", addedBy: "ai" },
    { businessId: motors.id, contactId: contacts[2].id, kind: "intent", label: "Needs", value: "18-seater bus for school runs", addedBy: "ai" },
  ]);
  const ago = (h: number) => new Date(Date.now() - h * 3600_000);
  const convs = await db
    .insert(schema.conversations)
    .values([
      { businessId: motors.id, contactId: contacts[0].id, channelId: wa.id, status: "waiting_customer", lastInboundAt: ago(20), lastMessageAt: ago(20), lastPreview: "Thank you! Payment for order SO-2026-DEMO01 is complete." },
      { businessId: motors.id, contactId: contacts[1].id, channelId: wa.id, status: "needs_human", mode: "human", handoffReason: "Asked for a financing quote", priority: 1, lastInboundAt: ago(2), lastMessageAt: ago(2), lastPreview: "Can your bank partner do 24 months?", unread: 1 },
      { businessId: motors.id, contactId: contacts[2].id, channelId: wa.id, status: "open", lastInboundAt: ago(0.2), lastMessageAt: ago(0.2), lastPreview: "How much is the 18 seater bus?", unread: 1 },
    ])
    .returning();
  await db.insert(schema.messages).values([
    { businessId: motors.id, conversationId: convs[0].id, channelId: wa.id, direction: "in", author: "customer", body: "Good morning, I want to pay for the N55 now", externalId: "seed-1", createdAt: ago(22) },
    { businessId: motors.id, conversationId: convs[0].id, channelId: wa.id, direction: "out", author: "ai", body: "Good morning Chidi! Your order SO-2026-DEMO01 comes to ₦38,500,000. Pay securely here: http://localhost:3000/pay/PAY-2026-DEMO0001", status: "read", createdAt: ago(21.9) },
    { businessId: motors.id, conversationId: convs[0].id, channelId: wa.id, direction: "out", author: "system", body: "Thank you! Payment for order SO-2026-DEMO01 is complete. Our team will be in touch about delivery.", status: "delivered", createdAt: ago(20) },
    { businessId: motors.id, conversationId: convs[1].id, channelId: wa.id, direction: "in", author: "customer", body: "I like the D2 pickup in white. Can your bank partner do 24 months?", externalId: "seed-2", createdAt: ago(2) },
    { businessId: motors.id, conversationId: convs[2].id, channelId: wa.id, direction: "in", author: "customer", body: "How much is the 18 seater bus?", externalId: "seed-3", createdAt: ago(0.2) },
  ]);
  const [order] = await db
    .insert(schema.orders)
    .values({ businessId: motors.id, reference: "SO-2026-DEMO01", contactId: contacts[0].id, conversationId: convs[0].id, items: [{ productId: products[0].id, name: products[0].name, qty: 1, unitPrice: products[0].price }], subtotal: products[0].price, total: products[0].price, paid: products[0].price, status: "paid", attribution: { channel: "whatsapp", referral: { headline: "N55 November offer", sourceType: "ad" } } })
    .returning();
  await db.insert(schema.payments).values({ businessId: motors.id, orderId: order.id, contactId: contacts[0].id, provider: "paystack", reference: "PAY-2026-DEMO0001", amount: products[0].price, status: "paid", paidAt: ago(20), confirmedBy: "paystack" });
  await db.insert(schema.orders).values({ businessId: motors.id, reference: "SO-2026-DEMO02", contactId: contacts[1].id, conversationId: convs[1].id, items: [{ productId: products[2].id, name: products[2].name, qty: 1, unitPrice: products[2].price }], subtotal: products[2].price, total: products[2].price, status: "pending" });
  void ig;

  // ---------------------------------------------------------------- an invented fashion shop (second business, same owner)
  const shop = await createBusiness({ accountId: account.id, name: "Adire House", industry: "fashion" });
  await db.update(schema.businesses).set({ playbook: { ...readPlaybook(shop.playbook), replyMode: "auto", agentName: "Tola", payments: { providers: ["transfer"], bank: { bank: "Demo Bank", accountNumber: "0987654321", accountName: "Adire House" }, allowInstalments: false, minDepositPercent: 50 } } }).where(eq(schema.businesses.id, shop.id));
  await db.insert(schema.products).values([
    { businessId: shop.id, name: "Adire two-piece set", category: "Women", price: m(45_000), stock: 20, description: "Hand-dyed adire cotton, sizes 8 to 18.", attributes: { Sizes: "8–18" }, images: [] },
    { businessId: shop.id, name: "Agbada (made to measure)", category: "Men", price: m(120_000), description: "Three-piece agbada, ready in 10 days.", attributes: { Lead: "10 days" }, images: [] },
  ]);

  // ---------------------------------------------------------------- a partner (reseller) with a white-label page
  await db.insert(schema.partners).values({
    userId: user.id,
    slug: "tolu-digital",
    name: "Tolu Digital",
    email: "partner@example.com",
    markupPercent: 10,
    commissionPercent: 20,
    page: { brand: "Tolu Sales Desk", headline: "An AI sales team for your business, set up by Tolu Digital", color: "#7C3AED" },
  });

  console.log(`Demo ready. Sign in at /login with ${EMAIL} / ${PASSWORD}`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
