import { createHash, randomBytes } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { db, schema } from "@/db";
import { rateLimit } from "@/lib/guard";

/**
 * API keys for other software (EJO, a dealership website, a shop). The key is shown once; only its
 * SHA-256 is stored. Format: ssk_live_<32 random chars>.
 */
export const API_SCOPES = ["contacts:read", "contacts:write", "messages:send", "events:write", "orders:read", "catalogue:write", "bookings:write", "followups:write"] as const;

export const hashKey = (k: string) => createHash("sha256").update(k).digest("hex");

export async function issueKey(businessId: string, name: string, scopes: string[]) {
  const key = `ssk_live_${randomBytes(24).toString("base64url")}`;
  const [row] = await db.insert(schema.apiKeys).values({ businessId, name, prefix: key.slice(0, 14), hash: hashKey(key), scopes: scopes.filter((s) => (API_SCOPES as readonly string[]).includes(s)) }).returning();
  return { key, row };
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function apiAuth(req: Request, scope: (typeof API_SCOPES)[number]) {
  const h = req.headers.get("authorization") ?? "";
  const key = h.startsWith("Bearer ") ? h.slice(7).trim() : "";
  if (!key.startsWith("ssk_")) throw new ApiError(401, "Send your API key as: Authorization: Bearer ssk_live_…");
  const [row] = await db.select().from(schema.apiKeys).where(and(eq(schema.apiKeys.hash, hashKey(key)), isNull(schema.apiKeys.revokedAt)));
  if (!row) throw new ApiError(401, "Unknown or revoked API key.");
  if (!row.scopes.includes(scope)) throw new ApiError(403, `This key does not have the ${scope} permission.`);
  if (!(await rateLimit(`api:${row.id}`, Number(process.env.API_RATE_PER_MIN ?? 600), 60_000))) throw new ApiError(429, "Too many requests; slow down.");
  if (!row.lastUsedAt || Date.now() - row.lastUsedAt.getTime() > 60_000) await db.update(schema.apiKeys).set({ lastUsedAt: new Date() }).where(eq(schema.apiKeys.id, row.id));
  return { businessId: row.businessId, keyId: row.id, actor: `api:${row.prefix}` };
}

/** Wraps a route handler: JSON errors with the right status, never a stack trace. */
export function api<T extends unknown[]>(fn: (req: Request, ...rest: T) => Promise<Response>) {
  return async (req: Request, ...rest: T) => {
    try {
      return await fn(req, ...rest);
    } catch (e) {
      if (e instanceof ApiError) return Response.json({ error: e.message }, { status: e.status });
      if (e && typeof e === "object" && "issues" in e) return Response.json({ error: "Invalid request", issues: (e as { issues: unknown }).issues }, { status: 422 });
      console.error("[api]", e);
      return Response.json({ error: "Something went wrong on our side." }, { status: 500 });
    }
  };
}
