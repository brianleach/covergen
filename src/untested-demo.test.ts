/**
 * The untested file demo under Vitest: a baseline at 0%, the target order, the real
 * gate on two replayed specs, and the baseline after, on a temp copy per runner. The
 * bun part is skipped, with the reason in its title, where bun is not on PATH.
 */

import { describe, expect, it } from "vitest";
import { missingOutcomes, runDemo, skipReason, SUITES, TESTED, UNTESTED, type DemoRun } from "../scripts/untested-demo.js";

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
});
