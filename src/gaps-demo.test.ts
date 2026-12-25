/** The gaps demo under Vitest: the real runner on a temp copy of fixtures/audit-gaps. */

import { describe, expect, it } from "vitest";
import { MISSED, missingOutcomes, runDemo, SOURCES } from "../scripts/gaps-demo.js";

describe("the gaps demo", () => {
  it("finds the one planted bug a suite with every line covered misses", async () => {
    const run = await runDemo();
    expect(missingOutcomes(run)).toEqual([]);

    const broken = { report: { ...run.report, coverage: { ...run.report.coverage, covered: 0 }, caught: 0, gaps: [] }, sources: {} };
    expect(missingOutcomes(broken)).toEqual([
      "every source line covered",
      `one bug missed: ${MISSED}`,
      "every other bug caught",
      ...SOURCES.map((path) => `${path} put back`),
    ]);
  }, 300_000);
});
