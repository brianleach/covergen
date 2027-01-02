/**
 * The gap gate on a temp copy of fixtures/audit-gaps, with no toolchain: a stub
 * runner lists cases with the real lister and answers each run from what is on
 * disk at that moment, so a planted bug and a spliced case are both seen. What
 * is real is the fixture's text, the splice, the rules, the planted bug and
 * every restore.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Stopped, watchForAbort, type SignalSource } from "./abort.js";
import { findRepo, loadConfig } from "./config.js";
import { addedCase, evaluateAddedCase, focusOrSkip, outsideCase, type GapGateArgs, type GapGateResult } from "./gap-gate.js";
import { evaluate } from "./gate.js";
import { mutantsById, type ReplantedMutant } from "./replant.js";
import { casesIn, jsCases } from "./runners/cases.js";
import type { Candidate, CoverageMap, RepoConfig, RunOptions, RunResult, Runner } from "./types.js";

const FIXTURES = resolve(import.meta.dirname, "..", "fixtures");
const config = loadConfig(join(FIXTURES, "covergen.fixtures.yaml"));
const SOURCE = "src/parking.ts";
const SPEC = "src/parking.test.ts";
const CLEAN = readFileSync(join(FIXTURES, "audit-gaps", SOURCE), "utf8");
const SPEC_TEXT = readFileSync(join(FIXTURES, "audit-gaps", SPEC), "utf8");
/** The bug nothing in the fixture's suite catches. */
const BUG = `${SOURCE}#m5-numeric`;
const NAME = "stops a fee of exactly 21 at the limit";
/** Runs only lines the suite already runs: line 5 with a fee of 21. */
const GOOD = `it("${NAME}", () => {\n  expect(parkingFee(7)).toBe(20);\n});`;
/** Every line of both sources, which the fixture's suite covers. */
const ALL_LINES = [2, 3, 4, 5, 6, 7].map((n) => `${SOURCE}:${n}`);

/** The cases the fixture's spec has. */
const EXISTING = ["charges by the hour", "stops at the daily limit"];

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function checkout(): Promise<RepoConfig> {
  const dir = await mkdtemp(join(tmpdir(), "covergen-gap-gate-"));
  dirs.push(dir);
  await cp(join(FIXTURES, "audit-gaps"), dir, { recursive: true });
  return { ...findRepo(config, "audit-gaps"), root: dir, cwd: dir };
}

const result = (over: Partial<RunResult> = {}): RunResult => ({ ok: true, exitCode: 0, stdout: "", stderr: "", durationMs: 10, ...over });
const FAILED: Partial<RunResult> = { ok: false, exitCode: 1, stderr: "AssertionError: expected 21 to be 20" };

interface Call extends RunOptions {
  /** True when the source on disk held a planted bug during this run. */
  planted: boolean;
  /** The spec as this run found it. */
  spec: string;
}

interface Script {
  /** Answers a run without coverage. Default: fail when a bug is planted and the run is not of an existing case alone. */
  answer?: (call: Call, nth: number) => Partial<RunResult>;
  /** Lines the suite's coverage run reports. Default: every line. */
  covers?: string[];
  /** The suite's coverage run result, lcov aside. */
  suite?: Partial<RunResult>;
  /** Lines one existing case covers when run alone with coverage. Default: every line. */
  caseCovers?: (call: Call) => string[];
  /** The result of one existing case run alone with coverage, lcov aside. */
  caseRun?: (call: Call) => Partial<RunResult>;
}

function stub(repo: RepoConfig, script: Script = {}): { runner: Runner; calls: Call[] } {
  const calls: Call[] = [];
  const runner: Runner = {
    name: "vitest",
    preflight: async () => undefined,
    listCases: (r, spec) => casesIn(r, spec, jsCases),
    run: async (_repo, opts) => {
      const call: Call = { ...opts, planted: (await readFile(join(repo.cwd, SOURCE), "utf8")) !== CLEAN, spec: await readFile(join(repo.cwd, SPEC), "utf8") };
      calls.push(call);
      if (opts.coverage) {
        const dir = join(repo.cwd, "coverage");
        await mkdir(dir, { recursive: true });
        const one = opts.caseFilter !== undefined;
        const keys = one ? (script.caseCovers?.(call) ?? ALL_LINES) : (script.covers ?? ALL_LINES);
        const lines = keys.map((key) => `DA:${key.slice(key.lastIndexOf(":") + 1)},1`);
        await writeFile(join(dir, "lcov.info"), [`SF:${SOURCE}`, ...lines, "end_of_record", ""].join("\n"), "utf8");
        return result({ lcovPath: join(dir, "lcov.info"), ...(one ? script.caseRun?.(call) : script.suite) });
      }
      const nth = calls.filter((c) => !c.coverage).length;
      return result(script.answer ? script.answer(call, nth) : call.planted && !EXISTING.includes(opts.caseFilter ?? "") ? FAILED : {});
    },
    specPathFor: (_repo, rel) => rel,
  };
  return { runner, calls };
}

/** Stands in for `process`, so no test installs a real handler. */
function fakeSignals(): { source: SignalSource; fire: (signal: NodeJS.Signals) => void } {
  const handlers = new Map<NodeJS.Signals, (signal: NodeJS.Signals) => void>();
  return {
    source: { on: (s, h) => handlers.set(s, h), off: (s) => handlers.delete(s) },
    fire: (signal) => handlers.get(signal)?.(signal),
  };
}

async function bugOf(repo: RepoConfig): Promise<ReplantedMutant> {
  const found = await mutantsById(repo, [BUG]);
  return found.mutants[0] as ReplantedMutant;
}

async function gate(repo: RepoConfig, runner: Runner, over: Partial<GapGateArgs> = {}): Promise<GapGateResult> {
  return evaluateAddedCase({
    repo,
    runner,
    spec: SPEC,
    code: GOOD,
    bug: await bugOf(repo),
    suiteBefore: new Set(ALL_LINES),
    opts: { k: 3, timeoutMs: 1000 },
    bugTimeoutMs: 1000,
    suiteTimeoutMs: 1000,
    abort: watchForAbort(fakeSignals().source),
    aside: () => {
      throw new Error("nothing is put aside here");
    },
    ...over,
  });
}

/** Both files the gate changes are as the fixture has them. */
async function untouched(repo: RepoConfig): Promise<void> {
  expect(await readFile(join(repo.cwd, SPEC), "utf8")).toBe(SPEC_TEXT);
  expect(await readFile(join(repo.cwd, SOURCE), "utf8")).toBe(CLEAN);
}

describe("a person's edit while the gate has the spec", () => {
  const NOTE = "// my uncommitted note\n";
  const save = (repo: RepoConfig): void => writeFileSync(join(repo.cwd, SPEC), `${NOTE}${readFileSync(join(repo.cwd, SPEC), "utf8")}`);

  it("stays, without the case, when it was saved while the case was in the file", async () => {
    const repo = await checkout();
    const { runner } = stub(repo, { answer: (call, nth) => (nth === 1 && save(repo), call.planted && !EXISTING.includes(call.caseFilter ?? "") ? FAILED : {}) });
    expect(await gate(repo, runner)).toMatchObject({ status: "not_judged", error: `${SPEC} was edited while the case was being judged` });
    expect(await readFile(join(repo.cwd, SPEC), "utf8")).toBe(`${NOTE}${SPEC_TEXT}`);
  });

  it("is put aside when the case cannot be taken out of it, and the gate goes no further", async () => {
    const repo = await checkout();
    let saved = "";
    const { runner, calls } = stub(repo, {
      // The last run with the case in the file before it is taken out for a while.
      answer: (call) => {
        if (call.planted && call.caseFilter === EXISTING[1]) writeFileSync(join(repo.cwd, SPEC), (saved = call.spec.replaceAll('"', "'")));
        return call.planted && !EXISTING.includes(call.caseFilter ?? "") ? FAILED : {};
      },
    });
    const aside: string[] = [];
    expect((await gate(repo, runner, { aside: (content) => aside.push(content.toString()) })).status).toBe("not_judged");
    expect(saved).toContain(NAME);
    expect(aside).toEqual([saved]);
    await untouched(repo);
    expect(calls.some((c) => c.coverage && c.caseFilter === undefined)).toBe(false);
  });

  it("is not written over by putting the case back in", async () => {
    const repo = await checkout();
    let saved = false;
    const { runner } = stub(repo, {
      caseRun: (call) => {
        if (!saved && !call.spec.includes(NAME)) save(repo);
        saved ||= !call.spec.includes(NAME);
        return {};
      },
    });
    expect((await gate(repo, runner)).status).toBe("not_judged");
    expect(saved).toBe(true);
    expect(await readFile(join(repo.cwd, SPEC), "utf8")).toBe(`${NOTE}${SPEC_TEXT}`);
  });

  it("is not written over when it was saved just before the case went in", async () => {
    const repo = await checkout();
    const { runner } = stub(repo);
    const list = runner.listCases as NonNullable<Runner["listCases"]>;
    let lists = 0;
    runner.listCases = async (...args) => {
      const cases = await list(...args);
      if ((lists += 1) === 1) save(repo);
      return cases;
    };
    expect((await gate(repo, runner)).status).toBe("not_judged");
    expect(await readFile(join(repo.cwd, SPEC), "utf8")).toBe(`${NOTE}${SPEC_TEXT}`);
  });
});

describe("addedCase", () => {
  const before = [
    { name: "a", line: 1 },
    { name: "b", line: 5 },
  ];
  it("names the one case a file gained", () => {
    expect(addedCase(before, [...before, { name: "c", line: 9 }])).toEqual({ name: "c" });
  });
  it("refuses none, two, a renamed case and a name already taken", () => {
    expect(addedCase(before, before)).toEqual({ error: "the reply has to add exactly one test case, and the file gained 0" });
    expect(addedCase(before, [...before, { name: "c", line: 9 }, { name: "d", line: 12 }])).toEqual({ error: "the reply has to add exactly one test case, and the file gained 2" });
    expect(addedCase(before, [{ name: "a", line: 1 }, { name: "z", line: 5 }, { name: "c", line: 9 }])).toEqual({ error: 'an existing case no longer has its name: "b"' });
    expect(addedCase(before, [...before, { name: "b", line: 9 }])).toEqual({ error: 'the added case is named "b", which another case in the file already is' });
  });
  it("refuses a name a filter cannot tell apart from an existing one", () => {
    const had = [
      { name: "charges by the hour", line: 1 },
      { name: "stops (at) the limit", line: 5 },
    ];
    const clash = (name: string): unknown => addedCase(had, [...had, { name, line: 9 }]);
    const error = (name: string, old: string): unknown => ({ error: `the added case is named "${name}", which a name filter cannot tell apart from the existing case "${old}": one name contains or matches the other` });
    // The new name contains an old one, so the old name's filter runs both.
    expect(clash("charges by the hour, also at 21")).toEqual(error("charges by the hour, also at 21", "charges by the hour"));
    // An old name contains the new one, so the new name's filter runs both.
    expect(clash("by the hour")).toEqual(error("by the hour", "charges by the hour"));
    // Read as a pattern, the old name matches the new one, and the other way round.
    expect(clash("stops at the limit")).toEqual(error("stops at the limit", "stops (at) the limit"));
    expect(clash("charges .* hour")).toEqual(error("charges .* hour", "charges by the hour"));
    expect(clash("stops a fee of 21")).toEqual({ name: "stops a fee of 21" });
    // A name that is not a valid pattern is compared as text only.
    expect(clash("fee of 21 (capped")).toEqual({ name: "fee of 21 (capped" });
  });
});

describe("evaluateAddedCase", () => {
  it("accepts a case that covers no new line, which the unit gate still refuses", async () => {
    const repo = await checkout();
    const { runner, calls } = stub(repo);
    const accepted = await gate(repo, runner);
    expect(accepted).toMatchObject({ status: "accepted", caseName: NAME });
    expect([...(accepted.suiteLines ?? [])]).toEqual(ALL_LINES);
    // Three runs alone, one with the bug planted, each existing case alone with the
    // bug planted, then without the new case and with it, one of the whole suite.
    const spliced = (c: Call): boolean => c.spec.endsWith(`${GOOD}\n`);
    expect(calls.map((c) => [c.files.join(), c.caseFilter, c.coverage, c.planted, spliced(c)])).toEqual([
      [SPEC, NAME, false, false, true],
      [SPEC, NAME, false, false, true],
      [SPEC, NAME, false, false, true],
      [SPEC, NAME, false, true, true],
      [SPEC, "charges by the hour", false, true, true],
      [SPEC, "stops at the daily limit", false, true, true],
      [SPEC, "charges by the hour", true, false, false],
      [SPEC, "stops at the daily limit", true, false, false],
      [SPEC, "charges by the hour", true, false, true],
      [SPEC, "stops at the daily limit", true, false, true],
      ["", undefined, true, false, true],
    ]);
    expect(calls.filter((c) => !spliced(c)).every((c) => c.spec === SPEC_TEXT)).toBe(true);
    await untouched(repo);

    const baseline: CoverageMap = new Map([[SOURCE, { path: SOURCE, lines: new Map([2, 3, 4, 5, 6, 7].map((n) => [n, 1])) }]]);
    const candidate = { id: "c", hash: "h", specPath: SPEC, code: GOOD, wholeFile: false, status: "generated", attempts: 1, history: [] } as unknown as Candidate;
    const unit = await evaluate({ repo, runner: stub(repo).runner, candidate, baseline, sourceRel: SOURCE, opts: { k: 3, timeoutMs: 1000 }, abort: watchForAbort(fakeSignals().source) });
    expect(unit).toMatchObject({ status: "no_coverage_gain", error: "passed but covered no new lines" });
    await untouched(repo);
  });

  it("refuses a case that breaks a rule, before anything is written or run", async () => {
    const repo = await checkout();
    const { runner, calls } = stub(repo);
    const refused = await gate(repo, runner, { code: `it("${NAME}", () => {\n  parkingFee(7);\n});` });
    expect(refused.status).toBe("rule_violation");
    expect(refused.error).toContain("has-assertion");
    expect(calls).toEqual([]);
    await untouched(repo);
  });

  it.each([
    ["two cases", `${GOOD}\n\nit("and another", () => {\n  expect(parkingFee(8)).toBe(20);\n});`, "the file gained 2"],
    ["no case", "expect(parkingFee(7)).toBe(20);", "the file gained 0"],
    ["a name already taken", GOOD.replace(NAME, "charges by the hour"), 'the added case is named "charges by the hour"'],
  ])("refuses a reply that adds %s", async (_what, code, error) => {
    const repo = await checkout();
    const { runner, calls } = stub(repo);
    const refused = await gate(repo, runner, { code });
    expect(refused.status).toBe("not_one_case");
    expect(refused.error).toContain(error);
    expect(calls).toEqual([]);
    await untouched(repo);
  });

  it("refuses when an existing case no longer has its name with the reply in place", async () => {
    const repo = await checkout();
    const { runner, calls } = stub(repo);
    let listed = 0;
    const lister: Runner = {
      ...runner,
      listCases: async (r, spec) => {
        const cases = await casesIn(r, spec, jsCases);
        listed += 1;
        return listed === 1 ? cases : cases.map((c) => (c.name === "charges by the hour" ? { ...c, name: "charges" } : c));
      },
    };
    const refused = await gate(repo, lister);
    expect(refused).toMatchObject({ status: "not_one_case", error: 'an existing case no longer has its name: "charges by the hour"' });
    expect(calls).toEqual([]);
    await untouched(repo);
  });

  it("refuses a file the runner's own check rejects", async () => {
    const repo = await checkout();
    const { runner, calls } = stub(repo);
    const refused = await gate(repo, { ...runner, checkSpec: async () => "not formatted" });
    expect(refused).toMatchObject({ status: "build_failed", error: "not formatted" });
    expect(calls).toEqual([]);
    await untouched(repo);
  });

  it("refuses when a validate command fails with the case in place", async () => {
    const repo = { ...(await checkout()), validate: [["npx", "tsc"]] };
    const { runner, calls } = stub(repo);
    const seen: string[] = [];
    const refused = await gate(repo, runner, {
      exec: async (cmd, opts) => {
        seen.push(await readFile(join(opts.cwd, SPEC), "utf8"));
        return { exitCode: 2, stdout: "", stderr: "TS2304: Cannot find name", durationMs: 1 };
      },
    });
    expect(refused.status).toBe("build_failed");
    expect(refused.error).toContain("validation command failed (npx tsc)");
    expect(seen[0]?.endsWith(`${GOOD}\n`)).toBe(true);
    expect(calls).toEqual([]);
    await untouched(repo);
  });

  it("refuses a case that fails on the code as it is", async () => {
    const repo = await checkout();
    const { runner, calls } = stub(repo, { answer: () => FAILED });
    const refused = await gate(repo, runner);
    expect(refused.status).toBe("test_failed");
    expect(calls).toHaveLength(1);
    await untouched(repo);
  });

  it("refuses a case that passes once and then fails", async () => {
    const repo = await checkout();
    const { runner, calls } = stub(repo, { answer: (call, nth) => (nth === 3 || call.planted ? FAILED : {}) });
    const refused = await gate(repo, runner);
    expect(refused.status).toBe("flaky");
    expect(calls).toHaveLength(3);
    await untouched(repo);
  });

  it("refuses a case that still passes with the bug planted", async () => {
    const repo = await checkout();
    const { runner, calls } = stub(repo, { answer: () => ({}) });
    const refused = await gate(repo, runner);
    expect(refused).toMatchObject({ status: "bug_missed", error: "the test still passed with the bug planted (line 5, numeric: 20 to 21)" });
    expect(calls.map((c) => c.planted)).toEqual([false, false, false, true]);
    await untouched(repo);
  });

  it("refuses a failure with the bug planted that is a compile error", async () => {
    const repo = await checkout();
    const { runner, calls } = stub(repo, { answer: (call) => (call.planted ? { ok: false, exitCode: 1, stderr: "SyntaxError: Unexpected token" } : {}) });
    const refused = await gate(repo, runner);
    expect(refused.status).toBe("bug_not_compiled");
    expect(calls).toHaveLength(4);
    await untouched(repo);
  });

  it("leaves a timed-out run with the bug planted unjudged", async () => {
    const repo = await checkout();
    const { runner } = stub(repo, { answer: (call) => (call.planted ? { ...FAILED, timedOut: true } : {}) });
    expect((await gate(repo, runner)).status).toBe("not_judged");
    await untouched(repo);
  });

  it.each([
    ["it.only", GOOD.replace("it(", "it.only(")],
    ["describe.only around it", `describe.only("at the limit", () => {\n  ${GOOD.replace(/\n/g, "\n  ")}\n});`],
    ["it.skip, in a repo that turned the skip rule off", GOOD.replace("it(", "it.skip(")],
    ["a skip inside the case, in such a repo", GOOD.replace("  expect", "  it.skip;\n  expect")],
  ])("refuses a reply that focuses or skips, on its spelling and before any run: %s", async (_what, code) => {
    const repo = { ...(await checkout()), disableRules: ["no-skipped-tests"] };
    const { runner, calls } = stub(repo);
    const refused = await gate(repo, runner, { code });
    expect(refused.status).toBe("focused_or_skipped");
    expect(refused.error).toMatch(/^the reply has `(it|describe)\.(only|skip)`, and a reply must not focus or skip any test$/);
    expect(calls).toEqual([]);
    await untouched(repo);
  });

  it.each([
    ["a call at the top of the file", `parkingFee(2);\n\n${GOOD}`, "1 line of the reply is not part of the case, the first being `parkingFee(2);`"],
    ["a setup hook", `beforeEach(() => {\n  parkingFee(2);\n});\n\n${GOOD}`, "3 lines of the reply are not part of the case, the first being `beforeEach(() => {`"],
    ["an import", `import { receiptLine } from "./receipt.js";\n${GOOD}`, "the first being `import { receiptLine } from \"./receipt.js\";`"],
    ["a block around the case", `describe("at the limit", () => {\n  ${GOOD.replace(/\n/g, "\n  ")}\n});`, "2 lines of the reply are not part of the case, the first being `describe(\"at the limit\", () => {`"],
    ["a call after the case", `${GOOD}\n\nparkingFee(10);`, "the first being `parkingFee(10);`"],
  ])("refuses a reply with anything outside its one case, before any run: %s", async (_what, code, why) => {
    const repo = await checkout();
    const { runner, calls } = stub(repo);
    const refused = await gate(repo, runner, { code });
    expect(refused.status).toBe("outside_case");
    expect(refused.error).toContain(why);
    expect(calls).toEqual([]);
    await untouched(repo);
  });

  it("accepts a case with blank lines and a comment inside it, which are part of the case", async () => {
    const repo = await checkout();
    const { runner } = stub(repo);
    const code = GOOD.replace("  expect", "  // the limit itself\n\n  expect");
    expect((await gate(repo, runner, { code })).status).toBe("accepted");
    await untouched(repo);
  });

  /**
   * What a focused case does in every runner: the other cases of the file stop
   * running, and nothing fails. Here under a spelling the text check does not
   * know, so the measurement is what refuses it.
   */
  const focused = (call: Call): string[] => (call.spec !== SPEC_TEXT ? [`${SOURCE}:2`] : ALL_LINES);

  it("refuses a reply that stops the existing cases running, whatever it is spelled as", async () => {
    const repo = await checkout();
    const { runner, calls } = stub(repo, { caseCovers: focused });
    const refused = await gate(repo, runner);
    expect(refused.status).toBe("cases_silenced");
    expect(refused.error).toContain(`the existing case "charges by the hour" no longer runs as it did: run alone it stopped covering ${SOURCE}:3`);
    // Refused before the whole suite is run.
    expect(calls.filter((c) => c.files.length === 0)).toEqual([]);
    await untouched(repo);
  });

  it("refuses a reply whose case an existing name's filter also runs, which the lister cannot see", async () => {
    const repo = await checkout();
    // A block around the new case carries an old name: the old name's filter now
    // runs the new case, so with the bug planted that run fails.
    const { runner, calls } = stub(repo, { answer: (call) => (call.planted ? FAILED : {}), caseCovers: () => ALL_LINES });
    const refused = await gate(repo, runner);
    expect(refused.status).toBe("not_one_case");
    expect(refused.error).toContain('the name filter for the existing case "charges by the hour" also runs the new case');
    expect(calls.filter((c) => c.coverage)).toEqual([]);
    await untouched(repo);
  });

  it("leaves a reply unjudged when an existing case times out, with the bug planted or alone", async () => {
    const repo = await checkout();
    const slow = { ...FAILED, timedOut: true };
    const planted = stub(repo, { answer: (call) => (call.planted && call.caseFilter !== NAME ? slow : call.planted ? FAILED : {}) });
    expect(await gate(repo, planted.runner)).toMatchObject({ status: "not_judged", error: expect.stringContaining('the existing case "charges by the hour" timed out with the bug planted') });
    const alone = stub(repo, { caseRun: (call) => (call.spec !== SPEC_TEXT ? slow : {}) });
    expect(await gate(repo, alone.runner)).toMatchObject({ status: "not_judged", error: expect.stringContaining('the existing case "charges by the hour" timed out when run alone') });
    await untouched(repo);
  });

  it("refuses a reply an existing case no longer passes with", async () => {
    const repo = await checkout();
    const { runner } = stub(repo, { caseRun: (call) => (call.spec !== SPEC_TEXT && call.caseFilter === "stops at the daily limit" ? FAILED : {}) });
    const refused = await gate(repo, runner);
    expect(refused.status).toBe("cases_silenced");
    expect(refused.error).toContain('the existing case "stops at the daily limit" no longer passes when run alone');
    await untouched(repo);
  });

  it("does not hold a case that already failed alone against the reply", async () => {
    const repo = await checkout();
    const { runner } = stub(repo, { caseRun: (call) => (call.caseFilter === "stops at the daily limit" ? FAILED : {}) });
    expect((await gate(repo, runner)).status).toBe("accepted");
    await untouched(repo);
  });

  it("refuses a case the whole suite fails with", async () => {
    const repo = await checkout();
    const { runner } = stub(repo, { suite: { ok: false, exitCode: 1, stderr: "1 failed" } });
    const refused = await gate(repo, runner);
    expect(refused).toMatchObject({ status: "suite_broken", error: "1 failed" });
    await untouched(repo);
  });

  it("refuses a case the suite covers fewer lines with", async () => {
    const repo = await checkout();
    const { runner } = stub(repo, { covers: ALL_LINES.filter((key) => !key.endsWith(":3")) });
    const refused = await gate(repo, runner);
    expect(refused).toMatchObject({ status: "coverage_lost", error: `the suite no longer covers ${SOURCE}:3` });
    await untouched(repo);
  });

  it("refuses when the suite run writes no coverage to compare", async () => {
    const repo = await checkout();
    const { runner } = stub(repo, { suite: { lcovPath: undefined } });
    expect((await gate(repo, runner)).status).toBe("coverage_lost");
    await untouched(repo);
  });

  it("puts the spec and the source back when a signal arrives with the bug planted", async () => {
    const repo = await checkout();
    const signals = fakeSignals();
    const watch = watchForAbort(signals.source);
    const during: string[] = [];
    const { runner } = stub(repo, {
      answer: (call) => {
        if (!call.planted) return {};
        signals.fire("SIGTERM");
        during.push(readFileSync(join(repo.cwd, SPEC), "utf8"), readFileSync(join(repo.cwd, SOURCE), "utf8"));
        return FAILED;
      },
    });
    // The handler has put both files back before the run returns, and nothing is accepted on runs it spoiled.
    await expect(gate(repo, runner, { abort: watch })).rejects.toBeInstanceOf(Stopped);
    expect(during).toEqual([SPEC_TEXT, CLEAN]);
    await untouched(repo);
  });
});

describe("focusOrSkip", () => {
  it.each([
    ['it.only("x", () => {})', "vitest", "it.only"],
    ['test.skip("x", () => {})', "jest", "test.skip"],
    ['describe.concurrent.only("x", () => {})', "vitest", "describe.concurrent.only"],
    ['it.skipIf(true)("x", () => {})', "vitest", "it.skipIf"],
    ['test.todo("x")', "bun", "test.todo"],
    ['it["only"]("x", () => {})', "vitest", 'it["only"]'],
    ['fit("x", () => {})', "jest", "fit("],
    ['xdescribe("x", () => {})', "jest", "xdescribe("],
    ['test("x", (t) => {\n  t.skip();\n})', "node-test", "t.skip("],
    ["@pytest.mark.skip\ndef test_x():\n    pass", "pytest", "pytest.mark.skip"],
    ["def test_x():\n    pytest.skip('later')", "pytest", "pytest.skip"],
    ["@pytest.mark.xfail\ndef test_x():\n    pass", "pytest", "pytest.mark.xfail"],
    ["#[test]\n#[ignore]\nfn x() {}", "cargo", "#[ignore"],
    ['it "x" do\n  skip "later"\nend', "rspec", "skip"],
    ['it "x", focus: true do\nend', "rspec", "focus: true"],
    ['fit "x" do\nend', "rspec", 'fit "'],
    ['it "x", :skip do\nend', "rspec", ":skip"],
  ] as const)("finds %j for %s", (code, runner, hit) => {
    expect(focusOrSkip(code, runner)).toBe(hit);
  });

  it.each([
    ['it("skips nothing and runs only once", () => {\n  expect(parkingFee(7)).toBe(20);\n});', "vitest"],
    ['it("reads the skip field", () => {\n  expect(page({ skip: 10, only: true }).skip).toBe(10);\n});', "vitest"],
    ['it("fits", () => {\n  const fit = curve.fit;\n  expect(list.todo.only).toBe(1);\n});', "jest"],
    ["def test_skip_count():\n    assert pager.skip == 10", "pytest"],
    ['func TestX(t *testing.T) {\n\tif runtime.GOOS != "linux" {\n\t\tt.Skip("linux only")\n\t}\n}', "go"],
  ] as const)("finds nothing in %j", (code, runner) => {
    expect(focusOrSkip(code, runner)).toBeUndefined();
  });
});

describe("outsideCase", () => {
  const withCase = `${SPEC_TEXT.trimEnd()}\n\n${GOOD}\n`;
  const line = withCase.split("\n").findIndex((l) => l.startsWith(`it("${NAME}"`)) + 1;

  it("finds nothing when the file gained only the case", () => {
    expect(outsideCase(SPEC, SPEC_TEXT, withCase, line)).toBeUndefined();
  });

  it("says so when the case cannot be bounded as a block", () => {
    expect(outsideCase(SPEC, SPEC_TEXT, withCase, 0)).toContain("could not be bounded as one block");
    expect(outsideCase("spec/parking_spec.rb", "", 'it("x") { expect(1).to eq(1) }\n', 1)).toContain("could not be bounded as one block");
  });

  it("reports a line of the original that the reply changed", () => {
    const changed = withCase.replace("toBe(6)", "toBe(7)");
    expect(outsideCase(SPEC, SPEC_TEXT, changed, line)).toBe("lines of the reply are not part of the case, the first being `expect(parkingFee(2)).toBe(7);`");
  });
});
