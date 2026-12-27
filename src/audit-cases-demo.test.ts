/**
 * The case-by-case audit demo under Vitest: each fixture audited case by case
 * with its real runner, the bun and pytest `audit --fix` with the replayed
 * generator and the re-audit, and on bun a kill, a resume refused after a
 * source edit, and the resume that finishes once the edit is undone. Each
 * runner part skips on its own probe, named in the skipped test's title; the
 * bun and pytest parts also need git, since their copies are committed.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BUN_SOURCE,
  BUN_SPEC,
  bunProbeFailure,
  demoOutput,
  entriesOf,
  EXPECTED_VERDICTS,
  FIXTURE_NAMES,
  missingOutcomes,
  probeFailure,
  PYTEST_REDUNDANT,
  PYTEST_SOURCE,
  PYTEST_SPEC,
  PYTEST_UNTOUCHED,
  PYTEST_WEAK,
  REDUNDANT,
  runCasesDemo,
  verdicts,
  WEAK,
  type CasesDemo,
  type FixtureName,
} from "../scripts/audit-cases-demo.js";

const CHECKOUT = resolve(import.meta.dirname, "..");
const hasGit = spawnSync("git", ["--version"]).status === 0;

/** Every file under a fixture with a hash of its bytes, leaving out what a toolchain writes on its own (build output, lock files). */
function snapshot(dir: string, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir).sort()) {
    if (["target", "node_modules", "Cargo.lock", "Gemfile.lock"].includes(name)) continue;
    const abs = join(dir, name);
    if (statSync(abs).isDirectory()) Object.assign(out, snapshot(abs, `${prefix}${name}/`));
    else out[`${prefix}${name}`] = createHash("sha256").update(readFileSync(abs)).digest("hex");
  }
  return out;
}

const fixturesNow = () => Object.fromEntries(FIXTURE_NAMES.map((n) => [n, snapshot(join(CHECKOUT, "fixtures", n))]));
const gitStatus = () => (hasGit ? spawnSync("git", ["status", "--porcelain", "--untracked-files=all", "--", "fixtures", "src", "scripts"], { cwd: CHECKOUT, encoding: "utf8" }).stdout : "");

/** The skip reason for one fixture's part, or undefined when it runs. */
function skipFor(name: FixtureName): string | undefined {
  const probe = probeFailure(name);
  if (probe !== undefined) return probe;
  if ((name === "audit-bun" || name === "audit-pytest") && !hasGit) return "`git --version` failed: the bun and pytest fixes commit their temp copies";
  return undefined;
}

describe("bun probe and skipped output", () => {
  it("names an old bun as a probe failure on any machine", () => {
    expect(bunProbeFailure({ status: 0, stdout: "v1.3.7\n" })).toMatch(/^bun 1\.3\.7 is older than 1\.4\.5/);
    expect(bunProbeFailure({ status: 0, stdout: "bun 1.5.0\n" })).toBeUndefined();
    expect(bunProbeFailure({ status: 1, stdout: "" })).toContain("`bun --version` failed");
  });

  it("prints the skipped bun fix section when the audit-bun fixture was skipped", () => {
    const out = demoOutput({ audits: [{ fixture: "audit-bun", skipped: "bun 1.3.7 is older than 1.4.5" }] } as CasesDemo);
    expect(out).toContain("fixtures/audit-bun: skipped, bun 1.3.7 is older than 1.4.5");
    expect(out).toContain("## bun audit --fix: skipped, bun 1.3.7 is older than 1.4.5");
  });
});

describe("the case-by-case audit demo", () => {
  for (const name of FIXTURE_NAMES) {
    const skip = skipFor(name);
    it.skipIf(skip !== undefined)(`audits ${name} case by case with its real runner${skip ? ` (skipped: ${skip})` : ""}`, async () => {
      const before = { fixtures: fixturesNow(), git: gitStatus() };
      await runCasesDemo(async (run) => {
        expect(missingOutcomes(run)).toEqual([]);
        const [audit] = run.audits;
        expect(audit && "report" in audit).toBe(true);
        if (!audit || !("report" in audit)) return;
        expect(audit.report.repos[0]?.granularity).toBe("case");
        expect(verdicts(audit.report)).toEqual(EXPECTED_VERDICTS[name]);
        const cases = audit.report.repos[0]?.auditedCases ?? [];

        if (name === "audit-pytest") {
          expect(run.bun).toBeUndefined();
          // Without --deep, an unflagged case with a covered line of its own gets no planted bug.
          expect(cases.map((c) => [c.planted, c.caught])).toEqual([[2, 2], [4, 0], [0, 0], [2, 0], [0, 0]]);
          const pytest = run.pytest;
          expect(pytest).toBeDefined();
          if (!pytest) return;
          expect(pytest.fix.rewritten.map((e) => [e.case, e.status, e.attempts])).toEqual([[PYTEST_WEAK, "accepted", 1]]);
          expect(pytest.fix.removed.map((e) => [e.case, e.coverage])).toEqual([[PYTEST_REDUNDANT, "superset"]]);
          expect(pytest.calls).toEqual([{ case: PYTEST_WEAK, round: 1 }]);
          expect(pytest.specAfter).toContain('assert band_for(500) == "small"');
          expect(pytest.specAfter).not.toContain(PYTEST_REDUNDANT);
          for (const text of PYTEST_UNTOUCHED) expect(pytest.specAfter).toContain(text);
          const rewritten = pytest.after.repos[0]?.auditedCases.find((c) => c.case === PYTEST_WEAK);
          expect(rewritten?.verdict).toBe("keeps");
          expect(rewritten?.caught ?? 0).toBeGreaterThan(cases.find((c) => c.case === PYTEST_WEAK)?.caught ?? 0);
          expect(Object.keys(pytest.journal.sourceHashes ?? {})).toEqual([PYTEST_SOURCE]);
          expect(Object.keys(pytest.journal.specHashes ?? {})).toEqual([PYTEST_SPEC]);

          // The pytest part is checked and printed on a machine without bun.
          expect(missingOutcomes({ ...run, pytest: { ...pytest, specAfter: "" } })).toHaveLength(PYTEST_UNTOUCHED.length);
          expect(demoOutput(run)).toContain(`rewritten ${PYTEST_SPEC}:18 "${PYTEST_WEAK}"`);
          return;
        }
        expect(run.pytest).toBeUndefined();
        for (const c of cases) expect(c.planted).toBeGreaterThan(0);

        if (name !== "audit-bun") {
          expect(run.bun).toBeUndefined();
          return;
        }
        const bun = run.bun;
        expect(bun).toBeDefined();
        if (!bun) return;
        // The fix: one rewrite accepted, one removal proven, the rewrite keeps on the second audit.
        expect(bun.fix.fix.rewritten.map((e) => [e.case, e.status, e.attempts])).toEqual([[WEAK, "accepted", 1]]);
        expect(bun.fix.fix.removed.map((e) => [e.case, e.coverage])).toEqual([[REDUNDANT, "superset"]]);
        expect(bun.fix.calls.map((c) => [c.case, c.round])).toEqual([[WEAK, 1]]);
        expect(bun.fix.specAfter).toContain('expect(bandFor(500)).toBe("small");');
        expect(bun.fix.specAfter).not.toContain(REDUNDANT);
        const was = cases.find((c) => c.case === WEAK);
        const now = bun.fix.after.repos[0]?.auditedCases.find((c) => c.case === WEAK);
        expect(now?.verdict).toBe("keeps");
        expect(now?.caught ?? 0).toBeGreaterThan(was?.caught ?? 0);
        expect(Object.keys(bun.fix.journal.sourceHashes ?? {})).toEqual([BUN_SOURCE]);
        expect(Object.keys(bun.fix.journal.specHashes ?? {})).toEqual([BUN_SPEC]);

        // Killed after the first decision, refused while the source differs, then the same end state.
        const k = bun.killResume;
        expect(k.killed.status).toBe("aborted");
        expect(k.killed.aborted).toBe("SIGTERM");
        expect(k.killed.rewritten.map((e) => e.case)).toEqual([WEAK]);
        expect(k.killed.removed).toEqual([]);
        expect(k.refused).toBe(`cannot resume ${k.killed.journal}: ${BUN_SOURCE} has changed since the fix run started`);
        expect(k.resumed.status).toBe("finished");
        expect(k.resumed.journal).toBe(k.killed.journal);
        expect(k.resumedText).toBe(bun.fix.specAfter);
        expect(entriesOf(k.resumedJournal)).toEqual(entriesOf(bun.fix.journal));
      }, [name]);
      // Nothing in this checkout was written.
      expect(fixturesNow()).toEqual(before.fixtures);
      expect(gitStatus()).toBe(before.git);
    }, 600_000);
  }
});
