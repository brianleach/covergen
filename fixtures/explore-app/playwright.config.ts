import { defineConfig } from "@playwright/test";

// The base URL and the session file arrive through the variables the explore
// block names, never as values in this file. COVERGEN_BROWSER_PATH, when set,
// points at a Chromium the installed Playwright did not download.
export default defineConfig({
  testDir: "e2e",
  workers: 1,
  retries: 0,
  reporter: "line",
  use: {
    baseURL: process.env.COVERGEN_EXPLORE_BASE_URL,
    storageState: process.env.COVERGEN_EXPLORE_STORAGE_STATE,
    launchOptions: { executablePath: process.env.COVERGEN_BROWSER_PATH || undefined },
  },
});
