/**
 * The removal path end to end, on the audit fixture and with no runner, no git
 * and no gh: a stub runner decides what the suite covers before and after the
 * cut and whether a case notices a planted bug, and a fake command executor
 * stands in for the push. What is real is the fixture's text, the planted bugs,
 * the line spans, the cut, the restores and the journal.
 */

import { chmod, cp, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { Stopped, watchForAbort } from "./abort.js";
import { runAudit, type AuditReport, type AuditedCase } from "./audit.js";
import { planFixes } from "./audit-fix.js";
import { findRepo, loadConfig } from "./config.js";
import type { GitExecResult } from "./git.js";
import { createLogger } from "./logger.js";
import { cutSpans, planRemovals, proposable, repairable, runRemoval } from "./removal.js";
import { createBunRunner } from "./runners/bun.js";
import { createRspecRunner } from "./runners/rspec.js";
import type { RepoConfig, RunOptions, RunResult, Runner } from "./types.js";

const log = createLogger({ level: "silent" });
const FIXTURES = resolve(import.meta.dirname, "..", "fixtures");
const config = loadConfig(join(FIXTURES, "covergen.fixtures.yaml"));
const VITEST = findRepo(config, "audit-vitest");
const SPEC = "src/rates.test.ts";

const one = (over: Partial<AuditedCase>): AuditedCase => ({
  spec: SPEC,
  case: "adds the rate and rounds",
  line: 13,
  verdict: "keeps",
  flags: [],
  caught: 0,
  planted: 0,
  coveredLines: 0,
  uniqueLines: 0,
  durationMs: 0,
  ...over,
});

/** The four cases of fixtures/audit-vitest, as the audit reports them. */
const keeps = one({ caught: 1, planted: 2, coveredLines: 2, durationMs: 400 });
const redundant = one({ case: "leaves its arguments alone", line: 19, verdict: "redundant", flags: ["weak_dynamic", "redundant"], planted: 2, coveredLines: 2, durationMs: 300, covered: ["src/rates.ts:2", "src/rates.ts:3"], plantedIds: ["src/rates.ts#m3-numeric", "src/rates.ts#m3-return"], caughtIds: [] });
const onlyCoverage = one({ case: "handles a high amount", line: 26, verdict: "weak_dynamic", flags: ["weak_static", "weak_dynamic"], reason: "no-tautology: asserts a literal", planted: 2, coveredLines: 3, uniqueLines: 3, durationMs: 200 });
const declaration = one({ case: "exports the rate helpers", line: 32, verdict: "weak_static", flags: ["weak_static"], reason: "behavioral-evidence: never calls the code", durationMs: 100 });

const report = (over: Partial<AuditReport["repos"][number]> = {}): AuditReport => ({
  startedAt: "2026-09-19T00:00:00.000Z",
  endedAt: "2026-09-19T00:00:10.000Z",
  durationMs: 10_000,
  deep: false,
  totals: { cases: 4, keeps: 1, weakStatic: 2, weakDynamic: 2, redundant: 1, planted: 6, caught: 1, wastedMs: 600 },
  repos: [{ repo: "audit-vitest", runner: "vitest", granularity: "case", specs: 1, suiteLines: 5, auditedCases: [keeps, redundant, onlyCoverage, declaration], slowestSpecs: [], ...over }],
});

const fixtureText = (): Promise<string> => readFile(join(FIXTURES, "audit-vitest", SPEC), "utf8");

describe("the two never-rules", () => {
  it("never proposes a case that caught a planted bug, however redundant it looks", () => {
    expect(proposable(one({ verdict: "redundant", flags: ["weak_dynamic", "redundant"], caught: 1, planted: 2 }))).toBe(false);
  });

  it("never proposes a case that is some line's only coverage, and calls it a repair instead", () => {
    expect(proposable(onlyCoverage)).toBe(false);
    expect(repairable(onlyCoverage)).toBe(true);
  });

  it("proposes a case that catches nothing and covers nothing of its own", () => {
    expect(proposable(redundant)).toBe(true);
    expect(repairable(redundant)).toBe(false);
  });
});

describe("planRemovals", () => {
  it("cuts the redundant case at its own block and holds the rest back", async () => {
    const plan = planRemovals(report(), new Map([[SPEC, await fixtureText()]]), VITEST);
    expect(plan.remove.map((c) => [c.case, c.start, c.end])).toEqual([["leaves its arguments alone", 19, 23]]);
    expect(plan.repair.map((c) => c.case)).toEqual(["handles a high amount"]);
    expect(plan.savedMs).toBe(300);
  });

  it("leaves a case alone when cutting it saves less than the floor asks for", async () => {
    expect(planRemovals(report(), new Map([[SPEC, await fixtureText()]]), VITEST, 500).remove).toEqual([]);
  });

  it("proposes nothing for a runner that cannot name a single case", async () => {
    const plan = planRemovals(report({ granularity: "spec" }), new Map([[SPEC, await fixtureText()]]), VITEST);
    expect(plan.remove).toEqual([]);
  });
});

describe("cutSpans", () => {
  it("takes the case, the comment that introduces it and the blank line under it", async () => {
    const cut = cutSpans(await fixtureText(), [{ start: 19, end: 23 }]);
    expect(cut).not.toContain("leaves its arguments alone");
    expect(cut).not.toContain("redundant: same lines as the case above");
    expect(cut).toContain("adds the rate and rounds");
    expect(cut).toContain("handles a high amount");
    expect(cut).toContain("exports the rate helpers");
    // The file is still a file: the describe it sat in still closes.
    expect(cut.trimEnd().endsWith("});")).toBe(true);
  });
});

/** A copy of the fixture repo, with the config pointed at it. */
async function checkout(): Promise<RepoConfig> {
  const dir = await mkdtemp(join(tmpdir(), "covergen-removal-"));
  await cp(join(FIXTURES, "audit-vitest"), dir, { recursive: true });
  const repo = config.repos.find((r) => r.name === "audit-vitest") as RepoConfig;
  return { ...repo, root: dir, cwd: dir };
}

/** An lcov file covering `lines` of the fixture's one source file. */
async function lcov(dir: string, lines: number[]): Promise<string> {
  const path = join(dir, "coverage", "lcov.info");
  await mkdir(join(dir, "coverage"), { recursive: true });
  await writeFile(path, ["SF:src/rates.ts", ...lines.map((n) => `DA:${n},1`), "end_of_record", ""].join("\n"), "utf8");
  return path;
}

/**
 * A runner scripted by what it is asked: a whole-suite coverage run takes the
 * next entry of `suite` (lines covered, or a result), a one-case coverage run
 * covers `caseLines`, and a run without coverage is a planted bug, which
 * survives unless `catches` says the case failed on it.
 */
interface Script {
  suite: (number[] | Partial<RunResult>)[];
  caseLines?: number[];
  catches?: (opts: RunOptions, source: string) => boolean;
  timeout?: (opts: RunOptions, source: string) => boolean;
}

function scripted(dir: string, script: Script): { runner: Runner; calls: RunOptions[] } {
  const calls: RunOptions[] = [];
  const suite = [...script.suite];
  const ok = (over: Partial<RunResult> = {}): RunResult => ({ ok: true, exitCode: 0, stdout: "", stderr: "", durationMs: 10, ...over });
  const runner: Runner = {
    name: "vitest",
    preflight: async () => undefined,
    run: async (_repo, opts) => {
      calls.push(opts);
      if (opts.coverage && opts.files.length === 0) {
        const next = suite.shift() ?? [];
        return Array.isArray(next) ? ok({ lcovPath: await lcov(dir, next) }) : ok(next);
      }
      if (opts.coverage) return ok({ lcovPath: await lcov(dir, script.caseLines ?? []) });
      const source = await readFile(join(dir, "src/rates.ts"), "utf8");
      if (script.timeout?.(opts, source)) return ok({ ok: false, exitCode: 124, timedOut: true, stderr: "covergen: timed out" });
      return script.catches?.(opts, source) ? ok({ ok: false, exitCode: 1, stderr: "AssertionError: expected 110" }) : ok();
    },
    specPathFor: (_repo, relSource) => relSource,
  };
  return { runner, calls };
}

const noExec = async (): Promise<GitExecResult> => ({ stdout: "", stderr: "", exitCode: 0 });

const refuse = async (): Promise<string[]> => {
  throw new Error("a refused removal must not open a PR");
};

const ALL = [2, 3, 8, 9, 11];

describe("runRemoval", () => {
  it("keeps a case when the re-check times out, and stops after one timeout", async () => {
    const repo = await checkout();
    const before = await readFile(join(repo.cwd, SPEC), "utf8");
    const { runner, calls } = scripted(repo.cwd, { suite: [ALL, ALL], timeout: () => true });
    const outcome = await runRemoval({ config, repo, log, report: report(), minSavingsMs: 0, runner, exec: noExec, openPr: refuse });

    expect(outcome.status).toBe("none");
    expect(outcome.removed).toEqual([]);
    expect(outcome.kept).toHaveLength(1);
    expect(outcome.kept[0]?.reason).toBe("kept: 1 planted run timed out and was not judged");
    expect(calls.filter((c) => !c.coverage)).toHaveLength(1);
    expect(await readFile(join(repo.cwd, SPEC), "utf8")).toBe(before);
  });

  it("refuses to cut on an old bun and leaves the spec alone", async () => {
    const repo = await checkout();
    const before = await readFile(join(repo.cwd, SPEC), "utf8");
    const oldBun = createBunRunner(async () => ({ exitCode: 0, stdout: "bun 1.3.7\n", stderr: "", durationMs: 1 }));
    await expect(
      runRemoval({ config, repo, log, report: report(), minSavingsMs: 0, runner: oldBun, exec: noExec, openPr: refuse }),
    ).rejects.toThrow(/refusing to edit tests in audit-vitest: bun 1\.3\.7 is older than 1\.4\.5[\s\S]*COVERGEN_ALLOW_UNPROVEN_COVERAGE=1/);
    expect(await readFile(join(repo.cwd, SPEC), "utf8")).toBe(before);
  });

  it("re-checks the case, cuts it, proves the coverage a superset and opens one draft PR", async () => {
    const repo = await checkout();
    const pristine = await readFile(join(repo.cwd, "src/rates.ts"), "utf8");
    const { runner, calls } = scripted(repo.cwd, { suite: [ALL, ALL] });
    const opened: { files: string[]; title: string; body: string }[] = [];
    const outcome = await runRemoval({
      config,
      repo,
      log,
      report: report(),
      minSavingsMs: 0,
      runner,
      exec: noExec,
      openPr: async (args) => {
        opened.push({ files: args.files, title: args.title, body: args.body });
        return ["https://github.com/example/repo/pull/1"];
      },
    });

    expect(outcome.status).toBe("opened");
    expect(outcome.urls).toEqual(["https://github.com/example/repo/pull/1"]);
    expect(await readFile(join(repo.cwd, SPEC), "utf8")).not.toContain("leaves its arguments alone");
    // The planted bugs were put back.
    expect(await readFile(join(repo.cwd, "src/rates.ts"), "utf8")).toBe(pristine);
    // Both bugs on line 3 ran against the case alone, and the suite ran once on each side of the cut.
    const mutantRuns = calls.filter((c) => !c.coverage);
    expect(mutantRuns.map((c) => c.caseFilter)).toEqual(["leaves its arguments alone", "leaves its arguments alone"]);
    expect(calls.filter((c) => c.coverage && c.files.length === 0)).toHaveLength(2);
    expect(opened[0]?.files).toEqual([SPEC]);
    expect(opened[0]?.title).toBe("covergen audit: 1 test removed in audit-vitest");
    expect(opened[0]?.body).toContain("| src/rates.test.ts:19 | leaves its arguments alone | weak_dynamic, redundant | 0 of 2 in the audit, 0 of 2 on the re-check | 0 of 2 | 0.3 |");
    expect(opened[0]?.body).toContain("Not proposed: repair these instead");
    expect(opened[0]?.body).toContain("handles a high amount: 3 lines nothing else covers");
    expect(opened[0]?.body).toContain("No model was involved");
    expect(opened[0]?.body).toContain("covered every line it covered before the cut");
    expect(opened[0]?.body).not.toContain("Kept after the re-check");
    const journal = JSON.parse(await readFile(outcome.journal as string, "utf8")) as { status: string; removed: { case: string; endLine: number }[] };
    expect(journal.status).toBe("finished");
    expect(journal.removed).toEqual([expect.objectContaining({ case: "leaves its arguments alone", startLine: 19, endLine: 23, rechecked: 2, coverage: "superset" })]);
  });

  it("puts the file back and opens nothing when the cut lost a covered line", async () => {
    const repo = await checkout();
    const before = await readFile(join(repo.cwd, SPEC), "utf8");
    const { runner } = scripted(repo.cwd, { suite: [ALL, [2, 3, 8, 9]] });
    const outcome = await runRemoval({ config, repo, log, report: report(), minSavingsMs: 0, runner, exec: noExec, openPr: refuse });

    expect(outcome.status).toBe("reverted");
    expect(outcome.reason).toContain("lost 1 covered line (src/rates.ts:11)");
    expect(await readFile(join(repo.cwd, SPEC), "utf8")).toBe(before);
    const journal = JSON.parse(await readFile(outcome.journal as string, "utf8")) as { status: string; reason: string; removed: { coverage?: string }[] };
    expect(journal.status).toBe("reverted");
    expect(journal.removed[0]?.coverage).toBeUndefined();
  });

  it("refuses a cut that swaps one covered line for another, though the count is the same", async () => {
    const repo = await checkout();
    const before = await readFile(join(repo.cwd, SPEC), "utf8");
    const { runner } = scripted(repo.cwd, { suite: [ALL, [2, 3, 8, 9, 10]] });
    const outcome = await runRemoval({ config, repo, log, report: report(), minSavingsMs: 0, runner, exec: noExec, openPr: refuse });

    expect(outcome.status).toBe("reverted");
    expect(outcome.reason).toBe("the cut lost 1 covered line (src/rates.ts:11), so every file was put back");
    expect(await readFile(join(repo.cwd, SPEC), "utf8")).toBe(before);
  });

  it("puts the cut back when the runner itself fails after it", async () => {
    const repo = await checkout();
    const before = await readFile(join(repo.cwd, SPEC));
    const { runner } = scripted(repo.cwd, { suite: [ALL] });
    const broken: Runner = {
      ...runner,
      run: async (r, opts) => {
        if (!(await readFile(join(repo.cwd, SPEC))).equals(before)) throw new Error("the runner fell over");
        return runner.run(r, opts);
      },
    };
    await expect(runRemoval({ config, repo, log, report: report(), minSavingsMs: 0, runner: broken, exec: noExec, openPr: refuse })).rejects.toThrow("the runner fell over");
    expect(await readFile(join(repo.cwd, SPEC))).toEqual(before);
  });

  describe("on a signal", () => {
    /** The signal lands once `when` is true of a run, before that run's result comes back. */
    async function signalled(when: (opts: RunOptions, spec: string) => boolean, suite: Script["suite"] = [ALL, ALL], late = false) {
      const repo = await checkout();
      const abs = join(repo.cwd, SPEC);
      await chmod(abs, 0o640);
      const before = await readFile(abs);
      const { runner, calls } = scripted(repo.cwd, { suite });
      let handler: ((signal: NodeJS.Signals) => void) | undefined;
      const abort = watchForAbort({ on: (_signal, h) => (handler = h), off: () => undefined });
      let after: Buffer | undefined;
      const wrapped: Runner = {
        ...runner,
        run: async (r, opts) => {
          if (when(opts, await readFile(abs, "utf8"))) {
            handler?.("SIGINT");
            after = await readFile(abs);
          }
          const out = await runner.run(r, opts);
          if (!late || !opts.coverage || calls.filter((c) => c.coverage).length < 2) return out;
          // Read once the run is over, which is as late as the signal can come before the verdict.
          return Object.defineProperty({ ...out }, "lcovPath", { get: () => (abort.aborted() || handler?.("SIGINT"), out.lcovPath) });
        },
      };
      const removal = runRemoval({ config, repo, log, report: report(), minSavingsMs: 0, runner: wrapped, exec: noExec, openPr: refuse, abort });
      return { abs, before, removal, calls, after: () => after };
    }

    it("puts an unproven cut back at once, and records no removal", async () => {
      const s = await signalled((opts, spec) => opts.coverage && !spec.includes("leaves its arguments alone"));
      await expect(s.removal).rejects.toThrow(Stopped);
      expect(s.after()).toEqual(s.before);
      expect(await readFile(s.abs)).toEqual(s.before);
      expect((await stat(s.abs)).mode & 0o777).toBe(0o640);
    });

    it("gives no verdict on a suite run the signal broke", async () => {
      const s = await signalled((opts) => opts.coverage, [{ ok: false, exitCode: 1 }]);
      await expect(s.removal).rejects.toThrow(Stopped);
      expect(await readFile(s.abs)).toEqual(s.before);
    });

    it("puts the cut back when it lands after the last run and before the verdict", async () => {
      const s = await signalled(() => false, [ALL, ALL], true);
      await expect(s.removal).rejects.toThrow(Stopped);
      expect(await readFile(s.abs)).toEqual(s.before);
    });

    it("cuts nothing when it lands while the case is checked again", async () => {
      const s = await signalled((opts) => !opts.coverage);
      await expect(s.removal).rejects.toThrow(Stopped);
      expect(s.calls).toHaveLength(1);
      expect(await readFile(s.abs)).toEqual(s.before);
    });
  });

  it("measures the before set on the checkout, not from the report's count", async () => {
    const repo = await checkout();
    // The report says 5 lines; the checkout covers 6 now, and the cut keeps all 6.
    const { runner } = scripted(repo.cwd, { suite: [[...ALL, 10], [...ALL, 10]] });
    const outcome = await runRemoval({ config, repo, log, report: report({ suiteLines: 5 }), minSavingsMs: 0, runner, exec: noExec, openPr: async () => ["u"] });
    expect(outcome.status).toBe("opened");
  });

  it("names at most ten lost lines and counts the rest", async () => {
    const repo = await checkout();
    const wide = Array.from({ length: 12 }, (_, i) => i + 1);
    const { runner } = scripted(repo.cwd, { suite: [wide, []] });
    const outcome = await runRemoval({ config, repo, log, report: report(), minSavingsMs: 0, runner, exec: noExec, openPr: refuse });
    expect(outcome.reason).toBe(
      "the cut lost 12 covered lines (src/rates.ts:1, src/rates.ts:2, src/rates.ts:3, src/rates.ts:4, src/rates.ts:5, src/rates.ts:6, src/rates.ts:7, src/rates.ts:8, src/rates.ts:9, src/rates.ts:10, and 2 more), so every file was put back",
    );
  });

  it("puts the file back when the suite failed after the cut", async () => {
    const repo = await checkout();
    const before = await readFile(join(repo.cwd, SPEC), "utf8");
    const { runner } = scripted(repo.cwd, { suite: [ALL, { ok: false, exitCode: 1 }] });
    const outcome = await runRemoval({ config, repo, log, report: report(), minSavingsMs: 0, runner, exec: noExec, openPr: refuse });

    expect(outcome.status).toBe("reverted");
    expect(outcome.reason).toContain("the suite failed after the cut");
    expect(await readFile(join(repo.cwd, SPEC), "utf8")).toBe(before);
  });

  it("puts back the exact bytes of a spec that is not UTF-8", async () => {
    const repo = await checkout();
    const abs = join(repo.cwd, SPEC);
    const before = Buffer.concat([await readFile(abs), Buffer.from("// caf\xe9\n", "latin1")]);
    await writeFile(abs, before);
    const { runner } = scripted(repo.cwd, { suite: [ALL, []] });
    const outcome = await runRemoval({ config, repo, log, report: report(), minSavingsMs: 0, runner, exec: noExec, openPr: refuse });
    expect(outcome.status).toBe("reverted");
    expect((await readFile(abs)).equals(before)).toBe(true);
  });

  it("cuts nothing when the suite already fails before the cut", async () => {
    const repo = await checkout();
    const before = await readFile(join(repo.cwd, SPEC), "utf8");
    const { runner } = scripted(repo.cwd, { suite: [{ ok: false, exitCode: 1 }] });
    const outcome = await runRemoval({ config, repo, log, report: report(), minSavingsMs: 0, runner, exec: noExec, openPr: refuse });

    expect(outcome.status).toBe("none");
    expect(outcome.reason).toBe("the suite failed before the cut (exit 1), so nothing was cut");
    expect(await readFile(join(repo.cwd, SPEC), "utf8")).toBe(before);
  });

  it("drops a case that catches a planted bug on the re-check and leaves every file untouched", async () => {
    const repo = await checkout();
    const spec = await readFile(join(repo.cwd, SPEC), "utf8");
    const source = await readFile(join(repo.cwd, "src/rates.ts"), "utf8");
    // The audit's sample said it caught nothing; this time the case fails on
    // both edits to line 3, each of which replaces `(1 + rate)`.
    const { runner, calls } = scripted(repo.cwd, { suite: [ALL, ALL], catches: (_opts, src) => !src.includes("(1 + rate)") });
    const outcome = await runRemoval({ config, repo, log, report: report(), minSavingsMs: 0, runner, exec: noExec, openPr: refuse });

    expect(outcome.status).toBe("none");
    expect(outcome.reason).toBe("every proposed case was kept by the re-check, so nothing was cut");
    expect(outcome.kept.map((k) => [k.candidate.case, k.reason])).toEqual([["leaves its arguments alone", "kept: caught 2 on the re-check"]]);
    expect(outcome.removed).toEqual([]);
    expect(await readFile(join(repo.cwd, SPEC), "utf8")).toBe(spec);
    expect(await readFile(join(repo.cwd, "src/rates.ts"), "utf8")).toBe(source);
    // No suite run at all: nothing was left to cut.
    expect(calls.filter((c) => c.coverage)).toEqual([]);
    expect(outcome.journal).toBeUndefined();
  });

  it("lists a case the re-check kept in the body of a PR that still cuts another", async () => {
    const repo = await checkout();
    const pinned = one({ case: "exports the rate helpers", line: 32, verdict: "weak_dynamic", flags: ["weak_static", "weak_dynamic"], planted: 1, coveredLines: 1, durationMs: 100, covered: ["src/rates.ts:8"], plantedIds: ["src/rates.ts#m8-relational"], caughtIds: [] });
    const { runner } = scripted(repo.cwd, { suite: [ALL, ALL], catches: (opts) => opts.caseFilter === "exports the rate helpers" });
    const opened: string[] = [];
    const outcome = await runRemoval({
      config,
      repo,
      log,
      report: report({ auditedCases: [keeps, redundant, onlyCoverage, pinned] }),
      minSavingsMs: 0,
      runner,
      exec: noExec,
      openPr: async (args) => {
        opened.push(args.body);
        return ["u"];
      },
    });

    expect(outcome.status).toBe("opened");
    expect(outcome.removed.map((c) => c.case)).toEqual(["leaves its arguments alone"]);
    expect(outcome.kept.map((k) => [k.candidate.case, k.caught, k.rechecked])).toEqual([["exports the rate helpers", 3, 3]]);
    const cut = await readFile(join(repo.cwd, SPEC), "utf8");
    expect(cut).toContain("exports the rate helpers");
    expect(opened[0]).toContain("### Kept after the re-check");
    expect(opened[0]).toContain("- src/rates.test.ts:32 exports the rate helpers: caught 3 of 3 planted bugs when it ran alone again, so it checks something after all");
  });

  it("measures a case again when the report predates recorded coverage, and judges it on that", async () => {
    const repo = await checkout();
    const { covered: _c, plantedIds: _p, caughtIds: _k, ...oldShape } = redundant;
    const { runner, calls } = scripted(repo.cwd, { suite: [ALL, ALL], caseLines: [2, 3] });
    const outcome = await runRemoval({ config, repo, log, report: report({ auditedCases: [keeps, oldShape, onlyCoverage, declaration] }), minSavingsMs: 0, runner, exec: noExec, openPr: async () => ["u"] });

    expect(outcome.status).toBe("opened");
    const measure = calls.filter((c) => c.coverage && c.files.length > 0);
    expect(measure).toEqual([expect.objectContaining({ files: [SPEC], caseFilter: "leaves its arguments alone" })]);
    expect(calls.filter((c) => !c.coverage)).toHaveLength(2);
    expect(outcome.removed[0]?.covered).toEqual(["src/rates.ts:2", "src/rates.ts:3"]);
  });

  it("keeps a case it cannot measure again rather than cutting on a guess", async () => {
    const repo = await checkout();
    const { covered: _c, ...oldShape } = redundant;
    const runner: Runner = {
      name: "vitest",
      preflight: async () => undefined,
      run: async () => ({ ok: true, exitCode: 0, stdout: "", stderr: "", durationMs: 10 }),
      specPathFor: (_repo, relSource) => relSource,
    };
    const outcome = await runRemoval({ config, repo, log, report: report({ auditedCases: [keeps, oldShape, onlyCoverage, declaration] }), minSavingsMs: 0, runner, exec: noExec, openPr: refuse });

    expect(outcome.status).toBe("none");
    expect(outcome.kept.map((k) => k.reason)).toEqual(["kept: its coverage could not be measured again, so it was not cut on a guess"]);
  });
});

/**
 * An rspec spec, listed by the real rspec lister, audited by a stub runner that
 * stands in for bundle exec rspec. Real rspec never runs in CI, so this is the
 * proof there that the fix plan and the cut act on Ruby `do` cases one by one.
 */
describe("the fix plan and the cut on an rspec spec", () => {
  const RSPEC_SPEC = "spec/lib/fees_spec.rb";
  const LINES: Record<string, number[]> = {
    "adds the fee and rounds": [6],
    "leaves the amount alone": [6],
    "bands a large amount": [11, 12],
  };

  async function rspecLcov(dir: string, lines: number[]): Promise<string> {
    const path = join(dir, "coverage", "lcov.info");
    await mkdir(join(dir, "coverage"), { recursive: true });
    await writeFile(path, ["SF:lib/fees.rb", ...lines.map((n) => `DA:${n},1`), "end_of_record", ""].join("\n"), "utf8");
    return path;
  }

  it("rewrites the weak do case, removes the redundant one and leaves its neighbours and the describe's end", async () => {
    const dir = await mkdtemp(join(tmpdir(), "covergen-removal-rspec-"));
    await cp(join(FIXTURES, "audit-rspec"), dir, { recursive: true });
    const repo: RepoConfig = { ...(config.repos.find((r) => r.name === "audit-rspec") as RepoConfig), root: dir, cwd: dir };
    const pristine = await readFile(join(dir, "lib/fees.rb"), "utf8");
    const ok = (over: Partial<RunResult> = {}): RunResult => ({ ok: true, exitCode: 0, stdout: "", stderr: "", durationMs: 10, ...over });
    const lister = createRspecRunner(async () => ({ exitCode: 0, stdout: "", stderr: "", durationMs: 0 }));
    const runner: Runner = {
      name: "rspec",
      preflight: async () => undefined,
      listCases: lister.listCases,
      run: async (_repo, opts) => {
        if (opts.coverage) return ok({ lcovPath: await rspecLcov(dir, opts.caseFilter ? (LINES[opts.caseFilter] ?? []) : [6, 11, 12, 14]) });
        // A planted bug. The kept case checks what add_fee returns; the weak one
        // notices only a band_for that no longer returns "large" at all.
        const source = await readFile(join(dir, "lib/fees.rb"), "utf8");
        if (source === pristine) return ok();
        const caught =
          opts.caseFilter === "adds the fee and rounds" || (opts.caseFilter === "bands a large amount" && !source.includes('return "large"'));
        return caught ? ok({ ok: false, exitCode: 1, stderr: "expected: truthy value" }) : ok();
      },
      specPathFor: (_repo, rel) => rel,
    };

    const audit = await runAudit({ config, repo, log, deep: false, limit: 0, runner });
    const [only] = audit.repos;
    expect(only?.granularity).toBe("case");
    expect(only?.auditedCases.map((c) => [c.case, c.line, c.verdict])).toEqual([
      ["adds the fee and rounds", 12, "keeps"],
      ["leaves the amount alone", 18, "redundant"],
      ["bands a large amount", 34, "weak_static"],
    ]);

    const text = await readFile(join(dir, RSPEC_SPEC), "utf8");
    const plan = planFixes(audit, new Map([[RSPEC_SPEC, text]]), repo);
    expect(plan.rewrite.map((c) => [c.case, c.start, c.end])).toEqual([["bands a large amount", 34, 36]]);
    expect(plan.remove.map((c) => [c.case, c.start, c.end])).toEqual([["leaves the amount alone", 18, 22]]);
    expect(plan.untouched.map((u) => [u.case.case, u.reason])).toEqual([["adds the fee and rounds", "keeps"]]);

    const cut = cutSpans(text, plan.remove);
    expect(cut).not.toContain("leaves the amount alone");
    expect(cut).toContain('it "adds the fee and rounds" do');
    expect(cut).toContain('it "bands a large amount" do');
    expect(cut).toContain('it("is a module")');
    // The describe the cut case sat in still closes, right under the kept case.
    expect(cut).toMatch(/to eq\(210\)\n {4}end\n\n {2}end\n/);
    expect(cut.trimEnd().endsWith("end")).toBe(true);
  });
});
