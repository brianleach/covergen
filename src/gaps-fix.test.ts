/**
 * `audit --gaps --fix` with a fake runner and a fake generator over a temp copy
 * of fixtures/audit-gaps. The runner answers from what is on disk, so a planted
 * bug and an added case are both seen. The real vitest run with a replayed reply
 * is in gaps-demo.test.ts.
 */

import { readFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { EXIT_ABORTED, watchForAbort, type SignalSource } from "./abort.js";
import { auditCommand, EXIT_ERROR, EXIT_NONE_ACCEPTED, EXIT_OK, type AuditOpts } from "./cli.js";
import { findRepo, loadConfig } from "./config.js";
import type { Gap, GapsReport } from "./gaps.js";
import { buildGapBlocks, gapLine, GapsFixFailed, GapsFixRefused, gapsFixLines, runGapsFix, type GapsFixArgs, type GapsFixSummary } from "./gaps-fix.js";
import type { GitExecResult } from "./git.js";
import { createLimits } from "./limits.js";
import { createLogger } from "./logger.js";
import { lineFingerprint, mutantsById } from "./replant.js";
import { casesIn, jsCases } from "./runners/cases.js";
import { rulesText } from "./rules.js";
import type { RepoConfig, RunOptions, RunResult, Runner } from "./types.js";

const log = createLogger({ level: "silent" });
const FIXTURES = resolve(import.meta.dirname, "..", "fixtures");
const config = loadConfig(join(FIXTURES, "covergen.fixtures.yaml"));
const SOURCE = "src/parking.ts";
const SPEC = "src/parking.test.ts";
const CLEAN = readFileSync(join(FIXTURES, "audit-gaps", SOURCE), "utf8");
const SPEC_TEXT = readFileSync(join(FIXTURES, "audit-gaps", SPEC), "utf8");
const NUMERIC = `${SOURCE}#m5-numeric`;
const RELATIONAL = `${SOURCE}#m5-relational`;

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function checkout(): Promise<RepoConfig> {
  const dir = await mkdtemp(join(tmpdir(), "covergen-gaps-fix-"));
  dirs.push(dir);
  await cp(join(FIXTURES, "audit-gaps"), dir, { recursive: true });
  return { ...findRepo(config, "audit-gaps"), root: dir, cwd: dir };
}

const result = (over: Partial<RunResult> = {}): RunResult => ({ ok: true, exitCode: 0, stdout: "", stderr: "", durationMs: 10, ...over });
const FAILED: Partial<RunResult> = { ok: false, exitCode: 1, stderr: "AssertionError: expected 21 to be 20" };

interface Call extends RunOptions {
  /** The source as this run found it. */
  source: string;
}

/**
 * A suite that covers every line. A case run alone fails when a bug is planted
 * and `catches` says that case sees it.
 */
function suite(repo: RepoConfig, catches: (name: string, source: string) => boolean = () => true, over: Partial<Runner> = {}): { runner: Runner; calls: Call[] } {
  const calls: Call[] = [];
  const runner: Runner = {
    name: "vitest",
    preflight: async () => undefined,
    listCases: (r, spec) => casesIn(r, spec, jsCases),
    run: async (_repo, opts) => {
      const source = await readFile(join(repo.cwd, SOURCE), "utf8");
      calls.push({ ...opts, source });
      if (opts.coverage) {
        const dir = join(repo.cwd, "coverage");
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "lcov.info"), [`SF:${SOURCE}`, ...[2, 3, 4, 5, 6, 7].map((n) => `DA:${n},1`), "end_of_record", ""].join("\n"), "utf8");
        return result({ lcovPath: join(dir, "lcov.info") });
      }
      // The suite missed these bugs, so the fixture's own cases pass with one planted.
      const name = opts.caseFilter ?? "";
      return result(source !== CLEAN && name.startsWith("added") && catches(name, source) ? FAILED : {});
    },
    specPathFor: (_repo, rel) => rel,
    ...over,
  };
  return { runner, calls };
}

/** Replies with one case per call, named `added 1`, `added 2`, and so on. */
function generator(reply?: (n: number, message: string) => string, tokensPerCall = 0) {
  const asked: { message: string; system?: { stable: string; semiStable: string } }[] = [];
  const gen = {
    asked,
    continueChat: async (_history: unknown[], message: string, system?: { stable: string; semiStable: string }) => {
      asked.push({ message, system });
      const n = asked.length;
      return reply ? reply(n, message) : `\`\`\`ts\n${caseCode(n)}\n\`\`\``;
    },
    usage: () => ({ input: asked.length * tokensPerCall, output: 0, cacheRead: 0, cacheWrite: 0 }),
  };
  return gen;
}

const caseCode = (n: number): string => `it("added ${n}", () => {\n  expect(parkingFee(7)).toBe(20);\n});`;

async function gapOf(repo: RepoConfig, id: string): Promise<Gap> {
  const bug = (await mutantsById(repo, [id])).mutants[0];
  if (!bug) throw new Error(`no such bug: ${id}`);
  const text = CLEAN.split("\n")[bug.mutant.line - 1] ?? "";
  return { id, path: SOURCE, line: bug.mutant.line, description: bug.mutant.description, text: text.trim(), fingerprint: lineFingerprint(text) };
}

const reportOf = (gaps: Gap[]): GapsReport => ({
  startedAt: "2026-12-28T00:00:00.000Z",
  endedAt: "2026-12-28T00:00:01.000Z",
  durationMs: 1000,
  repo: "audit-gaps",
  runner: "vitest",
  coverage: { covered: 6, total: 6, pct: 100, files: 1 },
  files: 1,
  filesSkipped: 0,
  planted: 4,
  caught: 4 - gaps.length,
  notCompiled: 0,
  untried: 0,
  unusable: [],
  notes: [],
  gaps,
});

const cleanGit = async (): Promise<GitExecResult> => ({ stdout: "", stderr: "", exitCode: 0 });

/** Stands in for `process`, so no test installs a real handler. */
function fakeSignals(): { source: SignalSource; fire: (signal: NodeJS.Signals) => void } {
  const handlers = new Map<NodeJS.Signals, (signal: NodeJS.Signals) => void>();
  return {
    source: { on: (s, h) => handlers.set(s, h), off: (s) => handlers.delete(s) },
    fire: (signal) => handlers.get(signal)?.(signal),
  };
}

async function fix(repo: RepoConfig, runner: Runner, gen: ReturnType<typeof generator>, ids: string[], over: Partial<GapsFixArgs> = {}): Promise<GapsFixSummary> {
  const gaps: Gap[] = [];
  for (const id of ids) gaps.push(await gapOf(repo, id));
  return runGapsFix({
    config,
    repo,
    log,
    report: reportOf(gaps),
    limits: createLimits({}),
    maxFixes: 10,
    generators: { generator: gen, repairer: gen } as unknown as GapsFixArgs["generators"],
    runner,
    exec: cleanGit,
    abort: watchForAbort(fakeSignals().source),
    ...over,
  });
}

const specNow = (repo: RepoConfig): Promise<string> => readFile(join(repo.cwd, SPEC), "utf8");
const statuses = (summary: GapsFixSummary): string[] => summary.outcomes.map((o) => o.status);

describe("buildGapBlocks", () => {
  it("gives the source, the spec, the line and the edit, under the rules every generated test follows", async () => {
    const repo = await checkout();
    const gap = await gapOf(repo, NUMERIC);
    const blocks = buildGapBlocks({ idiomPack: "", rulesText: rulesText("vitest"), runner: "vitest", gap, sourceText: CLEAN, editedLine: "  if (fee > 21) return 20;", spec: SPEC, specText: SPEC_TEXT });
    expect(blocks.stable).toContain(rulesText("vitest"));
    expect(blocks.stable).toContain("passes on the code as it is and fails with that edit");
    expect(blocks.stable).toContain("Return exactly one fenced code block and nothing else.");
    expect(blocks.semiStable).toContain("5 |   if (fee > 20) return 20;");
    expect(blocks.semiStable).toContain(SPEC_TEXT);
    expect(blocks.volatile.split("\n")[0]).toBe(`Bug to catch: line 5 of ${SOURCE}, numeric: 20 to 21.`);
    expect(blocks.volatile.split("\n")[0]).toBe(gapLine(gap));
    expect(blocks.volatile).toContain("```\nif (fee > 20) return 20;\n```");
    expect(blocks.volatile).toContain("```\nif (fee > 21) return 20;\n```");
    expect(blocks.volatile).toContain(`Write one new test case for ${SPEC} that passes on this code and fails with that edit.`);
  });
});

describe("runGapsFix", () => {
  it("adds the accepted case to the spec the config names, with one call", async () => {
    const repo = await checkout();
    const { runner } = suite(repo);
    const gen = generator();
    const summary = await fix(repo, runner, gen, [NUMERIC]);
    expect(summary.outcomes).toEqual([{ gap: await gapOf(repo, NUMERIC), status: "added", spec: SPEC, case: "added 1" }]);
    expect(summary).toMatchObject({ written: [SPEC], asked: 1, capped: false });
    expect(await specNow(repo)).toBe(`${SPEC_TEXT.trimEnd()}\n\n${caseCode(1)}\n`);
    expect(await readFile(join(repo.cwd, SOURCE), "utf8")).toBe(CLEAN);
    expect(gen.asked[0]?.message).toContain("```\nif (fee > 21) return 20;\n```");
    expect(gen.asked[0]?.system?.semiStable).toContain(SPEC_TEXT);
    expect(gapsFixLines(summary)).toBe(
      [
        `added ${SOURCE}:5 numeric: 20 to 21: "added 1" in ${SPEC} passes as the code is and fails with the bug`,
        "1 test added, 0 more caught by an added test, 0 refused, 0 not tried. 1 generator call.",
        `Changed in the checkout, nothing committed: ${SPEC}`,
        "",
      ].join("\n"),
    );
  });

  it("plants the next gap against the tests just added, and spends no call when one catches it", async () => {
    const repo = await checkout();
    const { runner, calls } = suite(repo);
    const gen = generator();
    const summary = await fix(repo, runner, gen, [NUMERIC, RELATIONAL]);
    expect(statuses(summary)).toEqual(["added", "caught"]);
    expect(summary.outcomes[1]).toMatchObject({ spec: SPEC, case: "added 1" });
    expect(gen.asked).toHaveLength(1);
    // The last run is the second bug against the added case alone.
    const last = calls[calls.length - 1];
    expect(last).toMatchObject({ files: [SPEC], caseFilter: "added 1", coverage: false });
    expect(last?.source).not.toBe(CLEAN);
    expect(gapsFixLines(summary)).toContain(`caught by an added test ${SOURCE}:5`);
    expect(await specNow(repo)).toBe(`${SPEC_TEXT.trimEnd()}\n\n${caseCode(1)}\n`);
  });

  it("asks about a gap the added tests miss", async () => {
    const repo = await checkout();
    // The first added case sees only the limit moving to 21.
    const { runner } = suite(repo, (name, source) => name !== "added 1" || source.includes("> 21"));
    const gen = generator();
    const summary = await fix(repo, runner, gen, [NUMERIC, RELATIONAL]);
    expect(statuses(summary)).toEqual(["added", "added"]);
    expect(gen.asked).toHaveLength(2);
    expect(await specNow(repo)).toBe(`${SPEC_TEXT.trimEnd()}\n\n${caseCode(1)}\n\n${caseCode(2)}\n`);
  });

  it("does not count an added test that fails to build with the bug planted as catching it", async () => {
    const repo = await checkout();
    const { runner } = suite(repo, (name, source) => name !== "added 1" || source.includes("> 21"));
    let probed = false;
    const broken: Runner = {
      ...runner,
      run: async (r, opts) => {
        const source = await readFile(join(repo.cwd, SOURCE), "utf8");
        // Once: the run that asks whether the first added test catches the second bug.
        if (opts.caseFilter === "added 1" && !opts.coverage && source !== CLEAN && !source.includes("> 21") && !probed) {
          probed = true;
          return result({ ok: false, exitCode: 1, stderr: "Error: Cannot find module './fees.js'" });
        }
        return runner.run(r, opts);
      },
    };
    const gen = generator();
    const summary = await fix(repo, broken, gen, [NUMERIC, RELATIONAL]);
    expect(statuses(summary)).toEqual(["added", "added"]);
    expect(gen.asked).toHaveLength(2);
  });

  it("reports the tests already added when the run breaks partway, then fails with the error", async () => {
    const repo = await checkout();
    const { runner } = suite(repo, (name, source) => name !== "added 1" || source.includes("> 21"));
    const gen = generator((n) => {
      if (n === 2) throw new Error("the backend went away\nand said more");
      return `\`\`\`ts\n${caseCode(n)}\n\`\`\``;
    });
    const failed = await fix(repo, runner, gen, [NUMERIC, RELATIONAL]).catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(GapsFixFailed);
    const { summary, cause } = failed as GapsFixFailed;
    expect((cause as Error).message).toBe("the backend went away\nand said more");
    expect(statuses(summary)).toEqual(["added", "not_tried"]);
    expect(summary.outcomes[1]?.reason).toBe("the run failed: the backend went away");
    expect(summary.written).toEqual([SPEC]);
    expect(await specNow(repo)).toBe(`${SPEC_TEXT.trimEnd()}\n\n${caseCode(1)}\n`);
  });

  it("reports a gap whose line moved and skips it without a call", async () => {
    const repo = await checkout();
    await writeFile(join(repo.cwd, SOURCE), CLEAN.replace("fee > 20", "fee > 20.0"));
    const { runner } = suite(repo);
    const gen = generator();
    const moved = { ...(await gapOf(repo, NUMERIC)), fingerprint: lineFingerprint("  if (fee > 20) return 20;") };
    const summary = await fix(repo, runner, gen, [], { report: reportOf([moved]) });
    expect(summary.outcomes).toEqual([{ gap: moved, status: "not_tried", reason: "the source moved since the report, so the bug could not be planted again; run --gaps again" }]);
    expect(gen.asked).toEqual([]);
    expect(await specNow(repo)).toBe(SPEC_TEXT);
  });

  it("leaves the spec byte-identical when the case is refused, and reports it once", async () => {
    const repo = await checkout();
    const { runner } = suite(repo, () => false);
    const gen = generator();
    const summary = await fix(repo, runner, gen, [NUMERIC]);
    expect(summary.outcomes[0]).toMatchObject({ status: "refused", verdict: "bug_missed", reason: "the test still passed with the bug planted (line 5, numeric: 20 to 21)" });
    expect(summary.written).toEqual([]);
    expect(gen.asked).toHaveLength(1);
    expect(readFileSync(join(repo.cwd, SPEC)).equals(Buffer.from(SPEC_TEXT))).toBe(true);
    expect(gapsFixLines(summary)).toContain(`refused ${SOURCE}:5 numeric: 20 to 21: bug_missed: the test still passed`);
  });

  it("refuses a reply with no single code block", async () => {
    const repo = await checkout();
    const { runner } = suite(repo);
    const summary = await fix(repo, runner, generator(() => "I cannot do that."), [NUMERIC]);
    expect(summary.outcomes[0]?.status).toBe("refused");
    expect(summary.outcomes[0]?.reason).toContain("no fenced code block");
    expect(await specNow(repo)).toBe(SPEC_TEXT);
  });

  it("refuses to start on a dirty spec, before any run or call", async () => {
    const repo = await checkout();
    const { runner, calls } = suite(repo);
    const gen = generator();
    const dirty = async (): Promise<GitExecResult> => ({ stdout: ` M ${SPEC}\n`, stderr: "", exitCode: 0 });
    await expect(fix(repo, runner, gen, [NUMERIC], { exec: dirty })).rejects.toThrow(new GapsFixRefused(`uncommitted changes on ${SPEC}: commit or stash them and run the audit again`));
    expect(calls).toEqual([]);
    expect(gen.asked).toEqual([]);
  });

  it("refuses a runner that cannot name a case, and one whose coverage is not proven", async () => {
    const repo = await checkout();
    const { runner } = suite(repo);
    await expect(fix(repo, { ...runner, listCases: undefined }, generator(), [NUMERIC])).rejects.toThrow(GapsFixRefused);
    await expect(fix(repo, { ...runner, unprovenCoverage: async () => "its coverage is not proven." }, generator(), [NUMERIC])).rejects.toThrow("refusing to edit tests");
  });

  it("refuses when the suite fails with nothing added", async () => {
    const repo = await checkout();
    const { runner } = suite(repo);
    const failing: Runner = { ...runner, run: async () => result({ ok: false, exitCode: 1, stderr: "1 failed" }) };
    await expect(fix(repo, failing, generator(), [NUMERIC])).rejects.toThrow("needs a passing suite");
  });

  it("refuses when the suite writes no coverage with nothing added", async () => {
    const repo = await checkout();
    const { runner } = suite(repo);
    await expect(fix(repo, { ...runner, run: async () => result() }, generator(), [NUMERIC])).rejects.toThrow("produced no lcov");
  });

  it("does not try a gap whose tests live in the source file", async () => {
    const repo = { ...(await checkout()), specPath: (rel: string) => rel };
    const gen = generator();
    const summary = await fix(repo, suite(repo).runner, gen, [NUMERIC]);
    expect(summary.outcomes[0]).toMatchObject({ status: "not_tried", reason: `its tests live in a source file (${SOURCE}), which this command does not edit` });
    expect(gen.asked).toEqual([]);
    expect(await readFile(join(repo.cwd, SOURCE), "utf8")).toBe(CLEAN);
  });

  it("does not try a gap whose spec file does not exist", async () => {
    const repo = await checkout();
    await rm(join(repo.cwd, SPEC));
    const gen = generator();
    const summary = await fix(repo, suite(repo).runner, gen, [NUMERIC]);
    expect(summary.outcomes[0]).toMatchObject({ status: "not_tried", reason: `${SPEC} does not exist, and this command only adds a case to a spec file that does` });
    expect(gen.asked).toEqual([]);
  });

  it("stops asking at --max-fixes", async () => {
    const repo = await checkout();
    const { runner } = suite(repo, (name, source) => name !== "added 1" || source.includes("> 21"));
    const gen = generator();
    const summary = await fix(repo, runner, gen, [NUMERIC, RELATIONAL], { maxFixes: 1 });
    expect(statuses(summary)).toEqual(["added", "not_tried"]);
    expect(summary.outcomes[1]?.reason).toBe("--max-fixes 1 reached");
    expect(summary.capped).toBe(true);
    expect(gen.asked).toHaveLength(1);
  });

  it("checks the token ceiling between gaps", async () => {
    const repo = await checkout();
    const { runner } = suite(repo, (name, source) => name !== "added 1" || source.includes("> 21"));
    const gen = generator(undefined, 100);
    const limits = createLimits({ maxTokens: 50 });
    const summary = await fix(repo, runner, gen, [NUMERIC, RELATIONAL], { limits });
    expect(statuses(summary)).toEqual(["added", "not_tried"]);
    expect(summary.outcomes[1]?.reason).toBe("the run-wide token ceiling was reached");
    expect(summary).toMatchObject({ limit: "tokens", tokens: 100 });
    expect(limits).toMatchObject({ hit: "tokens", spent: 100 });
    expect(gen.asked).toHaveLength(1);
  });

  it("starts nothing past the time ceiling", async () => {
    const repo = await checkout();
    const { runner, calls } = suite(repo);
    const gen = generator();
    const summary = await fix(repo, runner, gen, [NUMERIC], { limits: createLimits({ maxMinutes: 1, now: Date.now() - 120_000 }) });
    expect(summary.outcomes[0]).toMatchObject({ status: "not_tried", reason: "the run-wide time ceiling was reached" });
    expect(calls).toEqual([]);
    expect(gen.asked).toEqual([]);
  });

  it("keeps the tests already added when a signal arrives, and puts the gap in hand back", async () => {
    const repo = await checkout();
    const signals = fakeSignals();
    const { runner } = suite(repo, (name, source) => name !== "added 1" || source.includes("> 21"));
    const gen = generator((n) => {
      if (n === 2) signals.fire("SIGTERM");
      return `\`\`\`ts\n${caseCode(n)}\n\`\`\``;
    });
    const summary = await fix(repo, runner, gen, [NUMERIC, RELATIONAL], { abort: watchForAbort(signals.source) });
    expect(statuses(summary)).toEqual(["added", "not_tried"]);
    expect(summary.outcomes[1]?.reason).toBe("stopped by SIGTERM");
    expect(summary.aborted).toBe("SIGTERM");
    expect(await specNow(repo)).toBe(`${SPEC_TEXT.trimEnd()}\n\n${caseCode(1)}\n`);
    expect(await readFile(join(repo.cwd, SOURCE), "utf8")).toBe(CLEAN);
  });

  it("decides no further gap after a signal, even one that needs no run or call", async () => {
    const repo = await checkout();
    const signals = fakeSignals();
    const gen = generator(() => {
      signals.fire("SIGTERM");
      return "no code here";
    });
    const moved = { ...(await gapOf(repo, RELATIONAL)), fingerprint: "0" };
    const summary = await fix(repo, suite(repo).runner, gen, [], { report: reportOf([await gapOf(repo, NUMERIC), moved]), abort: watchForAbort(signals.source) });
    expect(statuses(summary)).toEqual(["refused", "not_tried"]);
    expect(summary.outcomes[1]?.reason).toBe("stopped by SIGTERM");
  });

  it("puts the source and the spec back when a signal arrives with a bug planted", async () => {
    const repo = await checkout();
    const signals = fakeSignals();
    const { runner } = suite(repo);
    const stopping: Runner = {
      ...runner,
      run: async (r, opts) => {
        const run = await runner.run(r, opts);
        if (!run.ok) signals.fire("SIGINT");
        return run;
      },
    };
    const summary = await fix(repo, stopping, generator(), [NUMERIC], { abort: watchForAbort(signals.source) });
    expect(summary.outcomes).toMatchObject([{ status: "not_tried", reason: "stopped by SIGINT" }]);
    expect(await specNow(repo)).toBe(SPEC_TEXT);
    expect(await readFile(join(repo.cwd, SOURCE), "utf8")).toBe(CLEAN);
  });
});

describe("audit --gaps --fix", () => {
  const opts = (over: Partial<AuditOpts> = {}): AuditOpts => ({ repo: "audit-gaps", limit: "0", deep: false, pr: false, minSavingsMs: "0", gaps: true, fix: true, ...over });

  async function command(found: GapsReport, fixed: (args: GapsFixArgs) => Promise<GapsFixSummary>, over: Partial<AuditOpts> = {}, signals = fakeSignals()) {
    const repo = await checkout();
    const out: string[] = [];
    const err: string[] = [];
    const seen: GapsFixArgs[] = [];
    const code = await auditCommand({
      config,
      repo,
      log,
      opts: opts(over),
      gaps: async () => found,
      gapsFix: async (args) => {
        seen.push(args);
        return fixed(args);
      },
      out: (t) => out.push(t),
      err: (t) => err.push(t),
      abort: watchForAbort(signals.source),
    });
    return { code, out: out.join(""), err: err.join(""), seen };
  }

  const summaryOf = (gap: Gap, status: "added" | "refused"): GapsFixSummary => ({
    outcomes: [status === "added" ? { gap, status, spec: SPEC, case: "added 1" } : { gap, status, verdict: "bug_missed", reason: "still passed" }],
    written: status === "added" ? [SPEC] : [],
    asked: 1,
    capped: false,
    tokens: 0,
  });

  it("exits 0 when a test was added and 2 when none was, after the report", async () => {
    const gap = await gapOf(await checkout(), NUMERIC);
    const added = await command(reportOf([gap]), async () => summaryOf(gap, "added"), { maxFixes: "3" });
    expect(added.code).toBe(EXIT_OK);
    expect(added.seen[0]).toMatchObject({ maxFixes: 3, report: reportOf([gap]) });
    expect(added.out).toContain("The whole suite missed 1 of 4 planted bugs");
    expect(added.out.endsWith(gapsFixLines(summaryOf(gap, "added")))).toBe(true);
    const none = await command(reportOf([gap]), async () => summaryOf(gap, "refused"));
    expect(none.code).toBe(EXIT_NONE_ACCEPTED);
    expect(none.seen[0]?.maxFixes).toBe(10);
  });

  it("calls nothing when the suite misses no bug, or the report cannot be trusted", async () => {
    const never = async (): Promise<GapsFixSummary> => {
      throw new Error("the fix must not run");
    };
    expect((await command(reportOf([]), never)).code).toBe(EXIT_NONE_ACCEPTED);
    const gap = await gapOf(await checkout(), NUMERIC);
    expect((await command({ ...reportOf([gap]), edited: { path: SOURCE } }, never)).code).toBe(EXIT_ERROR);
    expect((await command({ ...reportOf([gap]), aborted: "SIGTERM" }, never)).code).toBe(EXIT_ABORTED);
  });

  it("exits 130 when a signal stopped the run, even with a test added", async () => {
    const gap = await gapOf(await checkout(), NUMERIC);
    const signals = fakeSignals();
    const stopped = await command(
      reportOf([gap]),
      async () => {
        signals.fire("SIGTERM");
        return { ...summaryOf(gap, "added"), aborted: "SIGTERM" };
      },
      {},
      signals,
    );
    expect(stopped.code).toBe(EXIT_ABORTED);
    expect(stopped.out).toContain("1 test added");
  });

  it("prints the per-gap lines of a run that broke partway, then fails with its error", async () => {
    const gap = await gapOf(await checkout(), NUMERIC);
    const out: string[] = [];
    const run = auditCommand({
      config,
      repo: await checkout(),
      log,
      opts: opts(),
      gaps: async () => reportOf([gap]),
      gapsFix: async () => {
        throw new GapsFixFailed(new Error("the backend went away"), summaryOf(gap, "added"));
      },
      out: (t) => out.push(t),
      abort: watchForAbort(fakeSignals().source),
    });
    await expect(run).rejects.toThrow("the backend went away");
    expect(out.join("").endsWith(gapsFixLines(summaryOf(gap, "added")))).toBe(true);
  });

  it("exits 1 with the reason when the run is refused", async () => {
    const gap = await gapOf(await checkout(), NUMERIC);
    const refused = await command(reportOf([gap]), async () => {
      throw new GapsFixRefused("uncommitted changes on a.test.ts");
    });
    expect(refused.code).toBe(EXIT_ERROR);
    expect(refused.err).toBe("uncommitted changes on a.test.ts\n");
  });
});
