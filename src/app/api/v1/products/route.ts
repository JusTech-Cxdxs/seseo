import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "@/db";
import { api, apiAuth } from "@/lib/api-auth";

export const dynamic = "force-dynamic";

const item = z.object({
  sku: z.string().min(1).max(80),
  name: z.string().min(1).max(200),
  category: z.string().max(80).optional(),
  description: z.string().max(4000).default(""),
  price: z.number().int().nonnegative().describe("minor units (kobo)"),
  floor_price: z.number().int().nonnegative().optional(),
  stock: z.number().int().nullable().optional(),
  images: z.array(z.string().url()).max(10).default([]),
  attributes: z.record(z.string(), z.string()).default({}),
  booking_kind: z.string().max(40).optional(),
  instalment_months: z.number().int().min(0).max(60).optional(),
  active: z.boolean().default(true),
});

/** Keep the agent's catalogue in step with the business's own system: upsert by SKU, up to 500 at a time. */
export const POST = api(async (req: Request) => {
  const { businessId } = await apiAuth(req, "catalogue:write");
  const items = z.array(item).max(500).parse((await req.json()).items);
  let created = 0;
  let updated = 0;
  for (const i of items) {
    const values = {
      businessId,
      sku: i.sku,
      name: i.name,
      category: i.category ?? null,
      description: i.description,
      price: i.price,
      floorPrice: i.floor_price ?? null,
      stock: i.stock ?? null,
      images: i.images,
      attributes: i.attributes,
      bookingKind: i.booking_kind ?? null,
      instalmentMonths: i.instalment_months ?? null,
      active: i.active,
      updatedAt: new Date(),
    };
    const [existing] = await db.select({ id: schema.products.id }).from(schema.products).where(and(eq(schema.products.businessId, businessId), eq(schema.products.sku, i.sku)));
    if (existing) {
      await db.update(schema.products).set(values).where(eq(schema.products.id, existing.id));
      updated++;
    } else {
      await db.insert(schema.products).values(values);
      created++;
    }
  }
  return Response.json({ created, updated });
});
