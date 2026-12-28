/** The gaps demo under Vitest: the real runner on a temp copy of fixtures/audit-gaps. */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ADDED, FIXTURE, FOCUSED_REPLIES, MISSED, missingOutcomes, runDemo, SOURCES, SPEC } from "../scripts/gaps-demo.js";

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

    // A reply that focuses the file on its own case would stop every other case
    // there running. Each is refused through the same replayed path, with the
    // real runner, and the spec stays as it was.
    for (const [what, replies] of Object.entries(FOCUSED_REPLIES)) {
      const focused = await runDemo({ replies, report: run.report });
      expect(focused.calls, what).toBe(1);
      expect(focused.fix.outcomes.map((o) => [o.status, o.verdict]), what).toEqual([["refused", "cases_silenced"]]);
      expect(focused.fix.written, what).toEqual([]);
      expect(focused.spec, what).toBe(readFileSync(join(FIXTURE, SPEC), "utf8"));
    }
  }, 900_000);
});
