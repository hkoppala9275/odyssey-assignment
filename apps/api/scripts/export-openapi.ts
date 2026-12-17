/** pnpm contract — writes the OpenAPI contract that the web client is generated from. */
import { mkdirSync, writeFileSync } from "node:fs";
import { createApp } from "../src/http/app";
import { systemClock } from "../src/services/context";

const app = createApp({ clock: systemClock, getDb: () => { throw new Error("no db needed to export the contract"); }, getModel: () => null });
const doc = app.getOpenAPI31Document({
  openapi: "3.1.0",
  info: { title: "Odyssey ordering API", version: "1.0.0" },
  servers: [{ url: "http://localhost:8787" }],
});
const out = new URL("../../../contracts/openapi.json", import.meta.url);
mkdirSync(new URL(".", out), { recursive: true });
writeFileSync(out, JSON.stringify(doc, null, 2) + "\n");
console.log(`Wrote ${out.pathname} (${Object.keys(doc.paths ?? {}).length} paths)`);
