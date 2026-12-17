import { defineConfig } from "orval";

/** Frontend API types and client are generated from the contract, never hand-written. */
export default defineConfig({
  odyssey: {
    input: "../../contracts/openapi.json",
    output: {
      target: "src/api/generated.ts",
      client: "fetch",
      override: { mutator: { path: "src/api/http.ts", name: "apiFetch" } },
    },
  },
});
