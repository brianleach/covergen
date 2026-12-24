/**
 * The untested file demo under Vitest: a baseline at 0%, the target order, the real
 * gate on two replayed specs, and the baseline after, on a temp copy.
 */

import { describe, expect, it } from "vitest";
import { missingOutcomes, runDemo, TESTED, UNTESTED, type DemoRun } from "../scripts/untested-demo.js";

describe("the untested file demo", () => {
  it("takes both files with no test from 0% to an accepted spec", async () => {
    const run = await runDemo();
    expect(run.summary.candidates.map((c) => [c.segment.path, c.status, c.lastError])).toEqual([
      ["src/ledger.ts", "accepted", undefined],
      ["src/shipping.ts", "accepted", undefined],
    ]);
    expect(missingOutcomes(run)).toEqual([]);
  }, 300_000);

  it("names every outcome a run did not produce", () => {
    const paths = Object.keys(UNTESTED);
    const nothing = { files: {}, table: "" };
    const run = { before: nothing, order: [TESTED, ...paths], summary: { accepted: [] }, after: nothing } as unknown as DemoRun;
    expect(missingOutcomes(run)).toEqual(paths.flatMap((path) => [
      expect.stringMatching(`^${path}: 0 of `),
      `${path}: ranked above ${TESTED}`,
      `${path}: a spec accepted`,
      expect.stringMatching(`^${path}: \\d+ of \\d+ lines at the end`),
    ]));
  });
});
