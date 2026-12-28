/**
 * The untested file demo under Vitest: a baseline at 0%, the target order, the real
 * gate on two replayed specs, and the baseline after, on a temp copy per runner. The
 * bun part is skipped, with the reason in its title, where bun is not on PATH.
 */

import { describe, expect, it } from "vitest";
import {
  HAS_TESTS,
  missingOutcomes,
  NO_TESTS,
  runDemo,
  runWorkspaceDemo,
  skipReason,
  SUITES,
  TESTED,
  UNTESTED,
  WORKSPACE_UNTESTED,
  workspaceMissingOutcomes,
  workspaceOutput,
  type DemoRun,
  type WorkspaceRun,
} from "../scripts/untested-demo.js";

describe("the untested file demo", () => {
  for (const suite of SUITES) {
    const skipped = skipReason(suite);
    it.skipIf(skipped !== undefined)(`takes both files of ${suite} with no test from 0% to an accepted spec${skipped ? ` (skipped: ${skipped})` : ""}`, async () => {
      const run = await runDemo(suite);
      expect(run.summary.candidates.map((c) => [c.segment.path, c.status, c.lastError])).toEqual([
        ["src/ledger.ts", "accepted", undefined],
        ["src/shipping.ts", "accepted", undefined],
      ]);
      expect(missingOutcomes(run)).toEqual([]);
    }, 300_000);
  }

  it.each(SUITES)("names every outcome a run of %s did not produce", (suite) => {
    const paths = Object.keys(UNTESTED[suite]);
    const nothing = { files: {}, table: "" };
    const run = { suite, before: nothing, order: [TESTED, ...paths], summary: { accepted: [] }, after: nothing } as unknown as DemoRun;
    expect(missingOutcomes(run)).toEqual(paths.flatMap((path) => [
      expect.stringMatching(`^${path}: 0 of `),
      `${path}: ranked above ${TESTED}`,
      `${path}: a spec accepted`,
      expect.stringMatching(`^${path}: \\d+ of \\d+ lines at the end`),
    ]));
  });

  const noBun = skipReason("untested-bun");
  it.skipIf(noBun !== undefined)(`gives the workspace package with no test file its first tests and still runs the other package${noBun ? ` (skipped: ${noBun})` : ""}`, async () => {
    const run = await runWorkspaceDemo();
    expect(workspaceMissingOutcomes(run)).toEqual([]);
    expect(run.report.repos.map((r) => [r.repo, r.status, r.accepted, r.reason])).toEqual([
      [NO_TESTS, "ran", 2, undefined],
      [HAS_TESTS, "ran", 0, undefined],
    ]);
    // Said once, about the one folder, with the temp path kept out of what is printed.
    expect(run.said).toEqual([expect.stringContaining(`no test file in ${run.folder},`)]);
    expect(workspaceOutput(run)).toContain("WARN bun found no test file in <copy>/packages/pricing,");
  }, 300_000);

  it("names every outcome a run of the workspace did not produce", () => {
    const nothing = { files: {}, table: "" };
    const run = { folder: "/copy/packages/pricing", before: nothing, said: [], report: { repos: [] }, after: { ...nothing, notice: "still no test file" } } as unknown as WorkspaceRun;
    expect(workspaceMissingOutcomes(run)).toEqual([
      `${NO_TESTS}: the baseline says the folder has no test file`,
      ...Object.entries(WORKSPACE_UNTESTED).flatMap(([path, total]) => [`${path}: 0 of ${total} lines at first`, `${path}: ${total} of ${total} lines at the end`]),
      `${NO_TESTS}: the sweep says once that the folder has no test file`,
      `${NO_TESTS}: 2 first tests accepted`,
      `${HAS_TESTS}: the package after it still ran`,
      `${NO_TESTS}: no word about a missing test file at the end`,
    ]);
  });
});
