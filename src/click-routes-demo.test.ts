/**
 * The click demo under Vitest: the real CLI and a real Chromium over a loopback
 * app. Skips when no browser can be launched; CI installs one.
 */

import { describe, expect, it } from "vitest";
import { missing, runDemo } from "../scripts/click-routes-demo.js";
import { browserAvailable } from "./explore-browser.js";

const hasBrowser = await browserAvailable();
const SKIP = "no Chromium can be launched here (run `npx playwright install chromium`, or set COVERGEN_BROWSER_PATH)";

describe("the click demo's own check", () => {
  it("names a page not found, clicks in the report with clicks off, and a write that got through", () => {
    expect(missing({ off: "2 routes crawled\nclicks: 1 tried", on: "", writes: ["POST /api/share"] })).toEqual([
      "clicks off: expected 1 page",
      "clicks off: the report mentions clicks",
      'clicks on: no "3 routes crawled"',
      'clicks on: no "/reports: tab \\"Reports\\" on /\\n"',
      'clicks on: no "/exports: button \\"Menu\\", then menuitem \\"Exports\\" on /, cannot be opened directly\\n"',
      'clicks on: no "2 pages found, 2 requests blocked"',
      "the server got POST /api/share",
    ]);
  });
});

describe.skipIf(!hasBrowser)(`the click demo${hasBrowser ? "" : ` (skipped: ${SKIP})`}`, () => {
  it("finds the tab's and the menu item's pages, and the server sees no write", async () => {
    const run = await runDemo();
    expect(missing(run)).toEqual([]);
    expect(run.writes).toEqual([]);
  }, 180_000);
});
