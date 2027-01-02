/** The changed lines demo under Vitest: the real command and runner on a temp copy of fixtures/changed-lines. */

import { describe, expect, it } from "vitest";
import { MISSED, NEW_SPEC, OLD_MISSED, SPEC, missingOutcomes, runDemo, type DemoRun } from "../scripts/changes-demo.js";

describe("the changed lines demo", () => {
  it("adds a test for every changed line no test ran and for the missed bug, and leaves main's own holes alone", async () => {
    const run = await runDemo();
    expect(missingOutcomes(run)).toEqual([]);
    expect(run.out).not.toContain("covergen-changes-demo-");
    expect(run.out).toContain(`added ${MISSED}:`);
    expect(run.out).toContain(`Changed in the checkout, nothing committed: ${SPEC}, ${NEW_SPEC}`);

    const broken: DemoRun = {
      ...run,
      code: 2,
      report: { ...run.report, uncovered: [{ path: "src/rental.ts", line: 20, text: 'return "1 hour";' }], gaps: [] },
      lines: { ...run.lines, outcomes: [] },
      calls: [],
      specs: {},
      status: "",
      after: run.report,
      whole: run.after,
      pr: { refused: "", remoteThen: "", base: "main", title: "", body: "", files: [], commits: 2, on: "main", status: " M a" },
    };
    expect(missingOutcomes(broken)).toEqual([
      "lines no test runs listed in both changed files",
      "main's old hole left out of the list",
      `one missed bug listed on a changed line: ${MISSED}`,
      "four replayed replies, one of them a repair, and no other generator call",
      "every listed line run by a new test",
      `${SPEC} kept as the branch had it, with the new cases after it`,
      "the reply that ran only the old hole not kept",
      "a test added for the missed bug",
      `${NEW_SPEC} written for the new file`,
      "only the two specs changed, and nothing committed",
      "exit code 0",
      "both lists empty when the audit runs again",
      `main's own missed bug still there and never asked about: ${OLD_MISSED}`,
      "the PR refused, and nothing pushed, while the branch is not on the remote",
      "the PR opened into weekend-fee",
      "one commit past the branch, holding the two specs and no other file",
      "the title counting the tests of both halves",
      "the body counting every line, in both changed files",
      "the body naming the bug",
      "main's own hole and bug left out of the body",
      "the checkout back on the branch and clean",
    ]);
  }, 1_800_000);
});
