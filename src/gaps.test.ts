/**
 * `audit --gaps` with a fake runner over a temp copy of fixtures/audit-gaps. The
 * fake reads the source on disk, as a real suite would, so what it returns
 * depends on the bug that is planted there. The real vitest run is in
 * gaps-demo.test.ts.
 */

import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import pino from "pino";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EXIT_ABORTED, watchForAbort, type SignalSource } from "./abort.js";
import { auditCommand, EXIT_ERROR, EXIT_NONE_ACCEPTED, EXIT_OK, type AuditOpts } from "./cli.js";
import { findRepo, loadConfig, stateDirFor } from "./config.js";
import { gapsMarkdown, runGaps, type GapsArgs, type GapsReport } from "./gaps.js";
import { createLimits } from "./limits.js";
import { createLogger } from "./logger.js";
import { mutantsById } from "./replant.js";
import type { RepoConfig, RunOptions, RunResult, Runner } from "./types.js";

const log = createLogger({ level: "silent" });
const FIXTURES = resolve(import.meta.dirname, "..", "fixtures");
const config = loadConfig(join(FIXTURES, "covergen.fixtures.yaml"));
const PARKING = "src/parking.ts";
const OWN = "src/parking.test.ts";
const CLEAN = readFileSync(join(FIXTURES, "audit-gaps", PARKING), "utf8");

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

// A second signal is re-raised at the process, which here is the test worker.
beforeEach(() => void vi.spyOn(process, "kill").mockReturnValue(true));
afterEach(() => void vi.restoreAllMocks());

async function scratch(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "covergen-gaps-"));
  dirs.push(dir);
  return dir;
}

async function checkout(): Promise<RepoConfig> {
  const dir = await scratch();
  await cp(join(FIXTURES, "audit-gaps"), dir, { recursive: true });
  return { ...findRepo(config, "audit-gaps"), root: dir, cwd: dir };
}

const result = (over: Partial<RunResult> = {}): RunResult => ({ ok: true, exitCode: 0, stdout: "", stderr: "", durationMs: 10, ...over });
const FAILED: Partial<RunResult> = { ok: false, exitCode: 1, stderr: "AssertionError" };

/** How many lines the fake reports for every source. */
const LINES = 7;

interface Call extends RunOptions {
  /** The parking source as this run found it. */
  source: string;
}

/** Covers the given lines of each source, and answers every run without coverage from `answer`. */
function suite(repo: RepoConfig, covers: Record<string, number[]>, answer: (call: Call) => Partial<RunResult>): { runner: Runner; calls: Call[] } {
  const calls: Call[] = [];
  const runner: Runner = {
    name: "vitest",
    preflight: async () => undefined,
    run: async (_repo, opts) => {
      if (opts.coverage) {
        const dir = join(repo.cwd, "coverage");
        await mkdir(dir, { recursive: true });
        const records = Object.entries(covers).map(([path, lines]) => {
          const data = Array.from({ length: LINES }, (_, i) => `DA:${i + 1},${lines.includes(i + 1) ? 1 : 0}`);
          return [`SF:${path}`, ...data, "end_of_record"].join("\n");
        });
        await writeFile(join(dir, "lcov.info"), `${records.join("\n")}\n`, "utf8");
        return result({ lcovPath: join(dir, "lcov.info") });
      }
      const call = { ...opts, source: await readFile(join(repo.cwd, PARKING), "utf8") };
      calls.push(call);
      return result(answer(call));
    },
    specPathFor: (_repo, rel) => rel,
  };
  return { runner, calls };
}

const gaps = (repo: RepoConfig, runner: Runner, over: Partial<GapsArgs> = {}): Promise<GapsReport> =>
  runGaps({ config, repo, log, limit: 0, limits: createLimits({}), runner, ...over });

/** Stands in for `process`, so no test installs a real handler. */
function fakeSignals(): { source: SignalSource; fire: (signal: NodeJS.Signals) => void } {
  const handlers = new Map<NodeJS.Signals, (signal: NodeJS.Signals) => void>();
  return {
    source: { on: (s, h) => handlers.set(s, h), off: (s) => handlers.delete(s) },
    fire: (signal) => handlers.get(signal)?.(signal),
  };
}

const planted = (call: Call): boolean => call.source !== CLEAN;
const whole = (call: Call): boolean => call.files.length === 0;
const ids = (report: GapsReport): string[] => report.gaps.map((g) => g.id);

/** Every bug on line 5 of parking.ts, in the order it is planted. */
const LINE_5 = ["m5-relational", "m5-condition", "m5-numeric", "m5-return"].map((id) => `${PARKING}#${id}`);

describe("runGaps", () => {
  it("logs what the runner warns about and keeps it in the report and markdown", async () => {
    const repo = await checkout();
    const logged: { level: number; repo: string; msg: string }[] = [];
    const capture = pino({ level: "warn" }, { write: (line: string) => logged.push(JSON.parse(line) as (typeof logged)[number]) });
    const warning = "this bun is older than the one the coverage is proven on";
    const { runner } = suite(repo, { [PARKING]: [] }, () => ({}));
    const report = await gaps(repo, { ...runner, warnings: async () => [warning] }, { log: capture });
    expect(logged.map((l) => [l.level, l.repo, l.msg])).toEqual([[40, repo.name, warning]]);
    expect(report.warnings).toEqual([warning]);
    expect(gapsMarkdown(report)).toContain(`WARNING: ${warning}`);
  });

  it("lists a bug only when the whole suite passes with it, not when its own spec does", async () => {
    const repo = await checkout();
    // The source's own spec misses everything. The suite notices all but 20 to 21.
    const { runner } = suite(repo, { [PARKING]: [5] }, (c) => (whole(c) && planted(c) && !c.source.includes("> 21") ? FAILED : {}));
    const report = await gaps(repo, runner);
    expect(ids(report)).toEqual([`${PARKING}#m5-numeric`]);
    expect(report).toMatchObject({ planted: 4, caught: 3, notCompiled: 0, untried: 0 });
    expect(report.gaps[0]).toMatchObject({ path: PARKING, line: 5, description: "numeric: 20 to 21", text: "if (fee > 20) return 20;" });
  });

  it("leaves a timed-out bug untried instead of counting it caught", async () => {
    const repo = await checkout();
    const { runner } = suite(repo, { [PARKING]: [5] }, (c) =>
      planted(c) ? { ...FAILED, timedOut: true, stderr: "covergen: timed out" } : {},
    );
    const report = await gaps(repo, runner);

    expect(report.caught).toBe(0);
    expect(report.planted).toBe(0);
    expect(report.untried).toBe(4);
    expect(report.gaps).toEqual([]);
    expect(gapsMarkdown(report)).toContain("4 bugs not judged");
  });

  it("does not run the whole suite for a bug the source's own spec catches", async () => {
    const repo = await checkout();
    const { runner, calls } = suite(repo, { [PARKING]: [5] }, (c) => (planted(c) ? FAILED : {}));
    expect((await gaps(repo, runner)).caught).toBe(4);
    expect(calls.filter(planted).map((c) => c.files)).toEqual([[OWN], [OWN], [OWN], [OWN]]);
  });

  it("does not trust a spec that fails on its own with nothing planted", async () => {
    const repo = await checkout();
    const { runner, calls } = suite(repo, { [PARKING]: [5] }, (c) => (whole(c) ? {} : FAILED));
    expect(ids(await gaps(repo, runner))).toEqual(LINE_5);
    expect(calls.filter(planted).every(whole)).toBe(true);
  });

  it("refuses a suite that fails before anything is planted", async () => {
    const repo = await checkout();
    const { runner, calls } = suite(repo, { [PARKING]: [5] }, () => FAILED);
    await expect(gaps(repo, runner)).rejects.toThrow(/needs a passing suite.*\n.*AssertionError/);
    expect(calls).toHaveLength(1);
  });

  it("refuses a runner that measured no coverage", async () => {
    const repo = await checkout();
    const { runner } = suite(repo, {}, () => ({}));
    await expect(gaps(repo, { ...runner, run: async () => result() })).rejects.toThrow("the runner produced no lcov");
  });

  it("plants nothing in a covered file that is not one of the repo's sources", async () => {
    const repo = await checkout();
    const { runner } = suite(repo, { [OWN]: [1], [PARKING]: [4] }, () => ({}));
    const report = await gaps(repo, runner);
    expect(ids(report)).toEqual([`${PARKING}#m4-numeric`]);
    expect(report.files).toBe(1);
  });

  it("plants nothing on a line no test covers", async () => {
    const repo = await checkout();
    const { runner } = suite(repo, { [PARKING]: [4] }, () => ({}));
    const report = await gaps(repo, runner);
    expect(ids(report)).toEqual([`${PARKING}#m4-numeric`]);
    expect(report.coverage).toMatchObject({ covered: 1, total: 7 });
  });

  it("leaves out a source with no covered line, and one the report names that is not on disk", async () => {
    const repo = await checkout();
    const { runner } = suite(repo, { [PARKING]: [4], "src/receipt.ts": [], "src/gone.ts": [1] }, () => ({}));
    const report = await gaps(repo, runner);
    expect(ids(report)).toEqual([`${PARKING}#m4-numeric`]);
    // The one on disk and the missing one: receipt.ts has nothing to plant on.
    expect(report.files).toBe(2);
    expect(report.unusable).toEqual([{ path: "src/gone.ts", reason: "unreadable" }]);
  });

  it("runs nothing for a source whose covered lines offer no bug", async () => {
    const repo = await checkout();
    const { runner, calls } = suite(repo, { [PARKING]: [2] }, () => ({}));
    expect(await gaps(repo, runner)).toMatchObject({ files: 1, planted: 0 });
    expect(calls.map((c) => c.files)).toEqual([[]]);
  });

  it("goes straight to the whole suite for a source with no spec of its own", async () => {
    const repo = { ...(await checkout()), specPath: () => "src/none.test.ts" };
    const { runner, calls } = suite(repo, { [PARKING]: [4] }, () => ({}));
    expect((await gaps(repo, runner)).planted).toBe(1);
    expect(calls.every(whole)).toBe(true);
  });

  it("counts a bug that did not compile on its own, neither caught nor missed", async () => {
    const repo = await checkout();
    const { runner } = suite(repo, { [PARKING]: [5] }, (c) => (c.source.includes("!(fee") ? { ok: false, exitCode: 1, stderr: "SyntaxError: Unexpected token" } : {}));
    const report = await gaps(repo, runner);
    expect(report).toMatchObject({ planted: 3, caught: 0, notCompiled: 1 });
    expect(ids(report)).not.toContain(`${PARKING}#m5-condition`);
  });

  it("gives a run with a bug planted twice the time the same run took without one", async () => {
    const repo = await checkout();
    const slow = config.mutation.timeout_ms;
    const { runner, calls } = suite(repo, { [PARKING]: [4] }, (c) => ({ durationMs: whole(c) ? slow * 3 : slow }));
    await gaps(repo, runner);
    expect(calls.filter(planted).map((c) => [c.files, c.timeoutMs])).toEqual([[[OWN], slow * 2], [[], slow * 6]]);

    const fast = suite(repo, { [PARKING]: [4] }, () => ({}));
    await gaps(repo, fast.runner);
    expect(fast.calls.filter(planted).map((c) => c.timeoutMs)).toEqual([slow, slow]);
  });

  it("puts the source back when a run throws", async () => {
    const repo = await checkout();
    const { runner } = suite(repo, { [PARKING]: [5] }, (c) => {
      if (planted(c)) throw new Error("the runner broke");
      return {};
    });
    await expect(gaps(repo, runner)).rejects.toThrow("the runner broke");
    expect(await readFile(join(repo.cwd, PARKING), "utf8")).toBe(CLEAN);
  });

  it("stops at the wall-clock ceiling and counts the bugs it did not judge", async () => {
    const repo = await checkout();
    const limits = createLimits({});
    const { runner, calls } = suite(repo, { [PARKING]: [4, 5], "src/receipt.ts": [5] }, (c) => {
      if (planted(c)) limits.deadlineAt = 0;
      return {};
    });
    const report = await gaps(repo, runner, { limits });
    expect(report).toMatchObject({ ceilingHit: "minutes", planted: 1, untried: 5 });
    expect(gapsMarkdown(report)).toContain("Stopped early at the wall-clock ceiling: 5 bugs not judged.");
    // The next source's own spec is not run for nothing.
    expect(calls.flatMap((c) => c.files)).toEqual([OWN, OWN]);
  });

  it("puts the source back on a signal, and judges nothing from the run it interrupted", async () => {
    const repo = await checkout();
    const signals = fakeSignals();
    let during: string | undefined;
    const { runner, calls } = suite(repo, { [PARKING]: [5] }, (c) => {
      // Once: a second signal is re-raised at the real process.
      if (!planted(c) || during !== undefined) return {};
      signals.fire("SIGINT");
      during = readFileSync(join(repo.cwd, PARKING), "utf8");
      return {};
    });
    const report = await gaps(repo, runner, { abort: watchForAbort(signals.source) });
    expect(during).toBe(CLEAN);
    expect(report).toMatchObject({ aborted: "SIGINT", planted: 0, untried: 4, gaps: [] });
    expect(calls.filter(planted)).toHaveLength(1);
    expect(gapsMarkdown(report)).toContain("Stopped early by SIGINT: 4 bugs not judged.");
  });

  it("runs nothing more after a signal during the first suite run", async () => {
    const repo = await checkout();
    const signals = fakeSignals();
    const { runner, calls } = suite(repo, { [PARKING]: [5] }, () => {
      signals.fire("SIGTERM");
      return FAILED;
    });
    expect(await gaps(repo, runner, { abort: watchForAbort(signals.source) })).toMatchObject({ aborted: "SIGTERM", files: 0, planted: 0 });
    expect(calls).toHaveLength(1);
  });

  // Root may write anything, so there is no read-only file to skip.
  it.skipIf(process.getuid?.() === 0)("skips a read-only source, says so, and goes on with the rest", async () => {
    const repo = await checkout();
    chmodSync(join(repo.cwd, "src/receipt.ts"), 0o444);
    const { runner } = suite(repo, { [PARKING]: [4], "src/receipt.ts": [5] }, () => ({}));
    const report = await gaps(repo, runner);
    expect(report).toMatchObject({ planted: 1, unusable: [{ path: "src/receipt.ts", reason: "read-only" }] });
    expect(gapsMarkdown(report)).toContain("Skipped, nothing planted: src/receipt.ts (read-only).");
  });

  describe("a source that is not UTF-8", () => {
    /** Line 5 carries a Latin-1 e acute, which is no valid UTF-8 on its own. */
    const LATIN1 = Buffer.from(CLEAN.replace("return 20;", "return 20; // caf\xe9"), "latin1");

    it("changes nothing but the bug when it plants, and records ids that plant again", async () => {
      const repo = await checkout();
      const abs = join(repo.cwd, PARKING);
      await writeFile(abs, LATIN1);
      const seen: Buffer[] = [];
      const { runner } = suite(repo, { [PARKING]: [4, 5] }, () => {
        seen.push(readFileSync(abs));
        return {};
      });
      const report = await gaps(repo, runner);
      expect(seen.every((bytes) => bytes.includes(0xe9))).toBe(true);
      expect(readFileSync(abs).equals(LATIN1)).toBe(true);
      const prints = Object.fromEntries(report.gaps.map((g) => [g.id, g.fingerprint]));
      expect((await mutantsById(repo, Object.keys(prints), prints)).moved).toEqual([]);
      expect(report.gaps.at(-1)?.text).toContain("caf\xe9");
    });

    it("is put back byte for byte on a first signal, and stays so when a second one kills the process", async () => {
      const repo = await checkout();
      const abs = join(repo.cwd, PARKING);
      await writeFile(abs, LATIN1);
      const signals = fakeSignals();
      const after: Buffer[] = [];
      const { runner } = suite(repo, { [PARKING]: [5] }, () => {
        if (after.length > 0 || readFileSync(abs).equals(LATIN1)) return {};
        for (let n = 0; n < 2; n += 1) {
          signals.fire("SIGINT");
          after.push(readFileSync(abs));
        }
        return {};
      });
      await gaps(repo, runner, { abort: watchForAbort(signals.source) });
      expect(vi.mocked(process.kill).mock.calls).toEqual([[process.pid, "SIGINT"]]);
      expect(after.map((bytes) => bytes.equals(LATIN1))).toEqual([true, true]);
      expect(readFileSync(abs).equals(LATIN1)).toBe(true);
    });
  });

  describe("a source someone edits during the run", () => {
    const EDIT = `${CLEAN}// mine\n`;

    it("is left alone when a bug was planted in it, and ends the run", async () => {
      const repo = await checkout();
      const { runner, calls } = suite(repo, { [PARKING]: [5], "src/receipt.ts": [5] }, (c) => {
        if (planted(c)) writeFileSync(join(repo.cwd, PARKING), EDIT);
        return {};
      });
      const report = await gaps(repo, runner);
      expect(await readFile(join(repo.cwd, PARKING), "utf8")).toBe(EDIT);
      expect(report).toMatchObject({ edited: { path: PARKING, planted: "line 5, relational: > to <=" }, planted: 0, untried: 5 });
      // The own spec and the suite for the first bug, and nothing after.
      expect(calls.filter(planted)).toHaveLength(2);
      const markdown = gapsMarkdown(report);
      expect(markdown).toContain("STOPPED. src/parking.ts was changed by something else during the run, so it was left as it is. It may still hold the bug planted there: line 5, relational: > to <=.");
      expect(markdown).toContain("Every other source file was put back");
    });

    it("is not planted in when the edit came first", async () => {
      const repo = await checkout();
      const { runner } = suite(repo, { [PARKING]: [5] }, (c) => {
        if (!whole(c)) writeFileSync(join(repo.cwd, PARKING), EDIT);
        return {};
      });
      const report = await gaps(repo, runner);
      expect(await readFile(join(repo.cwd, PARKING), "utf8")).toBe(EDIT);
      expect(report).toMatchObject({ edited: { path: PARKING }, untried: 4 });
      expect(gapsMarkdown(report)).not.toContain("may still hold");
    });

    it("is left alone by the signal handler too", async () => {
      const repo = await checkout();
      const signals = fakeSignals();
      const { runner, calls } = suite(repo, { [PARKING]: [5] }, (c) => {
        if (planted(c)) {
          writeFileSync(join(repo.cwd, PARKING), EDIT);
          signals.fire("SIGHUP");
        }
        return {};
      });
      const report = await gaps(repo, runner, { abort: watchForAbort(signals.source) });
      expect(await readFile(join(repo.cwd, PARKING), "utf8")).toBe(EDIT);
      expect(report).toMatchObject({ aborted: "SIGHUP", edited: { path: PARKING } });
      // The signal came during the own spec's run, so the suite is not run for that bug.
      expect(calls.filter(planted).map((c) => c.files)).toEqual([[OWN]]);
    });
  });

  describe("a suite that starts failing by itself", () => {
    it("is not reported as catching everything", async () => {
      const repo = await checkout();
      let broken = false;
      const { runner, calls } = suite(repo, { [PARKING]: [4, 5], "src/receipt.ts": [5] }, (c) => {
        if (c.source.includes("> 21")) broken = true;
        return broken && whole(c) ? FAILED : {};
      });
      const report = await gaps(repo, runner);
      expect(report).toMatchObject({ unreliable: { path: PARKING, command: "the whole suite", output: "AssertionError" }, caught: 0, planted: 3, untried: 3 });
      expect(ids(report)).toEqual([`${PARKING}#m4-numeric`, `${PARKING}#m5-relational`, `${PARKING}#m5-condition`]);
      // The suite and the own spec clean, two runs for each of five bugs, the check, and nothing on the next source.
      expect(calls).toHaveLength(13);
      const markdown = gapsMarkdown(report);
      expect(markdown).toContain("UNRELIABLE. After the bugs in src/parking.ts were taken out again, the whole suite still failed");
      expect(markdown).toContain("3 bugs not judged");
    });

    it("is noticed when it breaks with a syntax error, which also reads as a bug that did not compile", async () => {
      const repo = await checkout();
      let broken = false;
      const { runner } = suite(repo, { [PARKING]: [5] }, (c) => {
        if (planted(c)) broken = true;
        return broken && whole(c) ? { ...FAILED, stderr: "SyntaxError: Unexpected token" } : {};
      });
      expect(await gaps(repo, runner)).toMatchObject({ unreliable: { command: "the whole suite" }, notCompiled: 0, planted: 0, untried: 4 });
    });

    it("is noticed when only the source's own spec broke", async () => {
      const repo = await checkout();
      let runs = 0;
      const { runner } = suite(repo, { [PARKING]: [5] }, (c) => (whole(c) || ++runs === 1 ? {} : FAILED));
      expect(await gaps(repo, runner)).toMatchObject({ unreliable: { path: PARKING, command: OWN }, caught: 0, planted: 0, untried: 4 });
    });

    it("names the first command that failed, and runs no other check after it", async () => {
      const repo = await checkout();
      let runs = 0;
      const { runner, calls } = suite(repo, { [PARKING]: [5] }, (c) => (++runs > 2 && (whole(c) || !c.source.includes("> 21")) ? FAILED : {}));
      expect(await gaps(repo, runner)).toMatchObject({ unreliable: { command: OWN }, caught: 0, untried: 4 });
      expect(calls.at(-1)?.files).toEqual([OWN]);
    });

    it("costs one more run of each command that caught something, and none when nothing was caught", async () => {
      const unplanted = async (answer: (c: Call) => Partial<RunResult>): Promise<string[][]> => {
        const repo = await checkout();
        const { runner, calls } = suite(repo, { [PARKING]: [5] }, answer);
        expect((await gaps(repo, runner)).unreliable).toBeUndefined();
        return calls.filter((c) => !planted(c)).map((c) => c.files);
      };
      expect(await unplanted(() => ({}))).toEqual([[], [OWN]]);
      expect(await unplanted((c) => (planted(c) ? FAILED : {}))).toEqual([[], [OWN], [OWN]]);
      expect(await unplanted((c) => (planted(c) && (whole(c) || c.source.includes("> 21")) ? FAILED : {}))).toEqual([[], [OWN], [OWN], []]);
    });

    it("is not blamed for a failure a signal caused, and the catches it could not check are not counted", async () => {
      const repo = await checkout();
      const signals = fakeSignals();
      let seen = false;
      const { runner } = suite(repo, { [PARKING]: [5] }, (c) => {
        if (planted(c)) seen = true;
        else if (seen) signals.fire("SIGTERM");
        return seen ? FAILED : {};
      });
      const report = await gaps(repo, runner, { abort: watchForAbort(signals.source) });
      expect(report).toMatchObject({ aborted: "SIGTERM", caught: 0, planted: 0, untried: 4 });
      expect(report.unreliable).toBeUndefined();
    });
  });

  it("says in the report and the JSON what a flaky test does to the list", async () => {
    const repo = await checkout();
    const { runner } = suite(repo, { [PARKING]: [4] }, () => ({}));
    const report = await gaps(repo, runner);
    expect(report.notes.join(" ")).toContain("with flaky tests this list can be too short");
    for (const note of report.notes) expect(gapsMarkdown(report)).toContain(note);
  });

  it("takes the highest-value source files first under a limit", async () => {
    const repo = await checkout();
    const { runner } = suite(repo, { "src/receipt.ts": [5], [PARKING]: [3, 4, 5, 6] }, () => ({}));
    const report = await gaps(repo, runner, { limit: 1 });
    expect(new Set(report.gaps.map((g) => g.path))).toEqual(new Set([PARKING]));
    expect(report).toMatchObject({ files: 2, filesSkipped: 1 });
    expect(gapsMarkdown(report)).toContain("1 source file of 2 left out by --limit.");
  });

  it("records ids and fingerprints that plant the same bugs again", async () => {
    const repo = await checkout();
    const { runner } = suite(repo, { [PARKING]: [5] }, () => ({}));
    const found = (await gaps(repo, runner)).gaps;
    const prints = Object.fromEntries(found.map((g) => [g.id, g.fingerprint]));
    expect((await mutantsById(repo, Object.keys(prints), prints)).mutants.map((m) => m.id)).toEqual(LINE_5);
    await writeFile(join(repo.cwd, PARKING), CLEAN.replace("fee > 20", "fee > 30"), "utf8");
    expect((await mutantsById(repo, Object.keys(prints), prints)).moved).toEqual(LINE_5);
  });
});

describe("audit --gaps", () => {
  const opts = (over: Partial<AuditOpts> = {}): AuditOpts => ({ repo: "audit-gaps", limit: "0", deep: false, pr: false, minSavingsMs: "0", gaps: true, ...over });
  const report = (over: Partial<GapsReport> = {}): GapsReport => ({
    startedAt: "2026-12-25T00:00:00.000Z",
    endedAt: "2026-12-25T00:00:01.000Z",
    durationMs: 1000,
    repo: "audit-gaps",
    runner: "vitest",
    coverage: { covered: 10, total: 10, pct: 100, files: 2 },
    files: 2,
    filesSkipped: 0,
    planted: 4,
    caught: 3,
    notCompiled: 1,
    untried: 0,
    unusable: [],
    notes: [],
    gaps: [{ id: `${PARKING}#m5-logical`, path: PARKING, line: 5, description: "logical: || to &&", text: "if (a || b) return 20;", fingerprint: "0" }],
    ...over,
  });

  async function command(over: Partial<AuditOpts>, found: GapsReport): Promise<{ code: number; out: string; repo: RepoConfig; limit?: number }> {
    const repo = await checkout();
    const out: string[] = [];
    let limit: number | undefined;
    const code = await auditCommand({
      config,
      repo,
      log,
      opts: opts(over),
      audit: async () => {
        throw new Error("the case audit must not run");
      },
      gaps: async (a) => {
        limit = a.limit;
        return found;
      },
      out: (t) => out.push(t),
    });
    return { code, out: out.join(""), repo, limit };
  }

  it("prints the list, writes it beside the audit report, and writes the JSON where asked", async () => {
    const json = join(await scratch(), "deep", "gaps.json");
    const { code, out, repo, limit } = await command({ report: json, limit: "3" }, report());
    expect(code).toBe(EXIT_OK);
    expect(limit).toBe(3);
    const dir = stateDirFor(config, repo);
    expect(out).toBe(`${gapsMarkdown(report())}\nWritten to ${join(dir, "gaps.md")}\n`);
    expect(await readFile(join(dir, "gaps.md"), "utf8")).toBe(gapsMarkdown(report()));
    expect(existsSync(join(dir, "audit.md"))).toBe(false);
    expect(JSON.parse(await readFile(json, "utf8"))).toEqual(report());
    expect(out).toContain("The whole suite missed 1 of 4 planted bugs, each on a line it already covers.");
    expect(out).toContain("- src/parking.ts:5 logical: || to &&, in: if (a || b) return 20;");
    expect(out).toContain("1 more bug did not compile and is not counted.");
  });

  it("exits 2 when the suite caught everything, and 130 on a signal", async () => {
    const none = await command({}, report({ caught: 4, gaps: [] }));
    expect(none.code).toBe(EXIT_NONE_ACCEPTED);
    expect(none.out).toContain("The whole suite caught every one of 4 planted bugs.");
    expect((await command({}, report({ aborted: "SIGTERM" }))).code).toBe(EXIT_ABORTED);
  });

  it.each([
    { unreliable: { path: PARKING, command: "the whole suite", output: "boom" }, aborted: "SIGINT" },
    { edited: { path: PARKING }, aborted: "SIGINT" },
  ])("exits 1 on a result that needs a person, even with bugs listed: %o", async (over) => {
    expect((await command({}, report(over))).code).toBe(EXIT_ERROR);
  });

  it.each([{ resume: "run.json" }, { deep: true }, { fix: true, deep: true }, { fix: true, resume: "run.json" }])("refuses to be combined with %o", async (over) => {
    await expect(command(over, report())).rejects.toThrow("--gaps cannot be combined with --resume or --deep");
  });

  it("refuses --pr without --fix, since a listing has nothing to open one with", async () => {
    await expect(command({ pr: true }, report())).rejects.toThrow("--gaps --pr needs --fix");
  });
});
