/**
 * The explore demo under Vitest: the sample app, a real Chromium, the replayed
 * generator and the fixture's own Playwright, end to end. Skips when no browser
 * can be launched; CI installs one so this runs there for real.
 */

import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { EXPECTED, gateTrail, missingVerdicts, runDemo } from "../scripts/explore-demo.js";
import { browserAvailable } from "./explore-browser.js";
import { runCommand } from "./runners/exec.js";

const hasBrowser = await browserAvailable();
const SKIP = "no Chromium can be launched here (run `npx playwright install chromium`, or set COVERGEN_BROWSER_PATH)";
const CHECKOUT_SPECS = resolve(import.meta.dirname, "..", "fixtures", "explore-app", "e2e", "covergen");

describe.skipIf(!hasBrowser)(`the explore demo${hasBrowser ? "" : ` (skipped: ${SKIP})`}`, () => {
  it("accepts the good specs, repairs one, and refuses the rest by name", async () => {
    await runDemo(async (run) => {
      expect(missingVerdicts(run.summary.verdicts)).toEqual([]);
      expect(run.summary.verdicts.map((v) => v.route).sort()).toEqual(Object.keys(EXPECTED).sort());
      expect(run.summary.flows.find((f) => f.route === "/notes")?.covered).toBe(true);
      // The title-only spec failed no_assertion, then its repair was accepted.
      expect(gateTrail(run.logs, "/settings")).toEqual(["no_assertion", "accepted"]);
      expect(gateTrail(run.logs, "/").slice(0, 1)).toEqual(["action_removable"]);

      // The copy holds the accepted specs, the checkout does not.
      expect(run.summary.written.sort()).toEqual(["e2e/covergen/notes-new.spec.ts", "e2e/covergen/settings.spec.ts"]);
      for (const spec of run.summary.written) expect(existsSync(join(run.copy, spec))).toBe(true);
      expect(existsSync(CHECKOUT_SPECS)).toBe(false);

      // Each accepted spec passes again when run alone.
      for (const spec of run.summary.written) {
        const res = await runCommand(["npx", "playwright", "test", spec], { cwd: run.copy, timeoutMs: 120_000, env: run.env });
        expect(res.exitCode, res.stdout + res.stderr).toBe(0);
      }

      // Neither value leaks into a spec, the journal, the body or a log line.
      const specs = await Promise.all(run.summary.written.map((s) => readFile(join(run.copy, s), "utf8")));
      for (const text of [...specs, run.journalText, run.body, ...run.logs]) {
        for (const value of [run.baseUrl, run.baseUrl.replace(/\/$/, ""), run.storageStatePath]) expect(text).not.toContain(value);
      }
    });
  }, 300_000);
});
