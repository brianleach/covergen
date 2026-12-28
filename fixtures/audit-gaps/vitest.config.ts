import { defineConfig } from "vitest/config";

export default defineConfig({
  // allowOnly: vitest fails a focused test outright where it detects CI. The
  // demo's refusal of a focused reply has to come from covergen's own check
  // everywhere, so a focused test runs here as it does on a laptop.
  test: { include: ["src/**/*.test.ts"], environment: "node", allowOnly: true },
});
