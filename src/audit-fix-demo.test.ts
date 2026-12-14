/**
 * The audit fix demo under Vitest: the fixture suite, real vitest, the replayed
 * generator, the journal, a kill and a resume, and the PR step against a fake
 * executor, end to end on temp copies. Skips only when git is not on PATH,
 * since the copies are committed so the dirty-file refusal and the base commit
 * work.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CASES, caseBlock, caseOf, committedFiles, entriesOf, FIXTURE, missingOutcomes, roundsAsked, roundTrail, runDemo, SPEC, suiteCovered } from "../scripts/audit-fix-demo.js";
import { acceptedRewrites } from "./journal.js";

const hasGit = spawnSync("git", ["--version"]).status === 0;
const SKIP = "git is not on PATH, and the demo commits its temp copies";

/** Every file under the fixture with a hash of its bytes, to prove the demo wrote none of them. */
function snapshot(dir: string, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir).sort()) {
    const abs = join(dir, name);
    if (statSync(abs).isDirectory()) Object.assign(out, snapshot(abs, `${prefix}${name}/`));
    else out[`${prefix}${name}`] = createHash("sha256").update(readFileSync(abs)).digest("hex");
  }
  return out;
}

describe.skipIf(!hasGit)(`the audit fix demo${hasGit ? "" : ` (skipped: ${SKIP})`}`, () => {
  it("rewrites two weak cases, removes the redundant one, freezes one, and survives a kill", async () => {
    const fixtureBefore = snapshot(FIXTURE);
    await runDemo(async (run) => {
      expect(missingOutcomes(run)).toEqual([]);

      // Each accepted rewrite is keeps on the second audit and catches strictly more.
      for (const name of [CASES.roundOne, CASES.roundTwo]) {
        const before = caseOf(run.before, name);
        const after = caseOf(run.after, name);
        expect(before?.verdict).not.toBe("keeps");
        expect(after?.verdict).toBe("keeps");
        expect(after?.caught ?? 0).toBeGreaterThan(before?.caught ?? 0);
      }
      // The rounds the replay was asked for, and the gate's verdict on each.
      expect(roundsAsked(run.calls, CASES.roundOne)).toEqual([1]);
      expect(roundsAsked(run.calls, CASES.roundTwo)).toEqual([1, 2]);
      expect(roundsAsked(run.calls, CASES.frozen)).toEqual([1, 2]);
      expect(roundTrail(run.fix, run.calls, CASES.roundOne)).toEqual(["accepted"]);
      expect(roundTrail(run.fix, run.calls, CASES.roundTwo)).toEqual(["weak_assertions", "accepted"]);
      expect(roundTrail(run.fix, run.calls, CASES.frozen)).toEqual(["weak_assertions", "weak_assertions"]);
      const byCase = (name: string) => run.fix.rewritten.find((e) => e.case === name);
      expect(byCase(CASES.roundOne)).toMatchObject({ status: "accepted", attempts: 1 });
      expect(byCase(CASES.roundTwo)).toMatchObject({ status: "accepted", attempts: 2 });
      expect(byCase(CASES.frozen)).toMatchObject({ status: "frozen", attempts: 2, reason: "weak_assertions" });

      // The redundant case is gone, the keeps and frozen cases are byte for byte as they were.
      expect(run.specAfter).not.toContain(CASES.redundant);
      expect(caseBlock(run.specAfter, CASES.keeps)).toBe(caseBlock(run.specBefore, CASES.keeps));
      expect(caseBlock(run.specAfter, CASES.frozen)).toBe(caseBlock(run.specBefore, CASES.frozen));
      expect(caseBlock(run.specBefore, CASES.frozen)).not.toBe("");

      // The suite passes and covers every line it covered before.
      expect(run.suitePassed).toBe(true);
      const after = suiteCovered(run.after);
      expect([...suiteCovered(run.before)].filter((k) => !after.has(k))).toEqual([]);

      // The journal and the PR body.
      expect(run.journal.status).toBe("finished");
      expect(acceptedRewrites(run.journal)).toHaveLength(2);
      expect(run.journal.removed).toHaveLength(1);
      expect((run.journal.rewritten ?? []).filter((e) => e.status === "frozen")).toHaveLength(1);
      expect(run.body).toContain("## Rewritten");
      expect(run.body).toContain("## Removed");
      expect(run.body).toContain("## Not changed");
      for (const e of acceptedRewrites(run.journal)) {
        expect(run.body).toContain(`${e.caughtBefore} of ${e.plantedBefore} -> ${e.caughtAfter} of ${e.plantedAfter}`);
      }
      expect(run.body).toContain(`| ${CASES.redundant} |`);
      expect(run.body).toContain(CASES.frozen);

      // The PR step commits exactly the one spec and runs nothing for real.
      expect(committedFiles(run.prCalls)).toEqual([SPEC]);
      expect(run.prCalls.some((c) => c.command === "git" && c.args[0] === "push")).toBe(true);
      expect(run.prCalls.some((c) => c.command === "gh" && c.args[0] === "pr")).toBe(true);
      expect(run.realBranches).toBe("");
      expect(run.prUrls).toEqual(["https://example.invalid/demo/cart/pull/1"]);

      // Kill after the first decision, then resume to the same end state.
      const k = run.killResume;
      expect(k.killed.status).toBe("aborted");
      expect(k.killed.aborted).toBe("SIGTERM");
      expect(k.killed.rewritten.map((e) => e.case)).toEqual([CASES.roundOne]);
      expect(k.killed.removed).toEqual([]);
      expect(k.killedText).toContain("expect(discountFor(150)).toBe(10);");
      expect(k.killedText).toContain(CASES.redundant);
      expect(roundsAsked(k.calls, CASES.roundOne)).toEqual([1]);
      expect(k.resumed.status).toBe("finished");
      expect(k.resumedText).toBe(run.specAfter);
      expect(entriesOf(k.resumedJournal)).toEqual(entriesOf(run.journal));
    });
    // Nothing under fixtures/audit-fix/ was written.
    expect(snapshot(FIXTURE)).toEqual(fixtureBefore);
  }, 900_000);
});
