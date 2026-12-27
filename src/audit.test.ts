import { cp, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import pino from "pino";
import { describe, expect, it } from "vitest";
import { Stopped, watchForAbort } from "./abort.js";
import { auditMarkdown, caseBody, plantBugs, runAudit, sortedKeys, sourceLines, staticReason, totalsOf, verdictFor, type AuditedCase, type AuditReport } from "./audit.js";
import { lineFingerprint } from "./replant.js";
import { loadConfig } from "./config.js";
import { createLogger } from "./logger.js";
import type { CoverageMap, RepoConfig, RunOptions, RunResult, Runner } from "./types.js";

const one = (over: Partial<AuditedCase> = {}): AuditedCase => ({
  spec: "src/rates.test.ts",
  case: "adds the rate",
  line: 2,
  verdict: "keeps",
  flags: [],
  caught: 0,
  planted: 0,
  coveredLines: 0,
  uniqueLines: 0,
  durationMs: 0,
  ...over,
});

describe("staticReason", () => {
  it("flags a case with no assertion at all", () => {
    expect(staticReason("it('runs', () => { applyRate(100, 0.1); });", "vitest")).toMatch(/has-assertion/);
  });

  it("flags a literal asserted against itself", () => {
    expect(staticReason("it('x', () => { tierFor(5000); expect(true).toBe(true); });", "vitest")).toMatch(/no-tautology/);
  });

  it("flags a case that never calls the code under test", () => {
    const reason = staticReason("it('x', () => { expect(Object.keys(mod).sort()).toEqual(['a']); });", "vitest");
    expect(reason).toMatch(/behavioral-evidence/);
  });

  it("says nothing about a case that calls the code and checks the result", () => {
    expect(staticReason("it('x', () => { expect(applyRate(100, 0.1)).toBe(110); });", "vitest")).toBeUndefined();
  });

  it("flags a Go case whose body asserts nothing", () => {
    expect(staticReason("func TestApplyRate(t *testing.T) {\n\tApplyRate(100, 10)\n}", "go")).toMatch(/has-assertion/);
  });

  it("ignores a rule the repo turned off", () => {
    expect(staticReason("it('x', () => { applyRate(1, 2); });", "vitest", ["has-assertion"])).toBeUndefined();
  });
});

describe("verdictFor", () => {
  it("keeps a case that catches a planted bug", () => {
    expect(verdictFor({ weakStatic: false, planted: 3, caught: 1, coveredLines: 4, uniqueLines: 0 })).toEqual({ verdict: "keeps", flags: [] });
  });

  it("reports a flagged case that catches nothing as both weak_static and weak_dynamic", () => {
    expect(verdictFor({ weakStatic: true, planted: 2, caught: 0, coveredLines: 5, uniqueLines: 5 })).toEqual({
      verdict: "weak_dynamic",
      flags: ["weak_static", "weak_dynamic"],
    });
  });

  it("reports a case that catches nothing and covers nothing of its own as redundant", () => {
    expect(verdictFor({ weakStatic: false, planted: 2, caught: 0, coveredLines: 4, uniqueLines: 0 })).toEqual({
      verdict: "redundant",
      flags: ["weak_dynamic", "redundant"],
    });
  });

  it("leaves a case no bug could be planted against to the static pass", () => {
    expect(verdictFor({ weakStatic: true, planted: 0, caught: 0, coveredLines: 2, uniqueLines: 0 })).toEqual({
      verdict: "weak_static",
      flags: ["weak_static"],
    });
  });
});

describe("caseBody", () => {
  const text = ["describe('rates', () => {", "  it('a', () => {", "    expect(1).toBe(1);", "  });", "  it('b', () => {", "    expect(2).toBe(2);", "  });", "});"].join("\n");
  const cases = [
    { name: "a", line: 2 },
    { name: "b", line: 5 },
  ];

  it("stops at the next case", () => {
    expect(caseBody(text, cases, 0)).toBe("  it('a', () => {\n    expect(1).toBe(1);\n  });");
  });

  it("runs to the end of the file for the last case", () => {
    expect(caseBody(text, cases, 1)).toMatch(/expect\(2\)/);
  });
});

describe("sourceLines", () => {
  it("keeps covered source lines and drops spec files and unhit lines", () => {
    const repo = { sources: ["src/**/*.ts"] } as RepoConfig;
    const map: CoverageMap = new Map([
      ["src/rates.ts", { path: "src/rates.ts", lines: new Map([[2, 1], [3, 0]]) }],
      ["src/rates.test.ts", { path: "src/rates.test.ts", lines: new Map([[1, 1]]) }],
    ]);
    expect([...sourceLines(repo, map)]).toEqual(["src/rates.ts:2"]);
  });
});

describe("the report", () => {
  const cases = [
    one({ case: "adds the rate", caught: 1, planted: 2, coveredLines: 3, durationMs: 400 }),
    one({ case: "leaves its arguments alone", verdict: "redundant", flags: ["weak_dynamic", "redundant"], planted: 2, coveredLines: 3, durationMs: 300 }),
    one({ case: "handles a high amount", verdict: "weak_dynamic", flags: ["weak_static", "weak_dynamic"], reason: "no-tautology: ...", planted: 2, coveredLines: 4, uniqueLines: 4, durationMs: 200 }),
  ];

  it("counts every flag, not only the verdict", () => {
    expect(totalsOf(cases)).toEqual({
      cases: 3,
      keeps: 1,
      weakStatic: 1,
      weakDynamic: 2,
      redundant: 1,
      planted: 6,
      caught: 1,
      wastedMs: 500,
    });
  });

  it("prints how many planted runs timed out and were not judged", () => {
    const cases = [one({ case: "a case", planted: 2, caught: 0, notJudged: 2 })];
    const totals = totalsOf(cases);
    expect(totals.notJudged).toBe(2);
    const markdown = auditMarkdown({
      startedAt: "x",
      endedAt: "x",
      durationMs: 1,
      deep: false,
      totals,
      repos: [{ repo: "r", runner: "vitest", granularity: "case", specs: 1, suiteLines: 2, auditedCases: cases, slowestSpecs: [] }],
    });
    expect(markdown).toContain("2 planted runs timed out and were not judged.");
  });

  it("leads with a sentence naming the count, the redundant share and the seconds", () => {
    const markdown = auditMarkdown({
      startedAt: "2026-09-19T00:00:00.000Z",
      endedAt: "2026-09-19T00:00:10.000Z",
      durationMs: 10_000,
      deep: false,
      totals: totalsOf(cases),
      repos: [{ repo: "audit-vitest", runner: "vitest", granularity: "case", specs: 1, suiteLines: 7, auditedCases: cases, slowestSpecs: [{ spec: "src/rates.test.ts", cases: 3, durationMs: 900 }] }],
    });
    expect(markdown).toContain("2 cases run code without checking it, 1 of them cover nothing the rest of the suite does not, and together they cost 0.5 seconds per run.");
    expect(markdown).toContain("| weak_dynamic, redundant | src/rates.test.ts:2 | leaves its arguments alone | 0/2 | 0/3 |");
    expect(markdown).toContain("- src/rates.test.ts: 0.9s over 3 cases");
    // The kept case is not in the table: the report is a list of findings.
    expect(markdown).not.toContain("| adds the rate |");
  });
});

const FIXTURES = resolve(import.meta.dirname, "..", "fixtures");
const config = loadConfig(join(FIXTURES, "covergen.fixtures.yaml"));
const log = createLogger({ level: "silent" });
const SOURCE = "src/rates.ts";

/** A copy of the audit fixture, with the config pointed at it. */
async function checkout(): Promise<RepoConfig> {
  const dir = await mkdtemp(join(tmpdir(), "covergen-audit-"));
  await cp(join(FIXTURES, "audit-vitest"), dir, { recursive: true });
  const repo = config.repos.find((r) => r.name === "audit-vitest") as RepoConfig;
  return { ...repo, root: dir, cwd: dir };
}

const result = (over: Partial<RunResult> = {}): RunResult => ({ ok: true, exitCode: 0, stdout: "", stderr: "", durationMs: 10, ...over });

/** A runner for planted-bug runs only: `answer` says what each run of a bug does. */
function bugRunner(answer: (n: number, opts: RunOptions) => Partial<RunResult>): { runner: Runner; runs: RunOptions[] } {
  const runs: RunOptions[] = [];
  const runner: Runner = {
    name: "vitest",
    preflight: async () => undefined,
    run: async (_repo, opts) => {
      runs.push(opts);
      return result(answer(runs.length, opts));
    },
    specPathFor: (_repo, rel) => rel,
  };
  return { runner, runs };
}

const ALL_LINES = [2, 3, 8, 9, 11].map((n) => `${SOURCE}:${n}`);
const UNCOMPILED = { ok: false, exitCode: 1, stderr: "SyntaxError: Unexpected token" };

describe("plantBugs", () => {
  const abort = watchForAbort({ on: () => undefined, off: () => undefined });

  it("records which bugs compiled and which of them the case failed on, by file-qualified id", async () => {
    const repo = await checkout();
    const pristine = await readFile(join(repo.cwd, SOURCE), "utf8");
    const { runner } = bugRunner((n) => (n === 2 ? { ok: false, exitCode: 1, stderr: "AssertionError" } : {}));
    const bugs = await plantBugs(repo, runner, "src/rates.test.ts", "a case", ALL_LINES, { max: 3, attempts: 9, abort }, 1000);
    expect(bugs).toEqual({
      planted: 3,
      caught: 1,
      plantedIds: ["src/rates.ts#m3-numeric", "src/rates.ts#m3-return", "src/rates.ts#m8-relational"],
      caughtIds: ["src/rates.ts#m3-return"],
      plantedLines: {
        "src/rates.ts#m3-numeric": lineFingerprint("  return Math.round(amount * (1 + rate));"),
        "src/rates.ts#m3-return": lineFingerprint("  return Math.round(amount * (1 + rate));"),
        "src/rates.ts#m8-relational": lineFingerprint("  if (amount > 1000) {"),
      },
    });
    expect(await readFile(join(repo.cwd, SOURCE), "utf8")).toBe(pristine);
  });

  it("does not count a timed-out mutant run as caught, and refills the slot", async () => {
    const repo = await checkout();
    const { runner } = bugRunner((n) =>
      n === 1 ? { ok: false, exitCode: 124, timedOut: true, stderr: "covergen: timed out" } : {},
    );
    const bugs = await plantBugs(repo, runner, "src/rates.test.ts", "a case", ALL_LINES, { max: 1, attempts: 3, abort }, 1000);

    expect(bugs.planted).toBe(1);
    expect(bugs.caught).toBe(0);
    expect(bugs.notJudged).toBe(1);
    expect(bugs.plantedIds).toEqual(["src/rates.ts#m3-return"]);
  });

  it("counts every timed-out run as not judged and plants none of them", async () => {
    const repo = await checkout();
    const { runner, runs } = bugRunner(() => ({ ok: false, exitCode: 124, timedOut: true, stderr: "covergen: timed out" }));
    const bugs = await plantBugs(repo, runner, "src/rates.test.ts", "a case", ALL_LINES, { max: 1, attempts: 2, abort }, 1000);

    expect(bugs).toMatchObject({ planted: 0, caught: 0, notJudged: 2, plantedIds: [], caughtIds: [] });
    expect(runs).toHaveLength(2);
  });

  it("puts back the exact bytes of a source that is not UTF-8", async () => {
    const repo = await checkout();
    const abs = join(repo.cwd, SOURCE);
    const bytes = Buffer.concat([await readFile(abs), Buffer.from("// caf\xe9\n", "latin1")]);
    await writeFile(abs, bytes);
    const bugs = await plantBugs(repo, bugRunner(() => ({})).runner, "src/rates.test.ts", undefined, ALL_LINES, { max: 1, attempts: 1, abort }, 1000);
    expect(bugs.planted).toBe(1);
    expect((await readFile(abs)).equals(bytes)).toBe(true);
  });

  it("takes the bug out at once on a signal, and plants no other", async () => {
    const repo = await checkout();
    const abs = join(repo.cwd, SOURCE);
    const pristine = await readFile(abs);
    let handler: ((signal: NodeJS.Signals) => void) | undefined;
    const watch = watchForAbort({ on: (_signal, h) => (handler = h), off: () => undefined });
    const inner = bugRunner(() => ({}));
    let after: Buffer | undefined;
    const runner: Runner = {
      ...inner.runner,
      run: async (r, o) => {
        const out = await inner.runner.run(r, o);
        handler?.("SIGTERM");
        after = await readFile(abs);
        return out;
      },
    };
    await expect(plantBugs(repo, runner, "src/rates.test.ts", undefined, ALL_LINES, { max: 3, attempts: 9, abort: watch }, 1000)).rejects.toThrow(Stopped);
    expect(inner.runs).toHaveLength(1);
    expect(after).toEqual(pristine);
    expect(await readFile(abs)).toEqual(pristine);
  });

  it("ends the whole audit on a signal in its first run, with no other run and no report", async () => {
    const repo = await checkout();
    let handler: ((signal: NodeJS.Signals) => void) | undefined;
    const abort = watchForAbort({ on: (_signal, h) => (handler = h), off: () => undefined });
    const { runner, runs } = bugRunner(() => (handler?.("SIGINT"), {}));
    await expect(runAudit({ config, repo, log, deep: false, limit: 0, runner, abort })).rejects.toThrow(Stopped);
    expect(runs).toHaveLength(1);
  });

  it("refills a slot a bug that did not compile wasted, the way the gate does", async () => {
    const repo = await checkout();
    // The first three bugs fail to parse. Before the refill, a max of 2 stopped
    // after two attempts and planted nothing.
    const { runner, runs } = bugRunner((n) => (n <= 3 ? UNCOMPILED : {}));
    const bugs = await plantBugs(repo, runner, "src/rates.test.ts", undefined, ALL_LINES, { max: 2, attempts: 6, abort }, 1000);
    expect(bugs.planted).toBe(2);
    expect(bugs.plantedIds).toEqual(["src/rates.ts#m8-condition", "src/rates.ts#m8-numeric"]);
    expect(bugs.plantedIds).not.toContain("src/rates.ts#m3-numeric");
    // A fingerprint for every bug that compiled, and none for the ones that did not.
    expect(Object.keys(bugs.plantedLines)).toEqual(bugs.plantedIds);
    expect(bugs.plantedLines["src/rates.ts#m3-numeric"]).toBeUndefined();
    expect(runs).toHaveLength(5);
  });

  it("stops refilling at the attempt bound when nothing compiles", async () => {
    const repo = await checkout();
    const { runner, runs } = bugRunner(() => UNCOMPILED);
    const bugs = await plantBugs(repo, runner, "src/rates.test.ts", undefined, ALL_LINES, { max: 2, attempts: 4, abort }, 1000);
    expect(bugs).toEqual({ planted: 0, caught: 0, plantedIds: [], caughtIds: [], plantedLines: {} });
    expect(runs).toHaveLength(4);
  });
});

describe("sortedKeys", () => {
  it("orders by path, then by line as a number", () => {
    expect(sortedKeys(["b.ts:1", "a.ts:10", "a.ts:9"])).toEqual(["a.ts:9", "a.ts:10", "b.ts:1"]);
  });
});

describe("runAudit warnings", () => {
  it("logs what the runner warns about before the first run", async () => {
    const repo = await checkout();
    const logged: { level: number; repo: string; msg: string }[] = [];
    const capture = pino({ level: "warn" }, { write: (line: string) => logged.push(JSON.parse(line) as (typeof logged)[number]) });
    const runner: Runner = {
      name: "bun",
      preflight: async () => undefined,
      warnings: async () => ["this bun is older than the one the coverage is proven on"],
      run: async () => {
        expect(logged.map((l) => [l.level, l.repo, l.msg])).toEqual([[40, repo.name, "this bun is older than the one the coverage is proven on"]]);
        return result();
      },
      specPathFor: (_repo, rel) => rel,
    };
    // The suite run returns no lcov, which ends the audit: the warning has to be out by then.
    await expect(runAudit({ config, repo, log: capture, deep: false, limit: 0, runner })).rejects.toThrow(/suite coverage run/);
  });

  it("keeps the warning in the report and markdown even when the log level hides warn", async () => {
    const repo = await checkout();
    const lcovPath = join(repo.cwd, "suite.info");
    await writeFile(lcovPath, "SF:src/rates.ts\nDA:2,1\nend_of_record\n", "utf8");
    const warning = "bun 1.3.7 is older than 1.4.5";
    const runner: Runner = {
      name: "bun",
      preflight: async () => undefined,
      warnings: async () => [warning],
      unprovenCoverage: undefined,
      run: async () => result({ lcovPath }),
      specPathFor: (_repo, rel) => rel,
    };
    const report = await runAudit({ config, repo, log: pino({ level: "error" }), deep: false, limit: 0, runner });

    expect(report.warnings).toEqual([warning]);
    expect(auditMarkdown(report)).toContain(`WARNING: ${warning}`);
    expect(JSON.parse(JSON.stringify(report)).warnings).toEqual([warning]);
  });
});

describe("runAudit evidence", () => {
  /** Each case of the fixture covers fixed lines, and only the first one notices a planted bug. */
  const COVERS: Record<string, number[]> = {
    "adds the rate and rounds": [2, 3],
    "leaves its arguments alone": [2, 3],
    "handles a high amount": [8, 9, 11],
    "exports the rate helpers": [],
  };

  async function audit(): Promise<AuditReport> {
    const repo = await checkout();
    const lcov = async (lines: number[]): Promise<string> => {
      const path = join(repo.cwd, "coverage", "lcov.info");
      await mkdir(join(repo.cwd, "coverage"), { recursive: true });
      await writeFile(path, [`SF:${SOURCE}`, ...lines.map((n) => `DA:${n},1`), "end_of_record", ""].join("\n"), "utf8");
      return path;
    };
    const runner: Runner = {
      name: "vitest",
      preflight: async () => undefined,
      listCases: async () => [
        { name: "adds the rate and rounds", line: 13 },
        { name: "leaves its arguments alone", line: 19 },
        { name: "handles a high amount", line: 26 },
        { name: "exports the rate helpers", line: 32 },
      ],
      run: async (_repo, opts) => {
        if (opts.coverage) return result({ lcovPath: await lcov(opts.caseFilter ? (COVERS[opts.caseFilter] ?? []) : [2, 3, 8, 9, 11]) });
        return opts.caseFilter === "adds the rate and rounds" ? result({ ok: false, exitCode: 1, stderr: "AssertionError" }) : result();
      },
      specPathFor: (_repo, rel) => rel,
    };
    return runAudit({ config, repo, log, deep: false, limit: 0, runner });
  }

  it("records each judged case's covered lines and its planted and caught bug ids", async () => {
    const cases = (await audit()).repos[0]?.auditedCases ?? [];
    const by = (name: string): AuditedCase | undefined => cases.find((c) => c.case === name);
    expect(by("adds the rate and rounds")).toMatchObject({
      verdict: "keeps",
      covered: ["src/rates.ts:2", "src/rates.ts:3"],
      plantedIds: ["src/rates.ts#m3-numeric", "src/rates.ts#m3-return"],
      caughtIds: ["src/rates.ts#m3-numeric", "src/rates.ts#m3-return"],
    });
    expect(by("leaves its arguments alone")).toMatchObject({
      verdict: "redundant",
      covered: ["src/rates.ts:2", "src/rates.ts:3"],
      plantedIds: ["src/rates.ts#m3-numeric", "src/rates.ts#m3-return"],
      caughtIds: [],
    });
    const high = by("handles a high amount");
    expect(high?.covered).toEqual(["src/rates.ts:8", "src/rates.ts:9", "src/rates.ts:11"]);
    expect(high?.plantedIds).toHaveLength(config.mutation.max_mutants);
    expect(Object.keys(high?.plantedLines ?? {})).toEqual(high?.plantedIds);
    expect(high?.caught).toBe(0);
  });

  it("leaves the markdown byte-identical: the evidence goes to the JSON only", async () => {
    const report = await audit();
    const bare: AuditReport = {
      ...report,
      repos: report.repos.map((r) => ({ ...r, auditedCases: r.auditedCases.map(({ covered: _c, plantedIds: _p, caughtIds: _k, plantedLines: _l, ...rest }) => rest) })),
    };
    expect(report.repos[0]?.auditedCases.some((c) => c.covered !== undefined)).toBe(true);
    expect(report.repos[0]?.auditedCases.some((c) => c.plantedLines !== undefined)).toBe(true);
    expect(auditMarkdown(report)).toBe(auditMarkdown(bare));
  });
});
