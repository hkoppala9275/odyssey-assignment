import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { createDb } from "../src/db/client";

/** Rebuild the isolated test database from migrations once per run. */
export default async function setup() {
  const url = process.env.TEST_DATABASE_URL ?? "postgres://postgres:postgres@localhost:5433/odyssey_test";
  if (!url.includes("test")) throw new Error(`TEST_DATABASE_URL must point at a test database, got ${url}`);
  const { db, close } = createDb(url, { max: 1 });
  await db.execute(sql`drop schema if exists public cascade`);
  await db.execute(sql`drop schema if exists drizzle cascade`);
  await db.execute(sql`create schema public`);
  await migrate(db, { migrationsFolder: new URL("../drizzle", import.meta.url).pathname });
  await close();
}
