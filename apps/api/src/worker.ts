import { resolveModel, type ModelEnv } from "./agent/model";
import { createDb } from "./db/client";
import { createApp } from "./http/app";
import { systemClock } from "./services/context";

/** Cloudflare Workers entry. Bindings come from wrangler.jsonc / .dev.vars. */
type Bindings = ModelEnv & { DATABASE_URL: string };

const app = createApp({
  clock: systemClock,
  getDb: (c) => {
    // Workers cannot share sockets across requests: one short-lived connection per request.
    const { db, close } = createDb((c.env as Bindings).DATABASE_URL, { max: 1 });
    return { db, release: close };
  },
  getModel: (c) => resolveModel(c.env as Bindings),
});

export default app;
