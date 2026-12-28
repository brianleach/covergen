/** The gaps demo under Vitest: the real runner on a temp copy of fixtures/audit-gaps. */

import { describe, expect, it } from "vitest";
import { ADDED, MISSED, missingOutcomes, runDemo, SOURCES, SPEC } from "../scripts/gaps-demo.js";

describe("the gaps demo", () => {
  it("finds the one planted bug a suite with every line covered misses, and adds the test that catches it", async () => {
    const run = await runDemo();
    expect(missingOutcomes(run)).toEqual([]);

    const broken = {
      report: { ...run.report, coverage: { ...run.report.coverage, covered: 0 }, caught: 0, gaps: [] },
      fix: { ...run.fix, outcomes: [] },
      after: { ...run.after, gaps: run.report.gaps },
      calls: 0,
      sources: {},
      spec: "",
    };
    expect(missingOutcomes(broken)).toEqual([
      "every source line covered",
      `one bug missed: ${MISSED}`,
      "every other bug caught",
      `one test added: ${ADDED}`,
      "one replayed reply, and no other generator call",
      `${SPEC} kept as it was, with the new case after it`,
      "no bug missed with the added test",
      "coverage unchanged",
      ...SOURCES.map((path) => `${path} put back`),
    ]);
  }, 600_000);
});
