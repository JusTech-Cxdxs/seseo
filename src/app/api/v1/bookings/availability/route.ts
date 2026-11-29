import { api, apiAuth, ApiError } from "@/lib/api-auth";
import { availability } from "@/lib/bookings";

export const dynamic = "force-dynamic";

export const GET = api(async (req: Request) => {
  const { businessId } = await apiAuth(req, "bookings:write");
  const q = new URL(req.url).searchParams;
  const type = q.get("type");
  if (!type) throw new ApiError(422, "Pass ?type=test_drive (or another booking type key)");
  const r = await availability(businessId, type, q.get("from") ?? undefined, Math.min(14, Number(q.get("days") ?? 7))).catch((e) => {
    throw new ApiError(404, e.message);
  });
  return Response.json({ type: r.type.key, name: r.type.name, timezone: r.timezone, days: r.days });
});
