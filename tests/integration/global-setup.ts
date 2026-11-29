import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

/** Fresh schema in the test database before the run. */
export default async function setup() {
  const url = process.env.TEST_DATABASE_URL ?? "postgresql://seseo:seseo@localhost:5432/seseo_test";
  const pool = new pg.Pool({ connectionString: url });
  await pool.query("drop schema if exists public cascade; drop schema if exists drizzle cascade; create schema public;");
  await migrate(drizzle(pool), { migrationsFolder: "./drizzle" });
  await pool.end();
}
