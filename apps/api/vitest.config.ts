import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: ["./test/global-setup.ts"],
    // All files share one isolated test database, so run them one at a time.
    fileParallelism: false,
    testTimeout: 20_000,
    env: {
      TEST_DATABASE_URL: process.env.TEST_DATABASE_URL ?? "postgres://postgres:postgres@localhost:5433/odyssey_test",
    },
  },
});
