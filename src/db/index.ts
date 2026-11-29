import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "./schema";

declare global {
  var __seseoPool: Pool | undefined;
}

/**
 * One connection pool per process. Web replicas and workers each hold their own small pool; put
 * PgBouncer (or the host's pooler) in front when running many replicas. See docs/SCALING.md.
 */
function makePool() {
  const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (!url) {
    console.warn("DATABASE_URL is not set. Copy .env.example to .env and fill it in.");
    return new Pool({ max: 1 });
  }
  return new Pool({
    connectionString: url,
    max: Number(process.env.DATABASE_POOL_MAX ?? 10),
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000,
    ssl: /neon\.tech/.test(url) ? { rejectUnauthorized: true } : /sslmode=require|supabase/.test(url) ? { rejectUnauthorized: false } : undefined,
  });
}

export const pool = globalThis.__seseoPool ?? makePool();
if (process.env.NODE_ENV !== "production") globalThis.__seseoPool = pool;

export const db = drizzle(pool, { schema });
export type Db = typeof db;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
export { schema };
