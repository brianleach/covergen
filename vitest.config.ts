import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts"],
    environment: "node",
    globals: false,
    // Many tests run real git or a real test runner: the default five seconds is short on a busy machine.
    testTimeout: 60_000,
    // Vitest's default pool is one fork per core, which is far more workers
    // than the few long test files need. Four workers cut the pool and the wall.
    minWorkers: 1,
    maxWorkers: 4,
    globalSetup: [fileURLToPath(new URL("./scripts/test-temp.ts", import.meta.url))],
  },
});
