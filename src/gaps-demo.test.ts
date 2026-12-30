/** The gaps demo under Vitest: the real runner on temp copies of fixtures/audit-gaps. */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ADDED,
  ADDED_PERMIT,
  FIXTURE,
  FOCUSED_REPLIES,
  MISSED,
  MISSED_PERMIT,
  OUTSIDE_REPLY,
  OVERLAP_REPLY,
  PERMIT_SPEC,
  SOURCES,
  SPEC,
  missingOutcomes,
  runDemo,
  tryReply,
  type DemoRun,
  type FixRun,
} from "../scripts/gaps-demo.js";

describe("the gaps demo", () => {
  it("adds a test for each missed bug, the second on its second reply, and a killed run finished from its journal ends the same", async () => {
    const run = await runDemo();
    expect(missingOutcomes(run)).toEqual([]);

    // The second bug's first reply passed with the bug planted, and the message that sent it back says so.
    expect(run.whole.added[1]).toMatchObject({ bug: MISSED_PERMIT, spec: PERMIT_SPEC, case: ADDED_PERMIT, status: "added", attempts: 2 });
    expect(run.killed.calls).toHaveLength(1);
    // The body is the journal's and nothing else's, and it names no path outside the copy.
    expect(run.pr.body).not.toContain("covergen-gaps-demo-");
    expect(run.pr.body).not.toContain("\u2014");
    expect(run.resumed.calls).toHaveLength(2);

    const emptyRun: FixRun = { fix: { ...run.whole.fix, outcomes: [], calls: 0, undecided: 0, aborted: undefined }, added: [], status: "running", calls: [], specs: {}, sources: {} };
    const broken: DemoRun = {
      report: { ...run.report, coverage: { ...run.report.coverage, covered: 0 }, caught: 0, gaps: [] },
      whole: emptyRun,
      killed: emptyRun,
      resumed: { ...emptyRun, calls: ["x"], added: [run.whole.added[0] as never], specs: { [SPEC]: "" }, fix: { ...emptyRun.fix, outcomes: [run.whole.fix.outcomes[0] as never], calls: 1, undecided: 1 } },
      pr: { files: [], title: "", body: "", opened: 0 },
      after: { ...run.after, gaps: run.report.gaps },
    };
    expect(missingOutcomes(broken)).toEqual([
      "every source line covered",
      `two bugs missed: ${MISSED}, ${MISSED_PERMIT}`,
      "every other bug caught",
      `the first bug caught on the first reply: ${ADDED}`,
      `the second bug caught on the second reply: ${ADDED_PERMIT}`,
      "three replayed replies, and no other generator call",
      `${SPEC} kept as it was, with the new case after it`,
      `${PERMIT_SPEC} kept as it was, with the second reply's case after it and not the first's`,
      "the journal holds both decisions and how many replies each took",
      "the killed run ends aborted",
      "the killed run made one decision and left one bug",
      "the killed run left its one added test on disk and the other spec alone",
      "the resume asked only about the bug that had no decision",
      "the resumed run finished",
      "the resumed run ends with the same spec files as the whole one",
      "the resumed run ends with the same journal entries as the whole one",
      "the resumed run reports what the whole one reports",
      "one pull request built, holding the two changed specs and nothing else",
      "the pull request titled by the tests it adds",
      "the body says how many bugs were missed and how many are caught now",
      "the body has one line per added test: spec, name, source line, edit and passes",
      "the body says line coverage is unchanged",
      "the body says no bug is still missed, and that some planted bugs cannot be seen",
      "no bug missed with the added tests",
      "coverage unchanged",
      ...SOURCES.map((path) => `${path} put back`),
    ]);

    // One canned reply at a time, with no repair round, through the same
    // replayed path and the real runner. Each is refused and the spec stays as
    // it was.
    const refused = async (replies: string): Promise<{ verdict: string | undefined; reason: string }> => {
      const tried = await tryReply(replies, run.report);
      expect(tried.calls, replies).toHaveLength(1);
      expect(tried.fix.outcomes.map((o) => o.status), replies).toEqual(["refused"]);
      expect(tried.fix.written, replies).toEqual([]);
      expect(tried.specs[SPEC], replies).toBe(readFileSync(join(FIXTURE, SPEC), "utf8"));
      return { verdict: tried.fix.outcomes[0]?.verdict, reason: tried.fix.outcomes[0]?.reason ?? "" };
    };

    // A reply that focuses the file on its own case would stop every other
    // case there running. It is refused on its spelling, before any run.
    for (const [what, replies] of Object.entries(FOCUSED_REPLIES)) {
      const { verdict, reason } = await refused(replies);
      expect(verdict, what).toBe("focused_or_skipped");
      expect(reason, what).toContain("a reply must not focus or skip any test");
    }

    // A focused case named so that an existing name's filter runs it too is
    // refused on the names, which are read first.
    const overlap = await refused(OVERLAP_REPLY);
    expect(overlap.verdict).toBe("not_one_case");
    expect(overlap.reason).toContain('which a name filter cannot tell apart from the existing case "charges by the hour"');

    // Calls at the top of the file run under every name filter, so every
    // existing case would read as still covering its lines whatever the reply
    // did to it. Refused for the lines outside the case.
    const outside = await refused(OUTSIDE_REPLY);
    expect(outside.verdict).toBe("outside_case");
    expect(outside.reason).toContain("2 lines of the reply are not part of the case, the first being `parkingFee(2);`");
  }, 1_800_000);
});
