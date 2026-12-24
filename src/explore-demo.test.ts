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
import type { Writer } from "../fixtures/explore-app/app.js";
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

      // Only a click reaches /activity: a spec that opens its address fails, and the repair is told the way in.
      expect(run.summary.report).toContain('/activity: button "Account", then menuitem "Activity" on /, cannot be opened directly\n');
      expect(gateTrail(run.logs, "/activity")).toEqual(["test_failed", "accepted"]);
      expect(run.calls.filter((c) => c.route === "/activity").map((c) => c.round)).toEqual([1, 2]);
      const repair = run.calls.find((c) => c.route === "/activity" && c.round === 2)?.message;
      expect(repair).toContain('The cause is page.goto("/activity")');
      expect(repair).toContain('page.goto("/"), click button "Account", then click menuitem "Activity", then expect the page to have a URL matching /^https?:\\/\\/[^/?#]+\\/activity\\/?(?:[?#]|$)/i');
      expect(run.body).toContain('click-only, via `button "Account", then menuitem "Activity" on /`');
      expect(run.body).toContain("| `e2e/covergen/activity.spec.ts` | `/activity` | 3 of 3 | `click` on line 9 |");
      expect(run.crawlWrites).toEqual([]);

      // A tab that leaves the address alone hides the button: the first spec skips the tab, and the repair names it.
      expect(run.summary.report).toMatch(/\n {2}\/reminders: .*, tab "History", button "Show dates" behind tab "History"\n/);
      expect(gateTrail(run.logs, "/reminders")).toEqual(["test_failed", "accepted"]);
      const [asked, told] = run.calls.filter((c) => c.route === "/reminders").map((c) => c.message);
      expect(asked).toContain('\nAfter clicking tab "History":\n- button "Show dates"\n');
      expect(told).toContain('the spec never clicks tab "History" by role and name');
      expect(run.body).toContain("| `e2e/covergen/reminders.spec.ts` | `/reminders` | 3 of 3 | `click` on line 7 |");

      // The copy holds the accepted specs, the checkout does not.
      expect(run.summary.written.sort()).toEqual(["e2e/covergen/activity.spec.ts", "e2e/covergen/notes-new.spec.ts", "e2e/covergen/reminders.spec.ts", "e2e/covergen/settings.spec.ts"]);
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

  it("finds the page only a click reaches only when it may click", async () => {
    const routes = (maxClicks?: number) => runDemo(async (run) => run.summary.flows.map((f) => f.route), { maxClicks, maxSpecs: 0 });
    const off = await routes(0);
    expect(off).not.toContain("/activity");
    expect((await routes()).filter((r) => !off.includes(r))).toEqual(["/activity"]);
  }, 120_000);

  // Only / and /activity are left to target, so the gate runs few specs.
  const ignorePatterns = ["/logout", "/notes", "/notes/**", "/settings", "/settings/**", "/archive", "/reminders"];
  const writing = (writer: Writer, allowMutations: string[]) =>
    runDemo(
      async ({ summary, crawlWrites, writes }) => ({
        report: summary.report,
        verdicts: Object.fromEntries(summary.verdicts.map((v) => [v.route, v.status])),
        crawlWrites,
        writes,
      }),
      { writer, explore: { ignorePatterns, allowMutations } },
    );

  it("does not follow clicks the crawl saw write, unless the page is in allow_mutations", async () => {
    const readOnly = await writing("Activity", []);
    expect(readOnly.verdicts).toEqual({ "/": "action_removable" });
    expect(readOnly.report).toMatch(/\/activity .*click-only, the clicks that reach it sent requests the crawl blocked, not in explore\.allow_mutations\n/);
    expect(readOnly.writes).toEqual([]);

    // The same click, allowed: nothing leaves during the crawl, and the gate's runs then send it.
    const allowed = await writing("Activity", ["/activity"]);
    expect(allowed.verdicts["/activity"]).toBe("accepted");
    expect(allowed.crawlWrites).toEqual([]);
    expect(allowed.writes).toContain("POST /seen");
  }, 300_000);

  it("does not press a control the crawl saw write on a page any link reaches, unless that page is writable", async () => {
    const readOnly = await writing("Account", []);
    expect(readOnly.report).toContain('button "Account": a click sent 2 requests the crawl blocked, so it counts as a write on /, /activity\n');
    expect(readOnly.report).not.toContain('menuitem "Activity": a click sent');
    // The canned spec for / presses Account, so it is refused before it runs.
    expect(readOnly.verdicts).toEqual({ "/": "mutation_not_allowed" });
    expect(readOnly.writes).toEqual([]);

    const home = await writing("Account", ["/"]);
    expect(home.verdicts).toEqual({ "/": "action_removable" });
    expect(home.crawlWrites).toEqual([]);
    expect(home.writes).toContain("POST /seen");
  }, 300_000);
});
