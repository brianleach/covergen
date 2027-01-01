import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig, stateDirFor, type Config } from "./config.js";
import { watchForAbort } from "./abort.js";
import { ceilingHit, createLimits, parseCeiling, type RunLimits } from "./limits.js";
import { createLogger } from "./logger.js";
import { journalPath, newJournal, readJournal, specFileHash, writeJournal, type RunJournal } from "./journal.js";
import { openDraftPrs, PrNotOpened, type CmdExec } from "./pr.js";
import { RunFailed } from "./pipeline.js";
import { openPrFromJournal, reportLines, runFields, sweepAll, writeReport, type SweepAllArgs } from "./sweep.js";
import type { Candidate, RepoConfig, RunSummary } from "./types.js";

const log = createLogger({ level: "silent" });

const made: string[] = [];
afterEach(async () => {
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** Three repos on disk, one of them marked `sweep: false`. */
async function workspace(): Promise<Config> {
  const tmp = await mkdtemp(join(tmpdir(), "covergen-sweep-test-"));
  made.push(tmp);
  for (const name of ["r1", "r2", "r3"]) {
    await mkdir(join(tmp, name, "src"), { recursive: true });
    await writeFile(join(tmp, name, "src", "a.ts"), "export const a = 1;\n", "utf8");
  }
  const yaml = [
    "repos:",
    ...["r1", "r2", "r3"].flatMap((name) => [
      `  - name: ${name}`,
      `    root: ./${name}`,
      "    runner: vitest",
      '    sources: ["src/**/*.ts"]',
      ...(name === "r3" ? ["    sweep: false"] : []),
    ]),
  ].join("\n");
  const path = join(tmp, "covergen.yaml");
  await writeFile(path, `${yaml}\n`, "utf8");
  return loadConfig(path);
}

function summaryFor(repo: string, accepted: number): RunSummary {
  const segment = { path: "src/a.ts", startLine: 1, endLine: 2, uncoveredLines: [1], text: "1| a", symbol: "a" };
  const candidates = Array.from({ length: accepted + 1 }, (_, i) => ({
    specPath: `src/a${i}.test.ts`,
    status: i < accepted ? "accepted" : "test_failed",
    segment,
    code: 'it("adds", () => { expect(add(1, 2)).toBe(3); });',
    delta: { path: "src/a.ts", newlyCovered: [1], lost: [], before: { covered: 0, total: 2 }, after: { covered: 1, total: 2 } },
    mutation: { tried: 4, killed: 3, survivors: [] },
  })) as unknown as Candidate[];
  return {
    repo,
    targets: ["src/a.ts"],
    candidates,
    accepted: candidates.filter((c) => c.status === "accepted"),
    tokens: { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0 },
    durationMs: 10,
  };
}

/** The reasons `rejectionSummary` was gated into, as the report counts them. */
const REASONS = { no_coverage_gain: 3, test_failed: 2, weak_assertions: 1 };

/** One finished run that accepted nothing and holds three different rejection reasons. */
function rejectionSummary(): RunSummary {
  const base = summaryFor("r1", 0);
  const first = base.candidates[0] as Candidate;
  const statuses = Object.entries(REASONS).flatMap(([status, count]) => Array.from({ length: count }, () => status));
  return {
    ...base,
    candidates: statuses.map((status, i) => ({ ...first, specPath: `src/a${i}.test.ts`, status }) as Candidate),
    accepted: [],
  };
}

function args(config: Config, over: Partial<SweepAllArgs> = {}): SweepAllArgs {
  return {
    config,
    log,
    order: "glob",
    limit: 5,
    dryRun: false,
    pr: false,
    limits: createLimits({}),
    runOne: vi.fn(async (a) => summaryFor(a.repo.name, 1)) as unknown as SweepAllArgs["runOne"],
    openPr: vi.fn(async () => ["https://github.com/example/repo/pull/1"]) as unknown as typeof openDraftPrs,
    dirty: vi.fn(async () => []),
    ...over,
  };
}

describe("limits", () => {
  it("stops on tokens, on the deadline, and stays stopped", () => {
    const limits: RunLimits = { maxTokens: 100, spent: 60 };
    expect(ceilingHit(limits, 20)).toBeUndefined();
    expect(ceilingHit(limits, 40)).toBe("tokens");
    expect(ceilingHit({ maxTokens: 0, spent: 0, deadlineAt: 500 }, 0, 600)).toBe("minutes");
    expect(ceilingHit({ maxTokens: 0, spent: 0, hit: "minutes" })).toBe("minutes");
    expect(ceilingHit(undefined)).toBeUndefined();
  });

  it("treats a bad ceiling as a misconfiguration, not a zero", () => {
    expect(parseCeiling(undefined, "--max-tokens", 7)).toBe(7);
    expect(parseCeiling("0", "--max-tokens", 7)).toBe(0);
    expect(() => parseCeiling("lots", "--max-tokens", 7)).toThrow(/non-negative whole number/);
    expect(() => parseCeiling("-1", "--max-minutes", 7)).toThrow(/non-negative whole number/);
  });
});

describe("sweepAll", () => {
  it("runs each repo in config order and skips sweep: false", async () => {
    const config = await workspace();
    const a = args(config);
    const report = await sweepAll(a);
    expect(report.repos.map((r) => [r.repo, r.status])).toEqual([
      ["r1", "ran"],
      ["r2", "ran"],
      ["r3", "skipped"],
    ]);
    expect(report.repos[2]?.reason).toMatch(/sweep: false/);
    expect(a.runOne).toHaveBeenCalledTimes(2);
    expect(report.tokens).toBe(3000);
    expect(report.repos[0]?.rejected).toEqual({ test_failed: 1 });
  });

  it("carries each repo's scoped coverage into the report and the printed lines", async () => {
    const config = await workspace();
    const coverage = {
      before: { sources: { covered: 3, total: 5, pct: 60, files: 2 }, all: { covered: 5, total: 17, pct: 29.41, files: 6 } },
      after: { sources: { covered: 4, total: 5, pct: 80, files: 2 }, all: { covered: 6, total: 17, pct: 35.29, files: 6 } },
    };
    const runOne = vi.fn(async (a: { repo: { name: string } }) => ({ ...summaryFor(a.repo.name, 1), coverage }));
    const report = await sweepAll(args(config, { runOne: runOne as unknown as SweepAllArgs["runOne"] }));
    expect(report.repos[0]?.coverage).toEqual(coverage);
    // A repo that never ran has no figure to report rather than a zero.
    expect(report.repos[2]?.coverage).toBeUndefined();
    expect(reportLines(report)).toContain(
      "Line coverage over the repo's sources: 60.0% before, 80.0% after (whole package 29.4% before, 35.3% after).",
    );
  });

  it("keeps going when one repo throws", async () => {
    const config = await workspace();
    const runOne = vi.fn(async (a: { repo: { name: string } }) => {
      if (a.repo.name === "r1") throw new Error("baseline run produced no lcov");
      return summaryFor(a.repo.name, 1);
    });
    const report = await sweepAll(args(config, { runOne: runOne as unknown as SweepAllArgs["runOne"] }));
    expect(report.repos[0]).toMatchObject({ status: "failed", reason: expect.stringMatching(/no lcov/) });
    expect(report.repos[1]).toMatchObject({ status: "ran", accepted: 1 });
  });

  it("opens one draft PR per repo that accepted a test", async () => {
    const config = await workspace();
    const a = args(config, { pr: true });
    const report = await sweepAll(a);
    expect(report.repos[0]?.prUrl).toBe("https://github.com/example/repo/pull/1");
    expect(a.openPr).toHaveBeenCalledTimes(2);
    expect(vi.mocked(a.openPr!).mock.calls[0]?.[0]).toMatchObject({ files: ["src/a0.test.ts"], maxLines: 600 });
    expect(report.repos[0]?.prUrls).toEqual(["https://github.com/example/repo/pull/1"]);
    expect(reportLines(report)).toContain("https://github.com/example/repo/pull/1");
  });

  it("records every part PR when one repo's output was split", async () => {
    const config = await workspace();
    const urls = ["https://example.test/pr/1", "https://example.test/pr/2"];
    const openPr = vi.fn(async () => urls) as unknown as typeof openDraftPrs;
    const a = args(config, { pr: true, prMaxLines: 200, openPr });
    const report = await sweepAll(a);
    expect(vi.mocked(a.openPr!).mock.calls[0]?.[0]).toMatchObject({ maxLines: 200 });
    expect(report.repos[0]).toMatchObject({ prUrl: urls[0], prUrls: urls });
    expect(reportLines(report)).toContain(`${urls[0]}, ${urls[1]}`);
  });

  it("records the re-verification of every part PR, and nothing when there was none", async () => {
    const config = await workspace();
    let parts = 0;
    const openPr = vi.fn(async (a: Parameters<typeof openDraftPrs>[0]) => {
      parts += 1;
      if (parts === 1) {
        a.reverify?.results.push({ base: "abc1234", failed: [] });
        a.reverify?.results.push({ base: "abc1234", failed: [{ spec: "src/a0.test.ts", line: "expected 1" }] });
      }
      return ["https://example.test/pr/1"];
    }) as unknown as typeof openDraftPrs;
    const report = await sweepAll(args(config, { pr: true, openPr }));
    expect(vi.mocked(openPr).mock.calls[0]?.[0].reverify).toMatchObject({ maxCommits: 200 });
    expect(report.repos[0]?.reverify).toEqual({ base: "abc1234", failed: [{ spec: "src/a0.test.ts", line: "expected 1" }] });
    expect(report.repos[1]?.reverify).toBeUndefined();
  });

  it("refuses to touch a dirty checkout and never runs it", async () => {
    const config = await workspace();
    const a = args(config, { pr: true, dirty: vi.fn(async (root: string) => (root.endsWith("r1") ? ["src/a.ts"] : [])) });
    const report = await sweepAll(a);
    expect(report.repos[0]).toMatchObject({ status: "skipped", reason: expect.stringMatching(/dirty/) });
    expect(a.runOne).toHaveBeenCalledTimes(1);
    expect(a.openPr).toHaveBeenCalledTimes(1);
  });

  it("names the journal to open when what makes the checkout dirty is an earlier run nobody opened", async () => {
    const config = await workspace();
    const r1 = config.repos[0] as RepoConfig;
    const save = async (id: string, spec: string, over: Partial<RunJournal> = {}) => {
      const path = journalPath(stateDirFor(config, r1), id);
      const accepted = [{ spec, hash: "h", specHash: await specFileHash(r1.cwd, spec), source: "src/a.ts", newlyCovered: 1 }];
      await writeJournal(path, { ...newJournal("r1", id), status: "finished", accepted, ...over });
      return path;
    };
    const skipped = async (dirty: string[]) =>
      (await sweepAll(args({ ...config, repos: [r1] }, { pr: true, dirty: vi.fn(async () => dirty) }))).repos[0];
    await writeFile(join(r1.cwd, "src", "a.test.ts"), "// a\n");
    await writeFile(join(r1.cwd, "src", "b.test.ts"), "// b\n");
    const older = await save("1", "src/a.test.ts");
    const newer = await save("2", "src/a.test.ts");
    await save("3", "src/a.test.ts", { status: "running" });
    await save("4", "src/a.test.ts", { opened: ["src/a.test.ts"] });
    await save("5", "src/a.test.ts", { repo: "other" });
    await save("6", "src/b.test.ts");
    await writeFile(join(stateDirFor(config, r1), "runs", "7.json"), "{");

    const named = { status: "skipped", unopened: true, journal: newer, reason: "checkout is dirty (src/a.test.ts), with tests of an earlier run that are in no pull request yet" };
    expect(await skipped(["src/a.test.ts"])).toMatchObject(named);
    expect(await skipped(["src/"])).toMatchObject({ journal: expect.stringMatching(/6\.json$/) });
    await rm(newer);
    expect(await skipped(["src/a.test.ts", "notes.txt"])).toMatchObject({ journal: older });
    const audit = await save("8", "src/a.test.ts", { kind: "audit", accepted: [], specHashes: { "src/a.test.ts": await specFileHash(r1.cwd, "src/a.test.ts") as string } });
    expect(await skipped(["src/a.test.ts"])).toMatchObject({ journal: audit });
    // pr --from refuses the journal of a --changed-since run, so it is not offered.
    await save("9", "src/a.test.ts", { changedSince: "main" });
    expect(await skipped(["src/a.test.ts"])).toMatchObject({ journal: audit });
    // Edited since, so pr --from would refuse it.
    await writeFile(join(r1.cwd, "src", "a.test.ts"), "// edited\n");
    const plain = await skipped(["src/a.test.ts"]);
    expect(plain).toMatchObject({ reason: "checkout is dirty (src/a.test.ts), commit or stash before an unattended run" });
    expect(plain?.journal).toBeUndefined();
  });

  it("says --pr did nothing on a dry run, because a dry run writes no files", async () => {
    const config = await workspace();
    const a = args(config, { pr: true, dryRun: true });
    const report = await sweepAll(a);
    expect(report.repos[0]).toMatchObject({ status: "ran", accepted: 1 });
    expect(report.repos[0]?.prUrl).toBeUndefined();
    expect(report.repos[0]?.reason).toMatch(/--dry-run writes no files/);
    expect(a.openPr).not.toHaveBeenCalled();
    expect(a.dirty).not.toHaveBeenCalled();
  });

  it("stops at the run-wide token ceiling and reports it", async () => {
    const config = await workspace();
    const limits = createLimits({ maxTokens: 1000 });
    // Stand in for the pipeline, which charges the run-wide budget as it goes.
    const runOne = vi.fn(async (a: { repo: { name: string }; limits?: RunLimits }) => {
      if (a.limits) a.limits.spent += 1500;
      return summaryFor(a.repo.name, 1);
    });
    const report = await sweepAll(args(config, { limits, runOne: runOne as unknown as SweepAllArgs["runOne"] }));
    expect(runOne).toHaveBeenCalledTimes(1);
    expect(report.repos[1]).toMatchObject({ status: "skipped", reason: "run-wide tokens ceiling reached" });
    expect(report.ceilingHit).toBe("tokens");
    expect(reportLines(report)).toMatch(/Stopped early: the run-wide token ceiling/);
  });

  it("stops the sweep when a run is aborted, and carries its journal into the report", async () => {
    const config = await workspace();
    const runOne = vi.fn(async (a: { repo: { name: string } }) => ({
      ...summaryFor(a.repo.name, 1),
      aborted: "SIGTERM",
      journal: "/repo/.covergen/runs/20260910T000000Z-abc123.json",
    }));
    const report = await sweepAll(args(config, { pr: true, runOne: runOne as unknown as SweepAllArgs["runOne"] }));
    expect(runOne).toHaveBeenCalledTimes(1);
    expect(report.abortedBy).toBe("SIGTERM");
    expect(report.repos).toHaveLength(1);
    // The PR still opens: the accepted specs are on disk and the run paid for them.
    expect(report.repos[0]).toMatchObject({
      repo: "r1",
      aborted: "SIGTERM",
      journal: "/repo/.covergen/runs/20260910T000000Z-abc123.json",
      prUrl: "https://github.com/example/repo/pull/1",
    });
  });

  it.each([
    ["while the draft PR is opened", 1],
    ["in a repo that then fails", 0],
  ])("goes on to no other repo after a signal %s", async (_when, opened) => {
    const config = await workspace();
    let handler: ((signal: NodeJS.Signals) => void) | undefined;
    const abort = watchForAbort({ on: (_signal, h) => (handler = h), off: () => undefined });
    const runOne = vi.fn(async (a: { repo: { name: string } }) => {
      if (opened) return summaryFor(a.repo.name, 1);
      if (!abort.aborted()) handler?.("SIGINT");
      throw new Error("the runner is gone");
    });
    const openPr = vi.fn(async () => {
      if (!abort.aborted()) handler?.("SIGINT");
      return ["https://github.com/example/repo/pull/1"];
    });
    const report = await sweepAll(args(config, { pr: true, abort, runOne: runOne as unknown as SweepAllArgs["runOne"], openPr: openPr as unknown as typeof openDraftPrs }));
    expect(runOne).toHaveBeenCalledTimes(1);
    expect(openPr).toHaveBeenCalledTimes(opened);
    expect(report).toMatchObject({ abortedBy: "SIGINT", repos: [{ repo: "r1", status: opened ? "ran" : "failed" }] });
  });

  it("reports a signal that lands while the last repo's PR is opened", async () => {
    const config = await workspace();
    let handler: ((signal: NodeJS.Signals) => void) | undefined;
    const abort = watchForAbort({ on: (_signal, h) => (handler = h), off: () => undefined });
    const openPr = (async () => (handler?.("SIGINT"), ["u"])) as unknown as typeof openDraftPrs;
    const report = await sweepAll(args({ ...config, repos: config.repos.slice(0, 1) }, { pr: true, abort, openPr }));
    expect(report).toMatchObject({ abortedBy: "SIGINT", repos: [{ repo: "r1", status: "ran", prUrl: "u" }] });
  });

  it("names the journal that opens the PR later when one part of it did not open", async () => {
    const config = await workspace();
    const r1 = config.repos[0] as RepoConfig;
    const path = journalPath(stateDirFor(config, r1), "j");
    await writeJournal(path, { ...newJournal("r1", "j"), opened: ["src/before.test.ts"] });
    const openPr = vi.fn(async (a: Parameters<typeof openDraftPrs>[0]) => {
      if (a.repo.name !== "r1") return ["https://example.test/pr/2"];
      throw Object.assign(new PrNotOpened("git push failed", "Nothing was pushed."), { urls: ["https://example.test/pr/1"], opened: ["src/a0.test.ts"] });
    });
    const runOne = vi.fn(async (a: { repo: { name: string } }) => ({ ...summaryFor(a.repo.name, 2), journal: path }));
    const report = await sweepAll(args(config, { pr: true, openPr: openPr as unknown as typeof openDraftPrs, runOne: runOne as unknown as SweepAllArgs["runOne"] }));
    expect(openPr.mock.calls[0]?.[0]).toMatchObject({ finishOnSignal: true, abort: { aborted: expect.any(Function) } });
    expect(report.repos[0]).toMatchObject({ status: "failed", unopened: true, journal: path, reason: "git push failed. Nothing was pushed.", prUrls: ["https://example.test/pr/1"] });
    expect(report.repos[1]).toMatchObject({ status: "ran", prUrl: "https://example.test/pr/2" });
    expect((await readJournal(path)).opened).toEqual(["src/before.test.ts", "src/a0.test.ts"]);
  });

  it("runs nothing in a repo when the signal lands while its targets are ordered", async () => {
    const config = await workspace();
    let handler: ((signal: NodeJS.Signals) => void) | undefined;
    const abort = watchForAbort({ on: (_signal, h) => (handler = h), off: () => undefined });
    // Two files, so there is an order to find, which starts with a suite run.
    await writeFile(join(config.repos[0]?.cwd ?? "", "src", "b.ts"), "export const b = 1;\n");
    const a = args(config, { abort, order: "gap", pr: true, dirty: async () => (handler?.("SIGHUP"), []) });
    const report = await sweepAll(a);
    expect(a.runOne).not.toHaveBeenCalled();
    expect(report).toMatchObject({ abortedBy: "SIGHUP", repos: [{ repo: "r1", status: "skipped", reason: "stopped by SIGHUP" }] });
  });

  it("writes a JSON report with a row per repo", async () => {
    const config = await workspace();
    const report = await sweepAll(args(config));
    const path = join(await mkdtemp(join(tmpdir(), "covergen-report-")), "nested", "run.json");
    await writeReport(path, report);
    const parsed = JSON.parse(await readFile(path, "utf8")) as typeof report;
    expect(parsed.repos).toHaveLength(3);
    expect(parsed.repos[0]).toMatchObject({ repo: "r1", status: "ran", targetsAttempted: 1, accepted: 1, tokens: 1500 });
    expect(Date.parse(parsed.startedAt)).toBeLessThanOrEqual(Date.parse(parsed.endedAt));
    expect(parsed.dryRun).toBe(false);
  });

  it("carries the mutation score and a quality line per accepted spec", async () => {
    const config = await workspace();
    const report = await sweepAll(args(config));

    // Two repos ran with one accepted test each, 3 of 4 planted bugs caught apiece.
    expect(report.mutation).toEqual({ killed: 6, tried: 8, score: 0.75 });
    expect(report.repos[0]?.mutation).toEqual({ killed: 3, tried: 4, score: 0.75 });
    expect(report.repos[0]?.acceptedSpecs).toEqual([
      {
        spec: "src/a0.test.ts",
        symbol: "a",
        newlyCovered: 1,
        mutantsKilled: 3,
        mutantsTried: 4,
        assertions: ["toBe"],
      },
    ]);
    // A repo that never ran reports an empty score rather than a missing field.
    expect(report.repos[2]?.mutation).toEqual({ killed: 0, tried: 0, score: null });
    expect(reportLines(report)).toContain("planted bugs caught 6/8 (75%)");
  });

  it("counts rejected candidates by status, including the assertion verdicts", async () => {
    const config = await workspace();
    const summary = summaryFor("r1", 1);
    (summary.candidates[1] as { status: string }).status = "declaration_snapshot";
    const report = await sweepAll(args(config, { runOne: vi.fn(async () => summary) }));
    expect(report.repos[0]?.rejected).toEqual({ declaration_snapshot: 1 });
  });

  it("reports the same reasons for one repo swept alone as for every repo at once", async () => {
    const config = await workspace();
    const summary = rejectionSummary();
    const report = await sweepAll(args(config, { runOne: vi.fn(async () => summary) as unknown as SweepAllArgs["runOne"] }));
    expect(report.repos[0]?.rejected).toEqual(REASONS);
    // `sweep --repo` writes its one row through runFields rather than through the
    // loop above, so the two entry points are held to the same counts here.
    expect(runFields(summary).rejected).toEqual(REASONS);
  });

  it("keeps the reasons on a repo whose run gated its candidates and then failed", async () => {
    const config = await workspace();
    const failing = vi.fn(async () => {
      throw new RunFailed("combined accepted specs failed on run 1 of 3", rejectionSummary());
    });
    const report = await sweepAll(args(config, { runOne: failing as unknown as SweepAllArgs["runOne"] }));
    expect(report.repos[0]).toMatchObject({ status: "failed", accepted: 0, rejected: REASONS });
  });

  it("reports the spend of a repo whose run gated its candidates and then failed", async () => {
    const config = await workspace();
    const gated = { ...rejectionSummary(), targets: ["src/a.ts", "src/b.ts"] };
    const failing = vi.fn(async () => {
      throw new RunFailed("combined accepted specs failed on run 1 of 3", gated);
    });
    const report = await sweepAll(args(config, { runOne: failing as unknown as SweepAllArgs["runOne"] }));
    // Two repos swept (r3 is sweep: false), both failing after 1,500 tokens each.
    expect(report.repos[0]).toMatchObject({ status: "failed", targetsAttempted: 2, tokens: 1500 });
    expect(report.tokens).toBe(3000);
    expect(reportLines(report)).toContain(
      "failed  r1: 0/2 accepted, 1,500 tokens, combined accepted specs failed on run 1 of 3",
    );
  });
});

  it("ranks before capping, keeps only changed source files, and rejects an unknown order", async () => {
    const config = await workspace();
    const repo = config.repos[0]!;
    for (const name of ["b", "c"]) {
      await writeFile(join(repo.root, "src", `${name}.ts`), `export const ${name} = 1;\n`, "utf8");
    }
    const byValue = vi.fn(async ({ targets }: { targets: string[] }) => [...targets].reverse());
    vi.doMock("./pipeline.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./pipeline.js")>()),
      orderTargetsByValue: byValue,
      orderTargetsByGap: vi.fn(async ({ targets }: { targets: string[] }) => targets),
    }));
    vi.doMock("./git.js", async (importOriginal) => ({
      ...(await importOriginal<typeof import("./git.js")>()),
      changedFiles: vi.fn(async () => ["src/a.ts", "README.md"]),
    }));
    vi.resetModules();
    const info = vi.spyOn(log, "info");
    try {
      const { sweepTargets } = await import("./sweep.js");
      const base = { config, repo, log, order: "value", limit: 2 };

      const capped = await sweepTargets(base);
      const ranked = [...byValue.mock.calls[0]![0].targets].reverse();
      expect(ranked).toHaveLength(3);
      expect(capped).toEqual(ranked.slice(0, 2));
      expect(info).toHaveBeenCalledWith(expect.objectContaining({ matched: 3, limit: 2 }), expect.any(String));

      const all = await sweepTargets({ ...base, order: "glob", limit: 5 });
      const changed = await sweepTargets({ ...base, order: "glob", changedSince: "main" });
      expect(changed).toHaveLength(1);
      expect(changed).toEqual(all.filter((t) => t.endsWith("a.ts")));

      // An empty ref is handed to git to refuse, not read as "no ref", which would take the whole repo.
      expect(await sweepTargets({ ...base, order: "glob", changedSince: "" })).toEqual(changed);

      await expect(sweepTargets({ ...base, order: "random" })).rejects.toThrow(/Unknown --order "random"/);
    } finally {
      info.mockRestore();
      vi.doUnmock("./pipeline.js");
      vi.doUnmock("./git.js");
      vi.resetModules();
    }
  });

  it("skips a repo whose sources match no files and never runs it", async () => {
    const config = await workspace();
    (config.repos[0] as unknown as { sources: string[] }).sources = ["lib/**/*.ts"];
    const a = args(config);
    const report = await sweepAll(a);
    expect(report.repos[0]).toMatchObject({
      repo: "r1",
      status: "skipped",
      reason: "no source files matched",
      targetsAttempted: 0,
      tokens: 0,
    });
    expect(report.repos[1]).toMatchObject({ repo: "r2", status: "ran" });
    expect(a.runOne).toHaveBeenCalledTimes(1);
  });

describe("the base a sweep runs on", () => {
  it("records the base for each repo and hands it to the run and the PR", async () => {
    const config = await workspace();
    const a = args(config, { pr: true });
    const report = await sweepAll(a);

    // The fixture repos are directories, not checkouts, which is the case that
    // must report a reason rather than take the sweep down with it.
    expect(report.repos[0]).toMatchObject({ repo: "r1", status: "ran", baseSha: "", baseRefresh: "no commit to refresh from" });
    expect(a.runOne).toHaveBeenCalledWith(expect.objectContaining({ baseSha: "" }));
    expect(a.openPr).toHaveBeenCalledWith(expect.objectContaining({ baseSha: "" }));
  });
});

describe("open covergen PRs", () => {
  it("leaves a repo whose targets an open covergen PR already writes to that PR", async () => {
    const config = await workspace();
    const cover = {
      paths: new Set(["src/a.test.ts"]),
      prs: [{ number: 11, url: "https://github.com/example/repo/pull/11", branch: "covergen/20260914-aaa" }],
    };
    const a = args(config, { pr: true, cover });
    const report = await sweepAll(a);

    expect(report.repos[0]).toMatchObject({
      repo: "r1",
      status: "skipped",
      openPrBacklog: 1,
      reason: "open_pr_backlog: 1 target already written by an open covergen PR",
    });
    expect(a.runOne).not.toHaveBeenCalled();
    expect(reportLines(report)).toContain("r1: 1 target left to an open covergen PR");
  });
});

describe("openPrFromJournal", () => {
  const SPECS = ["src/a.test.ts", "src/b.test.ts"];

  /** A checkout holding the two specs a killed run left, and the journal naming them. */
  async function killedRun(): Promise<{ config: Config; repo: RepoConfig; journal: RunJournal; calls: string[][] }> {
    const config = await workspace();
    const repo = config.repos[0] as RepoConfig;
    for (const spec of SPECS) await writeFile(join(repo.cwd, spec), `it("${spec}", () => {});\n`, "utf8");
    const journal: RunJournal = {
      ...newJournal(repo.name, "20260921T000000Z-abcdef"),
      status: "aborted",
      reason: "SIGINT",
      baseSha: "0".repeat(40),
      tokens: 4200,
      accepted: await Promise.all(
        SPECS.map(async (spec) => ({
          spec,
          hash: `hash-of-${spec}`,
          specHash: (await specFileHash(repo.cwd, spec)) as string,
          source: "src/a.ts",
          newlyCovered: 3,
        })),
      ),
    };
    return { config, repo, journal, calls: [] };
  }

  /** Stands in for git and for `gh`, which would otherwise need a remote and a login. */
  function fakeExec(calls: string[][]): CmdExec {
    let on = "main";
    return async (command, args) => {
      calls.push([command, ...args]);
      if (args[0] === "checkout") on = args[1] === "-b" ? (args[2] ?? "") : (args[1] ?? "");
      if (command === "gh") return { stdout: "https://github.com/example/repo/pull/7\n", stderr: "", exitCode: 0 };
      if (args[0] === "symbolic-ref") return { stdout: "refs/remotes/origin/main\n", stderr: "", exitCode: 0 };
      if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return { stdout: `${on}\n`, stderr: "", exitCode: 0 };
      // One commit for every question, so the branch holds covergen's commit on the base it was cut from.
      if (args[0] === "rev-parse") return { stdout: "1234567\n", stderr: "", exitCode: 0 };
      if (args[0] === "commit") return { stdout: "[branch 1234567] title\n", stderr: "", exitCode: 0 };
      return { stdout: "", stderr: "", exitCode: 0 };
    };
  }

  it("opens one draft PR committing exactly the specs the journal named", async () => {
    const { config, repo, journal, calls } = await killedRun();
    const urls = await openPrFromJournal({
      config,
      repo,
      journal,
      log,
      openPr: (a) => openDraftPrs({ ...a, exec: fakeExec(calls) }),
    });

    expect(urls).toEqual(["https://github.com/example/repo/pull/7"]);
    const added = calls.find((c) => c[0] === "git" && c[1] === "add");
    expect(added?.slice(3)).toEqual(SPECS);
    const created = calls.find((c) => c[0] === "gh") ?? [];
    expect(created).toContain("--draft");
    expect(created[created.indexOf("--title") + 1]).toBe("covergen: 2 tests accepted in r1");
  });

  it("opens nothing once a signal has arrived, and names the journal", async () => {
    const { config, repo, journal } = await killedRun();
    let handler: ((signal: NodeJS.Signals) => void) | undefined;
    const abort = watchForAbort({ on: (_signal, h) => (handler = h), off: () => undefined });
    handler?.("SIGTERM");
    const openPr = vi.fn();
    const err = await openPrFromJournal({ config, repo, journal, log, abort, openPr }).catch((e: unknown) => e);
    expect(openPr).not.toHaveBeenCalled();
    expect(err).toBeInstanceOf(PrNotOpened);
    expect(err).toMatchObject({ message: "stopped by SIGTERM. Nothing was pushed, and no pull request was opened.", journal: journalPath(stateDirFor(config, repo), journal.id) });
  });

  it("opens only what an earlier attempt did not", async () => {
    const { config, repo, journal } = await killedRun();
    await rm(join(repo.cwd, SPECS[0] as string));
    const openPr = vi.fn(async (_args: Parameters<typeof openDraftPrs>[0]) => ["u"]);
    await openPrFromJournal({ config, repo, journal: { ...journal, opened: [SPECS[0] as string] }, log, openPr });
    expect(openPr.mock.calls[0]?.[0]).toMatchObject({ files: [SPECS[1]], title: "covergen: 1 test accepted in r1" });
  });

  it("refuses a journal whose spec changed since the run wrote it", async () => {
    const { config, repo, journal, calls } = await killedRun();
    await writeFile(join(repo.cwd, "src", "b.test.ts"), 'it("edited by hand", () => {});\n', "utf8");

    await expect(
      openPrFromJournal({ config, repo, journal, log, openPr: (a) => openDraftPrs({ ...a, exec: fakeExec(calls) }) }),
    ).rejects.toThrow(/src\/b\.test\.ts has changed since the run wrote it/);
    expect(calls).toEqual([]);
  });

  it("names the specs an older journal recorded no hash for, and still opens the PR", async () => {
    const { config, repo, journal, calls } = await killedRun();
    const older = { ...journal, accepted: journal.accepted.map((e) => (e.spec === SPECS[1] ? { ...e, specHash: undefined } : e)) };
    const warn = vi.fn();
    const spyLog = { ...log, warn, info: vi.fn() } as unknown as typeof log;

    const urls = await openPrFromJournal({
      config,
      repo,
      journal: older,
      log: spyLog,
      openPr: (a) => openDraftPrs({ ...a, exec: fakeExec(calls) }),
    });

    expect(urls).toEqual(["https://github.com/example/repo/pull/7"]);
    expect(warn).toHaveBeenCalledTimes(1);
    const [fields, message] = warn.mock.calls[0] as [{ specs: string[] }, string];
    expect(fields.specs).toEqual(["src/b.test.ts"]);
    expect(message).toMatch(/no hash for src\/b\.test\.ts, so only their existence was checked/);
  });
});
