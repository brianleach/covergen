import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts"],
    environment: "node",
    globals: false,
    // Many tests run real git or a real test runner: the default five seconds is short on a busy machine.
    testTimeout: 60_000,
    globalSetup: [fileURLToPath(new URL("./scripts/test-temp.ts", import.meta.url))],
  },
});
