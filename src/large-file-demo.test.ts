/**
 * The large file demo under Vitest: an untested file longer than one segment,
 * through the pipeline with real vitest and canned replies. Skips only when git
 * is not on PATH, since the demo commits its temp package.
 */

import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { FUNCTIONS, missingOutcomes, runLargeFileDemo } from "../scripts/large-file-demo.js";

const hasGit = spawnSync("git", ["--version"]).status === 0;

describe.skipIf(!hasGit)(`the large file demo${hasGit ? "" : " (skipped: git is not on PATH, and the demo commits its temp package)"}`, () => {
  it("asks for each function on its own and accepts a test for every one", async () => {
    const run = await runLargeFileDemo();
    expect(missingOutcomes(run)).toEqual([]);

    const firstRound = run.requests.filter((r) => r.wholeFile).map((r) => r.segment.symbol);
    expect(firstRound.filter((name) => name !== undefined).sort()).toEqual([...FUNCTIONS].sort());
    expect(run.summary.accepted).toHaveLength(FUNCTIONS.length);
    expect(run.summary.coverage?.before.sources).toMatchObject({ covered: 4, total: 58 });
    expect(run.summary.coverage?.after.sources).toMatchObject({ covered: 50, total: 58 });

    // The check has to fail on what it is there to catch.
    const [first, ...others] = run.requests;
    const outside = { ...first!, segment: { ...first!.segment, endLine: first!.segment.startLine } };
    expect(missingOutcomes({ ...run, requests: [outside, ...others] })).toHaveLength(1);
    const accepted = run.summary.accepted.filter((c) => c.segment.symbol !== "total");
    expect(missingOutcomes({ ...run, summary: { ...run.summary, accepted } })).toEqual(["total: an accepted test"]);
  }, 600_000);
});
