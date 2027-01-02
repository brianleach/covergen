/**
 * The first half of `audit --gaps --changed-since --fix`, and the command that
 * joins it to the second. The pipeline, the gaps fix and git are stand-ins; the
 * real ones run together in changes-demo.test.ts.
 */

import { existsSync } from "node:fs";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Stopped, watchForAbort, type SignalSource } from "./abort.js";
import { auditCommand, EXIT_ERROR, EXIT_NONE_ACCEPTED, EXIT_OK, type AuditOpts } from "./cli.js";
import { findRepo, loadConfig } from "./config.js";
import { runGaps, type Gap, type GapsReport, type UncoveredLine } from "./gaps.js";
import { GapsFixRefused, type GapsFixArgs, type GapsFixSummary } from "./gaps-fix.js";
import type { GitExecResult } from "./git.js";
import { newJournal, rawHashNow, readJournal, writeJournal } from "./journal.js";
import { createLimits } from "./limits.js";
import { createLogger } from "./logger.js";
import { RunFailed, type PipelineArgs } from "./pipeline.js";
import type { Candidate, RepoConfig, Runner, RunSummary } from "./types.js";
import { runUncoveredFix, uncoveredFixLines, type UncoveredFixArgs, type UncoveredFixSummary } from "./uncovered-fix.js";

const log = createLogger({ level: "silent" });
const FIXTURES = resolve(import.meta.dirname, "..", "fixtures");
const config = loadConfig(join(FIXTURES, "covergen.fixtures.yaml"));
const SOURCE = "src/parking.ts";
const SPEC = "src/parking.test.ts";
const NEW_SOURCE = "src/new.ts";
const NEW_SPEC = "src/new.test.ts";

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function checkout(): Promise<RepoConfig> {
  const dir = await mkdtemp(join(tmpdir(), "covergen-uncovered-fix-"));
  dirs.push(dir);
  await cp(join(FIXTURES, "audit-gaps"), dir, { recursive: true });
  return { ...findRepo(config, "audit-gaps"), root: dir, cwd: dir };
}

const line = (n: number, path = SOURCE): UncoveredLine => ({ path, line: n, text: `line ${n}` });
const GAP: Gap = { id: "src/permit.ts#m3-numeric", path: "src/permit.ts", line: 3, description: "numeric: 30 to 31", text: "return days > 30;", fingerprint: "f" };

const reportOf = (uncovered: UncoveredLine[] | undefined, gaps: Gap[] = []): GapsReport => ({
  startedAt: "2027-01-01T00:00:00.000Z",
  endedAt: "2027-01-01T00:00:01.000Z",
  durationMs: 1000,
  repo: "audit-gaps",
  runner: "vitest",
  coverage: { covered: 6, total: 8, pct: 75, files: 2 },
  files: 1,
  filesSkipped: 0,
  planted: 4,
  caught: 4 - gaps.length,
  notCompiled: 0,
  untried: 0,
  unusable: [],
  notes: [],
  gaps,
  changedSince: "main",
  changed: { files: 2, lines: 6 },
  uncovered,
});

const candidate = (status: Candidate["status"], lines: number[], over: Partial<Candidate> = {}, newlyCovered: number[] = []): Candidate => ({
  id: "c",
  hash: "h",
  segment: { path: SOURCE, startLine: lines[0] ?? 1, endLine: lines.at(-1) ?? 1, uncoveredLines: lines, text: "" },
  specPath: SPEC,
  code: "",
  wholeFile: false,
  status,
  attempts: 1,
  history: [],
  ...(status === "accepted" ? { delta: { path: SOURCE, newlyCovered, lost: [], before: { covered: 0, total: 0 }, after: { covered: 0, total: 0 } } } : {}),
  ...over,
});

const summaryOf = (candidates: Candidate[], over: Partial<RunSummary> = {}): RunSummary => ({
  repo: "audit-gaps",
  targets: [SOURCE],
  candidates,
  accepted: candidates.filter((c) => c.status === "accepted"),
  tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  journal: "/state/runs/j.json",
  durationMs: 1,
  ...over,
});

const runner: Runner = { name: "vitest", preflight: async () => undefined, run: async () => { throw new Error("nothing is run here"); }, specPathFor: (_repo, rel) => rel };
const git = (status = "") => async (_command: string, args: string[]): Promise<GitExecResult> => ({ stdout: args.includes("status") ? status : "abc123\n", stderr: "", exitCode: 0 });

async function fix(report: GapsReport, pipeline: (args: PipelineArgs) => RunSummary, over: Partial<UncoveredFixArgs> = {}) {
  const seen: PipelineArgs[] = [];
  const summary = await runUncoveredFix({
    config,
    repo: await checkout(),
    log,
    report,
    limits: createLimits({}),
    maxFixes: 7,
    runner,
    exec: git(),
    pipeline: async (args) => {
      seen.push(args);
      return pipeline(args);
    },
    ...over,
  });
  return { summary, seen };
}

const never = (): RunSummary => {
  throw new Error("the pipeline must not run");
};

describe("runUncoveredFix", () => {
  it("runs the pipeline on the listed lines only, with the ref, the cap and the commit", async () => {
    const { seen } = await fix(reportOf([line(3), line(5), line(1, NEW_SOURCE)]), () => summaryOf([]));
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ targets: [SOURCE, NEW_SOURCE], dryRun: false, baseSha: "abc123", changed: { since: "main", maxSegments: 7 } });
    expect([...(seen[0]?.changed?.lines ?? [])]).toEqual([[SOURCE, [3, 5]], [NEW_SOURCE, [1]]]);
  });

  it("says what became of every line", async () => {
    const listed = [line(1), line(2), line(3), line(4), line(5)];
    const candidates = [candidate("accepted", [1, 2], {}, [1, 9]), candidate("weak_assertions", [3], { lastError: "older" }), candidate("frozen", [3], { lastError: "caught 0 of 2 planted bugs\nmore" })];
    const { summary } = await fix(reportOf(listed), () => summaryOf(candidates, { left: [{ path: SOURCE, lines: [4], reason: "--max-fixes 7 reached" }] }));
    expect(summary.outcomes).toEqual([
      { line: listed[0], status: "covered", spec: SPEC },
      { line: listed[1], status: "refused", reason: "the test kept for lines 1-2 does not run it" },
      { line: listed[2], status: "refused", reason: "caught 0 of 2 planted bugs" },
      { line: listed[3], status: "not_tried", reason: "--max-fixes 7 reached" },
      { line: listed[4], status: "not_tried", reason: "no reply was judged for it" },
    ]);
    expect(summary).toMatchObject({ written: [SPEC], tests: 1 });
    const text = uncoveredFixLines(summary);
    expect(text).toContain(`now run ${SOURCE}:1: by a new test in ${SPEC}\n`);
    expect(text).toContain(`still not run ${SOURCE}:3: caught 0 of 2 planted bugs\n`);
    expect(text).toContain(`not tried ${SOURCE}:4: --max-fixes 7 reached\n`);
    expect(text).toContain("1 test added. 1 of 5 lines now run, 2 still not run, 2 not tried.\n");
  });

  it("writes the outcomes, the branch and the bugs to come into the run's journal, and leaves its hashes alone", async () => {
    const repo = await checkout();
    const journal = join(repo.cwd, "j.json");
    const specHashes = { [SPEC]: "as the pipeline wrote it" };
    await writeJournal(journal, { ...newJournal("audit-gaps", "j"), accepted: [{ spec: SPEC, hash: "h", source: SOURCE, newlyCovered: 1 }], specHashes });
    const exec: UncoveredFixArgs["exec"] = async (command, args) => (args[0] === "symbolic-ref" ? { stdout: "refs/heads/team/fee\n", stderr: "", exitCode: 0 } : git()(command, args));
    const report = reportOf([line(1), line(2)], [GAP]);
    const { summary } = await fix(report, () => summaryOf([candidate("accepted", [1], {}, [1])], { journal }), { repo, exec });
    expect(summary.journal).toBe(journal);
    expect(await readJournal(journal)).toMatchObject({
      branch: "team/fee",
      gapsListed: 1,
      lineOutcomes: [{ path: SOURCE, line: 1, status: "covered" }, { path: SOURCE, line: 2, status: "not_tried", reason: "no reply was judged for it" }],
      specHashes,
    });
  });

  it("hands the pipeline every spec as it was before git was asked whether it is clean", async () => {
    const repo = await checkout();
    const was = rawHashNow(repo.cwd, SPEC);
    const exec: UncoveredFixArgs["exec"] = async (command, args) => {
      if (args.includes("status")) await writeFile(join(repo.cwd, SPEC), "// edited in between\n");
      return git()(command, args);
    };
    const { seen } = await fix(reportOf([line(1), line(1, NEW_SOURCE)], [GAP]), () => summaryOf([]), { repo, exec });
    expect([...(seen[0]?.changed?.specs ?? [])]).toEqual([["src/permit.test.ts", rawHashNow(repo.cwd, "src/permit.test.ts")], [SPEC, was], [NEW_SPEC, undefined]]);
  });

  it("keeps its tests and names no journal when the journal cannot be completed", async () => {
    const { summary } = await fix(reportOf([line(1)]), () => summaryOf([candidate("accepted", [1], {}, [1])]));
    expect(summary).toMatchObject({ tests: 1 });
    expect("journal" in summary).toBe(false);
  });

  it("prints where a saved version of a spec was put aside, also when the tests failed together", async () => {
    const asides = [{ spec: SPEC, path: "/state/runs/j.1.parking.test.ts.saved" }];
    const kept = await fix(reportOf([line(1)]), () => summaryOf([], { asides }));
    const reverted = await fix(reportOf([line(1)]), () => {
      throw new RunFailed("boom", summaryOf([], { asides }));
    });
    for (const { summary } of [kept, reverted]) expect(uncoveredFixLines(summary)).toContain("the saved version is in /state/runs/j.1.parking.test.ts.saved\n");
  });

  it("names the signal or the ceiling for a line nobody got to", async () => {
    const reason = async (over: Partial<RunSummary>) => (await fix(reportOf([line(1)]), () => summaryOf([], over))).summary.outcomes[0]?.reason;
    expect(await reason({ aborted: "SIGTERM" })).toBe("stopped by SIGTERM");
    expect(await reason({ limitHit: "tokens" })).toBe("the run-wide token ceiling was reached");
    expect(await reason({ limitHit: "minutes" })).toBe("the run-wide time ceiling was reached");
  });

  it("reports no test kept when the run took them all out again", async () => {
    const { summary } = await fix(reportOf([line(1)]), () => {
      throw new RunFailed("combined accepted specs failed on run 1 of 3:\nboom", summaryOf([candidate("accepted", [1], {}, [1])]));
    });
    expect(summary).toMatchObject({ tests: 0, written: [], outcomes: [{ status: "refused" }] });
    expect(uncoveredFixLines(summary)).toContain("every one was taken out and the missed bugs were not asked about:\n    combined accepted specs failed on run 1 of 3:\n    boom\n");
    await expect(fix(reportOf([line(1)]), () => { throw new Error("no lcov"); })).rejects.toThrow("no lcov");
  });

  it("says which tests are still in the checkout when the run breaks on an ordinary error", async () => {
    let status = "";
    const exec: UncoveredFixArgs["exec"] = (command, args) => git(status)(command, args);
    const crash = (): RunSummary => {
      status = ` M ${SPEC}\n`;
      throw new Error("the backend went away");
    };
    await expect(fix(reportOf([line(1)]), crash, { exec })).rejects.toThrow(
      `the backend went away\nThe tests kept before that are in the checkout, in ${SPEC}. Commit them, then run the same command again for the rest.`,
    );
    const stop = (): RunSummary => {
      status = ` M ${SPEC}\n`;
      throw new Stopped("SIGTERM");
    };
    status = "";
    await expect(fix(reportOf([line(1)]), stop, { exec })).rejects.toThrow(Stopped);
    await expect(fix(reportOf([line(1)]), () => { throw new Error("no lcov"); })).rejects.toThrow(/^no lcov$/);
  });

  it("refuses a dirty spec of either half before anything runs", async () => {
    const report = reportOf([line(1), line(1, NEW_SOURCE)], [GAP]);
    for (const spec of [SPEC, NEW_SPEC, "src/permit.test.ts"]) {
      await expect(fix(report, never, { exec: git(` M ${spec}\n`) })).rejects.toThrow(new GapsFixRefused(`uncommitted changes on ${spec}: commit or stash them and run the audit again`));
    }
    await expect(fix(report, () => summaryOf([]), { exec: git(" M src/receipt.test.ts\n") })).resolves.toBeDefined();
  });

  it("refuses a runner whose coverage is not proven, and runs nothing when no line is listed", async () => {
    await expect(fix(reportOf([line(1)]), never, { runner: { ...runner, unprovenCoverage: async () => "it is old." } })).rejects.toThrow(GapsFixRefused);
    const { summary } = await fix(reportOf([], [GAP]), never);
    expect(summary).toEqual({ outcomes: [], written: [], tests: 0 });
    expect(uncoveredFixLines(summary)).toBe("");
  });
});

describe("audit --gaps --changed-since --fix", () => {
  /** Stands in for `process`, so no test installs a real handler. */
  function fakeSignals(): { source: SignalSource; fire: (signal: NodeJS.Signals) => void } {
    const handlers = new Map<NodeJS.Signals, (signal: NodeJS.Signals) => void>();
    return { source: { on: (s, h) => handlers.set(s, h), off: (s) => handlers.delete(s) }, fire: (signal) => handlers.get(signal)?.(signal) };
  }
  const linesDone = (tests: number, over: Partial<UncoveredFixSummary> = {}): UncoveredFixSummary => ({
    outcomes: [tests > 0 ? { line: line(1), status: "covered", spec: SPEC } : { line: line(1), status: "refused", reason: "no" }],
    written: tests > 0 ? [SPEC] : [],
    tests,
    ...over,
  });
  const bugsDone = (status: "added" | "refused"): GapsFixSummary => ({
    journal: "/state/runs/g.json",
    outcomes: [{ gap: GAP, status, ...(status === "added" ? { spec: "src/permit.test.ts", case: "x" } : { reason: "no" }) }],
    written: [],
    asked: 1,
    calls: 1,
    undecided: 0,
    capped: false,
    tokens: 0,
  });

  async function command(found: GapsReport, lines: UncoveredFixSummary | Error, bugs: GapsFixSummary | undefined, over: Partial<AuditOpts> = {}, signal?: NodeJS.Signals) {
    const signals = fakeSignals();
    const ran: string[] = [];
    const out: string[] = [];
    const err: string[] = [];
    let passed: { lines?: UncoveredFixArgs; bugs?: GapsFixArgs } = {};
    const code = await auditCommand({
      config,
      repo: await checkout(),
      log,
      opts: { repo: "audit-gaps", limit: "0", deep: false, pr: false, minSavingsMs: "0", gaps: true, changedSince: "main", fix: true, maxFixes: "4", ...over },
      gaps: async () => {
        ran.push("list");
        return found;
      },
      linesFix: async (args) => {
        ran.push("lines");
        passed = { ...passed, lines: args };
        if (signal) signals.fire(signal);
        if (lines instanceof Error) throw lines;
        return lines;
      },
      gapsFix: async (args) => {
        ran.push("bugs");
        passed = { ...passed, bugs: args };
        if (!bugs) throw new Error("the bugs must not be asked about");
        return bugs;
      },
      out: (t) => out.push(t),
      err: (t) => err.push(t),
      abort: watchForAbort(signals.source),
    });
    return { code, ran, out: out.join(""), err: err.join(""), passed };
  }

  it("lists, writes tests for the lines, then for the bugs, under one pair of ceilings", async () => {
    const run = await command(reportOf([line(1)], [GAP]), linesDone(1), bugsDone("added"));
    expect(run.ran).toEqual(["list", "lines", "bugs"]);
    expect(run.passed.lines).toMatchObject({ maxFixes: 4, report: { changedSince: "main" } });
    expect(run.passed.bugs).toMatchObject({ maxFixes: 4, earlierSpecs: [SPEC] });
    expect(run.passed.bugs?.limits).toBe(run.passed.lines?.limits);
    expect(run.code).toBe(EXIT_OK);
    expect(run.out.indexOf("Changed lines no test ran:")).toBeLessThan(run.out.indexOf("added src/permit.ts:3"));
  });

  it("exits 0 when either half added a test, and 2 when neither did", async () => {
    const both = reportOf([line(1)], [GAP]);
    expect((await command(both, linesDone(1), bugsDone("refused"))).code).toBe(EXIT_OK);
    expect((await command(both, linesDone(0), bugsDone("added"))).code).toBe(EXIT_OK);
    expect((await command(both, linesDone(0), bugsDone("refused"))).code).toBe(EXIT_NONE_ACCEPTED);
  });

  it("asks about no bug when none was missed, and about nothing when both lists are empty", async () => {
    const linesOnly = await command(reportOf([line(1)]), linesDone(1), undefined);
    expect([linesOnly.code, linesOnly.ran]).toEqual([EXIT_OK, ["list", "lines"]]);
    const nothing = await command(reportOf([]), linesDone(0), undefined);
    expect([nothing.code, nothing.ran]).toEqual([EXIT_NONE_ACCEPTED, ["list"]]);
    const untrusted = await command({ ...reportOf([line(1)], [GAP]), edited: { path: SOURCE } }, linesDone(1), undefined);
    expect([untrusted.code, untrusted.ran]).toEqual([EXIT_ERROR, ["list"]]);
  });

  it("stops before the bugs on a refusal, on tests that fail together and on a signal", async () => {
    const both = reportOf([line(1)], [GAP]);
    const refused = await command(both, new GapsFixRefused("uncommitted changes on a.test.ts"), undefined);
    expect([refused.code, refused.err]).toEqual([EXIT_ERROR, "uncommitted changes on a.test.ts\n"]);
    const reverted = await command(both, linesDone(0, { reverted: "boom" }), undefined);
    expect([reverted.code, reverted.ran]).toEqual([EXIT_ERROR, ["list", "lines"]]);
    const stopped = await command(both, linesDone(1), undefined, {}, "SIGTERM");
    expect([stopped.code, stopped.ran]).toEqual([130, ["list", "lines"]]);
    expect(stopped.out).toContain("Stopped by SIGTERM before any missed bug was asked about. The tests added so far are in the checkout. Commit them, then run the same command again for the rest.\n");
  });

  it("reads a ref spelled as an option as a ref, so nothing is written and no test is asked for", async () => {
    const repo = await checkout();
    const ref = `--output=${join(repo.cwd, "stolen")}`;
    let fixed = false;
    const run = auditCommand({
      config,
      repo,
      log,
      opts: { repo: "audit-gaps", limit: "0", deep: false, pr: false, minSavingsMs: "0", gaps: true, changedSince: ref, fix: true },
      gaps: (args) => runGaps({ ...args, runner }),
      linesFix: async () => {
        fixed = true;
        return linesDone(0);
      },
      out: () => undefined,
      abort: watchForAbort(fakeSignals().source),
    });
    await expect(run).rejects.toThrow("git diff --unified=0 --output=");
    expect([fixed, existsSync(join(repo.cwd, "stolen"))]).toEqual([false, false]);
  });
});
