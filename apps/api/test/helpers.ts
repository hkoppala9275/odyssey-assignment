import { afterAll, beforeEach } from "vitest";
import type { LanguageModel } from "ai";
import { createDb } from "../src/db/client";
import { resetData, seed, SEED } from "../src/db/seed";
import { createApp } from "../src/http/app";
import { fixedClock } from "../src/services/context";

export { SEED };
export const BISTRO = SEED.bistro.token;
export const RAMEN = SEED.ramen.token;

/** Wed 16 Dec 2026, 12:00 in Paris (open), 06:00 in New York (ramen closed). */
export const BISTRO_OPEN = "2026-12-16T11:00:00Z";
/** Wed 16 Dec 2026, 00:30 in New York: inside Tuesday's 17:00–02:00 window. */
export const RAMEN_AFTER_MIDNIGHT = "2026-12-16T05:30:00Z";
/** Mon 14 Dec 2026, 12:00 in Paris: the bistro is closed on Mondays. */
export const BISTRO_MONDAY = "2026-12-14T11:00:00Z";

/**
 * Real PostgreSQL, real Hono app, controllable clock. Data is wiped and
 * re-seeded before every test so tests are independent and deterministic.
 */
export function setupTestApp() {
  const { db, close } = createDb(process.env.TEST_DATABASE_URL!, { max: 10 });
  const clock = fixedClock(BISTRO_OPEN);
  let model: LanguageModel | null = null;
  const app = createApp({ clock, getDb: () => ({ db }), getModel: () => model });

  beforeEach(async () => {
    clock.set(BISTRO_OPEN);
    model = null;
    await resetData(db);
    await seed(db);
  });
  afterAll(close);

  async function call(token: string | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await app.request(path, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }

  return { app, db, clock, call, setModel: (m: LanguageModel | null) => (model = m) };
}
