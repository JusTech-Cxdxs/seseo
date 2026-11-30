import { z } from "zod";

/**
 * How a business wants its agent to sell. Set under Agent → Training; every field has a safe default.
 * The agent can never go beyond these: discounts, which payment methods, when to call a person.
 */
export const playbookSchema = z.object({
  agentName: z.string().max(40).default("Ada"),
  voice: z.string().max(400).default("Warm, polite and brief. Sounds like a helpful Nigerian sales person, never pushy."),
  /** match = answer in the customer's language (English, Pidgin, Yoruba, Hausa, Igbo, French). */
  language: z.enum(["match", "en"]).default("match"),
  rules: z.array(z.string().max(300)).max(40).default([]),
  maxDiscountPercent: z.number().min(0).max(50).default(0),
  /** Orders above this (minor units) go to a person before a payment link is sent. 0 = no limit. */
  approvalAbove: z.number().int().min(0).default(0),
  handoffKeywords: z.array(z.string().max(60)).max(40).default([]),
  payments: z
    .object({
      providers: z.array(z.enum(["paystack", "flutterwave", "transfer"])).default(["transfer"]),
      bank: z.object({ bank: z.string(), accountNumber: z.string(), accountName: z.string() }).partial().default({}),
      allowInstalments: z.boolean().default(false),
      minDepositPercent: z.number().min(0).max(100).default(30),
    })
    .default({ providers: ["transfer"], bank: {}, allowInstalments: false, minDepositPercent: 30 }),
  /** Follow up a quiet chat after this many hours (0 = never). */
  nudgeAfterHours: z.number().min(0).max(240).default(20),
  /** Public replies to comments: keep them short and move the chat to DM. */
  commentStyle: z.enum(["reply_and_dm", "dm_only", "reply_only", "off"]).default("reply_and_dm"),
  businessHours: z.string().max(200).default("Monday to Saturday, 8am to 6pm"),
  address: z.string().max(300).default(""),
  website: z.string().max(200).default(""),
  signature: z.string().max(80).default(""),
  birthdayGreetings: z.boolean().default(true),
  /**
   * auto: the agent's replies go out at once.
   * approve_sales: replies that create an order, send a payment link, give a discount or book a slot wait
   *   for a person to approve them; everything else goes out at once.
   * approve_all: every reply waits for a person (good for the first weeks of a new client).
   */
  replyMode: z.enum(["auto", "approve_sales", "approve_all"]).default("auto"),
  /** Tell the owner by WhatsApp/email when a chat has waited this many minutes for a person (0 = never). */
  escalateAfterMinutes: z.number().int().min(0).max(1440).default(30),
});

export const SALES_TOOLS = new Set(["create_order", "send_payment_link", "bank_transfer_details", "pay_by_transfer", "book"]);

/** Does this reply need a person's approval before it goes out? */
export function needsApproval(pb: { replyMode: string }, toolsUsed: string[]) {
  if (pb.replyMode === "approve_all") return true;
  if (pb.replyMode === "approve_sales") return toolsUsed.some((t) => SALES_TOOLS.has(t));
  return false;
}

export type Playbook = z.infer<typeof playbookSchema>;

export function readPlaybook(raw: unknown): Playbook {
  const r = playbookSchema.safeParse(raw ?? {});
  return r.success ? r.data : playbookSchema.parse({});
}

/** Starting points per industry: rules, booking types and knowledge, applied when a business is created. */
export const INDUSTRY_PACKS: Record<
  string,
  { label: string; rules: string[]; bookingTypes: Array<{ key: string; name: string; durationMin: number; requirements?: string; capacity?: number }>; knowledge: Array<{ title: string; body: string }> }
> = {
  automotive: {
    label: "Vehicles (dealers, assemblers, workshops)",
    rules: [
      "Offer a test drive to anyone comparing models or asking about driving feel.",
      "For fleet buyers (3 or more vehicles) collect company name and fleet size, then hand over to the fleet desk.",
      "Ask whether they will pay cash, through a bank financing scheme, or trade in a vehicle.",
      "Never promise delivery dates; say the sales team confirms stock and delivery.",
      "Proforma invoices are prepared by a person: collect the company name and hand over.",
    ],
    bookingTypes: [
      { key: "test_drive", name: "Test drive", durationMin: 45, requirements: "Bring a valid driver's licence.", capacity: 2 },
      { key: "showroom_visit", name: "Showroom visit", durationMin: 60, capacity: 4 },
      { key: "service", name: "Vehicle service", durationMin: 120, capacity: 6 },
    ],
    knowledge: [
      { title: "Financing", body: "We work with partner banks on vehicle financing. A sales person will share current terms and the documents needed." },
      { title: "Trade-in", body: "We accept trade-ins. Share the make, model, year and mileage, and a person will value it." },
    ],
  },
  retail: {
    label: "Shops and online stores",
    rules: ["Confirm size, colour and quantity before creating the order.", "Share the delivery fee for the customer's area before payment."],
    bookingTypes: [{ key: "pickup", name: "Store pick-up", durationMin: 15, capacity: 5 }],
    knowledge: [{ title: "Delivery", body: "We deliver within Lagos in 1 to 2 days and nationwide in 3 to 5 days." }],
  },
  fashion: {
    label: "Fashion and tailoring",
    rules: ["Ask for measurements or the usual size.", "Custom orders need a 50% deposit."],
    bookingTypes: [{ key: "fitting", name: "Fitting", durationMin: 30, capacity: 2 }],
    knowledge: [],
  },
  food: {
    label: "Food, catering and restaurants",
    rules: ["Ask for the delivery address and time.", "Party orders need 48 hours' notice."],
    bookingTypes: [{ key: "reservation", name: "Table reservation", durationMin: 90, capacity: 10 }],
    knowledge: [],
  },
  beauty: {
    label: "Beauty, salons and spas",
    rules: ["Offer the next free appointment.", "A deposit secures the appointment."],
    bookingTypes: [{ key: "appointment", name: "Appointment", durationMin: 60, capacity: 3 }],
    knowledge: [],
  },
  real_estate: {
    label: "Real estate",
    rules: ["Ask budget, location and number of rooms.", "Offer an inspection visit."],
    bookingTypes: [{ key: "inspection", name: "Property inspection", durationMin: 60, capacity: 3 }],
    knowledge: [],
  },
  services: {
    label: "Professional services and software",
    rules: ["Offer a short call to understand the need.", "Never quote custom work; a person prepares a proposal."],
    bookingTypes: [{ key: "consultation", name: "Consultation call", durationMin: 30, capacity: 1 }],
    knowledge: [],
  },
};
