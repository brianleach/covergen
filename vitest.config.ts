import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "scripts/**/*.test.ts"],
    environment: "node",
    globals: false,
    // Many tests run real git or a real test runner: the default five seconds is short on a busy machine.
    testTimeout: 60_000,
    // Vitest's default pool is one fork per core, which peaked at 106 processes
    // and 6.8GiB summed RSS here. The wall is set by a few long files (one 180s
    // critical path), so four workers cut the pool and the wall.
    minWorkers: 1,
    maxWorkers: 4,
    globalSetup: [fileURLToPath(new URL("./scripts/test-temp.ts", import.meta.url))],
  },
});
