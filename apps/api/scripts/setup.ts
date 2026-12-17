/**
 * pnpm db:setup — apply migrations, wipe, and load deterministic seed data.
 * Refuses to run against anything that does not look like a local database.
 */
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { createDb } from "../src/db/client";
import { resetData, seed } from "../src/db/seed";

const url = process.env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5433/odyssey";
if (!/@(localhost|127\.0\.0\.1|postgres)(:\d+)?\//.test(url)) {
  console.error(`Refusing to reset non-local database: ${url.replace(/:[^:@/]+@/, ":***@")}`);
  process.exit(1);
}
const { db, close } = createDb(url, { max: 1 });
await migrate(db, { migrationsFolder: new URL("../drizzle", import.meta.url).pathname });
await resetData(db);
await seed(db);
await close();
console.log("Database migrated and seeded. Demo tokens: demo-bistro-token, demo-ramen-token");
