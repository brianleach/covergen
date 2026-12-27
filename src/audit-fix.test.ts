/**
 * audit --fix end to end on a temp copy of the audit fixture, with no model, no
 * toolchain, no git and no gh. A scripted generator returns canned rewrites in
 * order, a stub runner lists cases with the real case lister and decides each
 * run by which rewrite sits in the spec file at that moment (running the
 * fixture's source as it stands, a planted bug included, against that
 * rewrite's assertions), a fake command executor stands in for git, and a fake
 * signal source delivers the abort. What is real is the plan, the rewrite gate,
 * the repair loop, the writes, the removal proof, the journal and every restore.
 */

import { cp, mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { watchForAbort, type AbortWatch, type SignalSource } from "./abort.js";
import type { AuditReport, AuditedCase } from "./audit.js";
import { AuditFixRefused, auditFixLines, planFixes, runAuditFix, type AuditFixSummary } from "./audit-fix.js";
import { auditCommand, EXIT_ERROR, EXIT_NONE_ACCEPTED, EXIT_OK, type AuditOpts } from "./cli.js";
import { auditMarkdown } from "./audit.js";
import { findRepo, loadConfig, stateDirFor, type Config } from "./config.js";
import type { GitExecResult } from "./git.js";
import { journalPath, newJournal, readJournal, sourceFileHash, specFileHash, writeJournal, type RunJournal } from "./journal.js";
import { createLimits } from "./limits.js";
import { createLogger } from "./logger.js";
import type { CmdExec } from "./pr.js";
import { planRemovals, type RemovalOutcome } from "./removal.js";
import { createBunRunner } from "./runners/bun.js";
import { casesIn, jsCases } from "./runners/cases.js";
import { ALLOW_UNPROVEN_COVERAGE_ENV, coverageRefusal } from "./runners/index.js";
import type { PromptBlocks, PromptMessage, RepoConfig, RunOptions, RunResult, Runner } from "./types.js";

const log = createLogger({ level: "silent" });
const FIXTURES = resolve(import.meta.dirname, "..", "fixtures");
const baseConfig = loadConfig(join(FIXTURES, "covergen.fixtures.yaml"));
const VITEST = findRepo(baseConfig, "audit-vitest");
const SPEC = "src/rates.test.ts";
const SOURCE = "src/rates.ts";
const HIGH = "handles a high amount";
const EXPORTS = "exports the rate helpers";
const REDUNDANT = "leaves its arguments alone";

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

/** The four cases of fixtures/audit-vitest with the evidence brief 54's audit records. */
const keeps = one({ caught: 1, planted: 2, coveredLines: 2, durationMs: 400, covered: ["src/rates.ts:2", "src/rates.ts:3"], plantedIds: ["src/rates.ts#m3-numeric", "src/rates.ts#m3-return"], caughtIds: ["src/rates.ts#m3-numeric"] });
const redundant = one({ case: REDUNDANT, line: 19, verdict: "redundant", flags: ["weak_dynamic", "redundant"], planted: 2, coveredLines: 2, durationMs: 300, covered: ["src/rates.ts:2", "src/rates.ts:3"], plantedIds: ["src/rates.ts#m3-numeric", "src/rates.ts#m3-return"], caughtIds: [] });
const onlyCoverage = one({
  case: HIGH,
  line: 26,
  verdict: "weak_dynamic",
  flags: ["weak_static", "weak_dynamic"],
  reason: "no-tautology: asserts a literal",
  planted: 4,
  coveredLines: 2,
  uniqueLines: 2,
  durationMs: 200,
  covered: ["src/rates.ts:8", "src/rates.ts:9"],
  plantedIds: ["src/rates.ts#m8-relational", "src/rates.ts#m8-condition", "src/rates.ts#m8-numeric", "src/rates.ts#m9-return"],
  caughtIds: [],
});
const declaration = one({ case: EXPORTS, line: 32, verdict: "weak_static", flags: ["weak_static"], reason: "behavioral-evidence: never calls the code", durationMs: 100, covered: [], plantedIds: [], caughtIds: [] });

const report = (cases: AuditedCase[] = [keeps, redundant, onlyCoverage, declaration], granularity: "case" | "spec" = "case"): AuditReport => ({
  startedAt: "2026-12-08T00:00:00.000Z",
  endedAt: "2026-12-08T00:00:10.000Z",
  durationMs: 10_000,
  deep: false,
  totals: { cases: 4, keeps: 1, weakStatic: 2, weakDynamic: 2, redundant: 1, planted: 8, caught: 1, wastedMs: 600 },
  repos: [{ repo: "audit-vitest", runner: "vitest", granularity, specs: 1, suiteLines: 5, auditedCases: cases, slowestSpecs: [] }],
});

type Rates = { tierFor: (n: number) => unknown; applyRate: (a: number, r: number) => unknown };

/** A rewrite the generator can return, and how the stub runner judges it. */
interface Known {
  name: string;
  code: string;
  check: (m: Rates) => void;
  lines: number[];
  caseRuns?: Partial<RunResult>[];
}

/** Five lines in place of four, so every later case in the file moves down one. */
const highRewrite: Known = {
  name: HIGH,
  code: `it("${HIGH}", () => {\n  const high = tierFor(5000);\n  expect(high).toBe("high");\n  expect(tierFor(1000)).toBe("standard");\n});`,
  check: (m) => {
    if (m.tierFor(5000) !== "high") throw new Error("AssertionError: expected 'high'");
    if (m.tierFor(1000) !== "standard") throw new Error("AssertionError: expected 'standard'");
  },
  lines: [8, 9, 11],
};

const exportsRewrite: Known = {
  name: EXPORTS,
  code: `it("${EXPORTS}", () => {\n  expect(applyRate(200, 0.5)).toBe(300);\n});`,
  check: (m) => {
    if (m.applyRate(200, 0.5) !== 300) throw new Error("AssertionError: expected 300");
  },
  lines: [2, 3],
};

const failingHigh: Known = {
  name: HIGH,
  code: `it("${HIGH}", () => {\n  expect(tierFor(5000)).toBe("nope");\n});`,
  check: () => undefined,
  lines: [8, 9],
  caseRuns: [{ ok: false, exitCode: 1, stderr: "AssertionError: expected 'high' to be 'nope'" }],
};

const KNOWN = [highRewrite, exportsRewrite, failingHigh];
const marker = (k: Known): string => k.code.split("\n")[1] as string;
const ALL = [2, 3, 8, 9, 11];

function load(source: string): Rates {
  const js = source.replace(/^export /gm, "").replace(/\): \w+ \{/g, ") {").replace(/: number/g, "");
  return new Function(`${js}\nreturn { tierFor, applyRate };`)() as Rates;
}

async function checkout(): Promise<RepoConfig> {
  const dir = await mkdtemp(join(tmpdir(), "covergen-audit-fix-"));
  await cp(join(FIXTURES, "audit-vitest"), dir, { recursive: true });
  const repo = baseConfig.repos.find((r) => r.name === "audit-vitest") as RepoConfig;
  return { ...repo, root: dir, cwd: dir };
}

const ok = (over: Partial<RunResult> = {}): RunResult => ({ ok: true, exitCode: 0, stdout: "", stderr: "", durationMs: 10, ...over });

async function lcov(dir: string, lines: number[]): Promise<string> {
  const path = join(dir, "coverage", "lcov.info");
  await mkdir(join(dir, "coverage"), { recursive: true });
  await writeFile(path, [`SF:${SOURCE}`, ...lines.map((n) => `DA:${n},1`), "end_of_record", ""].join("\n"), "utf8");
  return path;
}

/**
 * Whole-suite coverage runs cover ALL. A one-case run judges whichever known
 * rewrite of that case is in the spec; a case with none in the spec is an
 * original one, which covers lines 2 and 3 and notices no planted bug.
 */
function stubRunner(repo: RepoConfig, pristine: string): Runner {
  let index = 0;
  return {
    name: "vitest",
    preflight: async () => undefined,
    listCases: (r, spec) => casesIn(r, spec, jsCases),
    run: async (_repo, opts) => {
      if (opts.coverage && opts.files.length === 0) return ok({ lcovPath: await lcov(repo.cwd, ALL) });
      if (!opts.caseFilter) return ok();
      const spec = await readFile(join(repo.cwd, SPEC), "utf8");
      const known = KNOWN.find((k) => k.name === opts.caseFilter && spec.includes(marker(k)));
      const source = await readFile(join(repo.cwd, SOURCE), "utf8");
      if (!known) return opts.coverage ? ok({ lcovPath: await lcov(repo.cwd, [2, 3]) }) : ok();
      if (source !== pristine) {
        try {
          known.check(load(source));
          return ok();
        } catch (e) {
          return ok({ ok: false, exitCode: 1, stderr: String(e) });
        }
      }
      if (opts.coverage) index = 0;
      const over = known.caseRuns?.[index];
      index += 1;
      if (!opts.coverage) return ok(over);
      return ok({ lcovPath: await lcov(repo.cwd, known.lines), ...over });
    },
    specPathFor: (_repo, rel) => rel,
  };
}

function scriptedGenerator(replies: string[], onCall?: (n: number) => void) {
  let calls = 0;
  const generator = {
    continueChat: async (_history: PromptMessage[], _message: string, _system?: Pick<PromptBlocks, "stable" | "semiStable">) => {
      calls += 1;
      onCall?.(calls);
      const reply = replies[calls - 1];
      if (reply === undefined) throw new Error(`no scripted reply for call ${calls}`);
      return `\`\`\`ts\n${reply}\n\`\`\``;
    },
    usage: () => ({ input: 100 * calls, output: 10 * calls, cacheRead: 0, cacheWrite: 0 }),
  };
  return { generator, calls: () => calls };
}

function fakeSignals(): SignalSource & { fire: (s: NodeJS.Signals) => void } {
  const handlers = new Map<NodeJS.Signals, (s: NodeJS.Signals) => void>();
  return {
    on: (s, h) => handlers.set(s, h),
    off: (s) => handlers.delete(s),
    fire: (s) => handlers.get(s)?.(s),
  };
}

const clean = async (): Promise<GitExecResult> => ({ stdout: "", stderr: "", exitCode: 0 });

interface Opts {
  repo?: RepoConfig;
  replies?: string[];
  report?: AuditReport;
  maxFixes?: number;
  maxRounds?: number;
  limits?: ReturnType<typeof createLimits>;
  exec?: CmdExec;
  abortOnCall?: number;
  /** Fire the signal during the first run this is true of. */
  abortOnRun?: (opts: RunOptions, spec: string) => boolean;
  /** Fire the signal on this listing of a spec's cases. */
  abortOnList?: number;
  resume?: string;
  warnings?: string[];
}

async function fix(opts: Opts = {}) {
  const repo = opts.repo ?? (await checkout());
  const pristine = await readFile(join(repo.cwd, SOURCE), "utf8");
  const config: Config = { ...baseConfig, gate: { ...baseConfig.gate, max_repair_rounds: opts.maxRounds ?? 3 } };
  const signals = fakeSignals();
  const { generator, calls } = scriptedGenerator(opts.replies ?? [highRewrite.code, exportsRewrite.code], (n) => {
    if (n === opts.abortOnCall) signals.fire("SIGINT");
  });
  const watch = watchForAbort(signals);
  let runsAfter = 0;
  let listings = 0;
  const inner = stubRunner(repo, pristine);
  const runner: Runner = {
    ...inner,
    ...(opts.warnings ? { warnings: async () => opts.warnings! } : {}),
    listCases: async (r, spec) => {
      listings += 1;
      if (listings === opts.abortOnList) signals.fire("SIGINT");
      return casesIn(r, spec, jsCases);
    },
    run: async (r, o) => {
      if (watch.aborted()) runsAfter += 1;
      else if (opts.abortOnRun?.(o, await readFile(join(repo.cwd, SPEC), "utf8"))) signals.fire("SIGINT");
      return inner.run(r, o);
    },
  };
  const summary = await runAuditFix({
    config,
    repo,
    log,
    report: opts.resume ? undefined : (opts.report ?? report()),
    limits: opts.limits ?? createLimits({}),
    maxFixes: opts.maxFixes ?? 10,
    generators: { generator: generator as never, repairer: generator as never },
    runner,
    exec: opts.exec ?? clean,
    abort: watch,
    resume: opts.resume,
  });
  return { repo, summary, calls: calls(), runsAfter, spec: await readFile(join(repo.cwd, SPEC), "utf8"), source: await readFile(join(repo.cwd, SOURCE), "utf8"), pristine };
}

const journalOf = async (s: AuditFixSummary): Promise<RunJournal> => readJournal(s.journal);
const fixtureSpec = (): Promise<string> => readFile(join(FIXTURES, "audit-vitest", SPEC), "utf8");

describe("planFixes", () => {
  // A Rust unit test lives in its source file, so its spec is one of the repo's sources.
  const INLINE = "src/fees.rs";
  const inlineText = ["pub fn fee(c: i64) -> i64 {", "    c + 1", "}", "#[cfg(test)]", "mod tests {", "    #[test]", "    fn adds_one() {", "        fee(1);", "    }", "}", ""].join("\n");
  const rust: RepoConfig = { ...VITEST, runner: "cargo", sources: ["src/**/*.rs"] };
  const inlineReport = (c: AuditedCase): AuditReport => ({ ...report([c]), repos: [{ ...report([c]).repos[0]!, repo: "rust-lib", runner: "cargo" }] });
  const weakInline = { ...onlyCoverage, spec: INLINE, case: "fees::tests::adds_one", line: 6, covered: ["src/fees.rs:2"] };
  const redundantInline = { ...redundant, spec: INLINE, case: "fees::tests::adds_one", line: 6, covered: ["src/fees.rs:2"] };

  it("never rewrites a case whose spec is a source, and names why", () => {
    const texts = new Map([[INLINE, inlineText]]);
    expect(planFixes(inlineReport(weakInline), texts, rust).untouched.map((u) => [u.case.case, u.reason])).toEqual([["fees::tests::adds_one", "test inside its source file"]]);
    // The same case in an integration test file is a rewrite, so the decline is the spec being a source.
    const outside = { ...weakInline, spec: "tests/fees.rs" };
    expect(planFixes(inlineReport(outside), new Map([["tests/fees.rs", inlineText]]), rust).rewrite.map((c) => [c.case, c.start, c.end])).toEqual([["fees::tests::adds_one", 6, 9]]);
  });

  it("never removes a case whose spec is a source", () => {
    const texts = new Map([[INLINE, inlineText]]);
    expect(planFixes(inlineReport(redundantInline), texts, rust).untouched.map((u) => u.reason)).toEqual(["test inside its source file"]);
    expect(planRemovals(inlineReport(redundantInline), texts, rust).remove).toEqual([]);
    const outside = { ...redundantInline, spec: "tests/fees.rs" };
    expect(planRemovals(inlineReport(outside), new Map([["tests/fees.rs", inlineText]]), rust).remove.map((c) => [c.case, c.start, c.end])).toEqual([["fees::tests::adds_one", 6, 9]]);
  });

  it("removes the redundant case, rewrites both weak ones and leaves the kept one", async () => {
    const plan = planFixes(report(), new Map([[SPEC, await fixtureSpec()]]), VITEST);
    expect(plan.remove.map((c) => [c.case, c.start, c.end])).toEqual([[REDUNDANT, 19, 23]]);
    expect(plan.rewrite.map((c) => [c.case, c.start, c.end])).toEqual([
      [HIGH, 26, 29],
      [EXPORTS, 32, 34],
    ]);
    expect(plan.untouched.map((u) => [u.case.case, u.reason])).toEqual([["adds the rate and rounds", "keeps"]]);
  });

  it("touches nothing at spec granularity", async () => {
    const plan = planFixes(report(undefined, "spec"), new Map([[SPEC, await fixtureSpec()]]), VITEST);
    expect(plan.rewrite).toEqual([]);
    expect(plan.remove).toEqual([]);
    expect(new Set(plan.untouched.map((u) => u.reason))).toEqual(new Set(["spec granularity"]));
  });

  it("asks for a fresh audit when the evidence is missing, and says so when the block cannot be bounded", async () => {
    const { covered: _c, ...noEvidence } = onlyCoverage;
    const plan = planFixes(report([noEvidence as AuditedCase, { ...declaration, line: 2 }]), new Map([[SPEC, await fixtureSpec()]]), VITEST);
    expect(plan.untouched.map((u) => [u.case.case, u.reason])).toEqual([
      [HIGH, "no evidence, re-run the audit"],
      [EXPORTS, "no span"],
    ]);
  });
});

describe("runAuditFix", () => {
  it("rewrites both weak cases in place, the second at its shifted lines, then removes the redundant one", async () => {
    const r = await fix();
    expect(r.summary.status).toBe("finished");
    expect(r.summary.rewritten.map((e) => [e.case, e.line, e.status])).toEqual([
      [HIGH, 26, "accepted"],
      // One line down: the first rewrite is five lines where the case was four.
      [EXPORTS, 33, "accepted"],
    ]);
    expect(r.summary.removed.map((e) => [e.case, e.startLine, e.coverage])).toEqual([[REDUNDANT, 19, "superset"]]);
    expect(r.spec).toContain(highRewrite.code.split("\n").map((l) => `  ${l}`).join("\n"));
    expect(r.spec).toContain(exportsRewrite.code.split("\n").map((l) => `  ${l}`).join("\n"));
    expect(r.spec).not.toContain(REDUNDANT);
    expect(r.spec).not.toContain("expect(true).toBe(true)");
    expect(r.spec).not.toContain("Object.keys(rates)");
    expect(r.source).toBe(r.pristine);
    const cases = (await casesIn(r.repo, SPEC, jsCases)).map((c) => c.name);
    expect(cases).toEqual(["adds the rate and rounds", HIGH, EXPORTS]);

    const journal = await journalOf(r.summary);
    expect(journal.kind).toBe("audit");
    expect(journal.status).toBe("finished");
    expect(journal.auditReport).toBe(join(stateDirFor(baseConfig, r.repo), "runs", `${journal.id}.audit.json`));
    expect(JSON.parse(await readFile(journal.auditReport as string, "utf8"))).toEqual(report());
    expect(Object.keys(journal.specHashes ?? {})).toEqual([SPEC]);
    expect(journal.rewritten?.[0]).toMatchObject({ flagsBefore: ["weak_static", "weak_dynamic"], reasonBefore: "no-tautology: asserts a literal", caughtBefore: 0, plantedBefore: 4, coveredBefore: 2, coveredAfter: 3, passes: 3, attempts: 1 });
    expect(journal.rewritten?.[0]?.caughtAfter).toBeGreaterThan(0);
    expect(journal.tokens).toBe(220);

    const lines = auditFixLines(r.summary);
    expect(lines).toMatch(new RegExp(`^rewritten ${SPEC}:26 "${HIGH}": caught 0 of 4 -> \\d+ of \\d+, passes 3 of 3$`, "m"));
    expect(lines).toContain(`removed ${SPEC}:19 "${REDUNDANT}": caught 0 of 2 on the re-check, no covered line lost`);
    expect(lines).toContain(`covergen pr --from ${r.summary.journal}`);
  });

  it("leaves a frozen rewrite's file byte-identical and records the verdict", async () => {
    const before = await fixtureSpec();
    const r = await fix({ replies: [failingHigh.code, failingHigh.code], maxRounds: 1, maxFixes: 1, report: report([keeps, onlyCoverage, declaration]) });
    expect(r.spec).toBe(before);
    expect(r.summary.rewritten).toEqual([expect.objectContaining({ case: HIGH, status: "frozen", reason: "test_failed", attempts: 2 })]);
    expect(r.summary.capped).toBe(true);
    expect(r.summary.removed).toEqual([]);
    const journal = await journalOf(r.summary);
    expect(journal.specHashes).toEqual({});
    expect(journal.rewritten?.[0]?.status).toBe("frozen");
    expect(auditFixLines(r.summary)).toContain(`frozen ${SPEC}:26 "${HIGH}": test_failed after 2 rounds`);
  });

  it("refuses up front when a planned spec has uncommitted edits, and writes nothing", async () => {
    const repo = await checkout();
    const dirty = async (_c: string, args: string[]): Promise<GitExecResult> => ({ stdout: args.includes("status") ? ` M ${SPEC}\n` : "", stderr: "", exitCode: 0 });
    await expect(fix({ repo, exec: dirty })).rejects.toThrow(new AuditFixRefused(`uncommitted changes on ${SPEC}: commit or stash them and run the audit again`));
    expect(existsSync(join(stateDirFor(baseConfig, repo), "runs"))).toBe(false);
    expect(await readFile(join(repo.cwd, SPEC), "utf8")).toBe(await fixtureSpec());
  });

  it("stops at the token ceiling between cases, keeps what it wrote and skips the removals", async () => {
    const r = await fix({ limits: createLimits({ maxTokens: 50 }) });
    expect(r.summary.rewritten.map((e) => e.case)).toEqual([HIGH]);
    expect(r.summary.limit).toBe("tokens");
    expect(r.summary.status).toBe("finished");
    expect(r.summary.reason).toContain("token ceiling was reached, so the remaining weak cases and the removals were skipped");
    expect(r.summary.removed).toEqual([]);
    expect(r.spec).toContain(REDUNDANT);
    expect(r.spec).toContain("const high = tierFor(5000);");
    expect((await journalOf(r.summary)).removed).toBeUndefined();
  });

  it("stops at the minute ceiling before the first case", async () => {
    const r = await fix({ limits: createLimits({ maxMinutes: 1, now: Date.now() - 120_000 }) });
    expect(r.calls).toBe(0);
    expect(r.summary.rewritten).toEqual([]);
    expect(r.summary.limit).toBe("minutes");
    expect(r.summary.reason).toContain("time ceiling");
    expect(r.spec).toBe(await fixtureSpec());
  });

  it("on a signal puts back the exact bytes of a source that is not UTF-8", async () => {
    const repo = await checkout();
    const abs = join(repo.cwd, SOURCE);
    const bytes = Buffer.concat([await readFile(abs), Buffer.from("// caf\xe9\n", "latin1")]);
    await writeFile(abs, bytes);
    expect((await fix({ repo, abortOnCall: 1 })).summary.aborted).toBe("SIGINT");
    expect((await readFile(abs)).equals(bytes)).toBe(true);
  });

  it("on a signal keeps the first rewrite, restores the guarded files, and a resume reaches the uninterrupted end state", async () => {
    const whole = await fix();
    const wholeJournal = await journalOf(whole.summary);

    const cut = await fix({ abortOnCall: 2 });
    expect(cut.summary.status).toBe("aborted");
    expect(cut.summary.aborted).toBe("SIGINT");
    expect(cut.summary.rewritten.map((e) => e.case)).toEqual([HIGH]);
    expect(cut.spec).toContain("const high = tierFor(5000);");
    // The second case was judged but not written, and the gate and the handler put everything back.
    expect(cut.spec).toContain("Object.keys(rates)");
    expect(cut.spec).toContain(REDUNDANT);
    expect(cut.source).toBe(cut.pristine);
    expect((await journalOf(cut.summary)).status).toBe("aborted");

    // git sees the run's own rewrite as an uncommitted edit, which a resume expects and the drift check covers.
    const ownEdit = async (_c: string, args: string[]): Promise<GitExecResult> => ({ stdout: args.includes("status") ? ` M ${SPEC}\n` : "", stderr: "", exitCode: 0 });
    const resumed = await fix({ repo: cut.repo, resume: cut.summary.journal, replies: [exportsRewrite.code], exec: ownEdit });
    expect(resumed.calls).toBe(1);
    expect(resumed.summary.journal).toBe(cut.summary.journal);
    expect(resumed.summary.status).toBe("finished");
    expect(resumed.spec).toBe(whole.spec);
    const journal = await journalOf(resumed.summary);
    expect(journal.rewritten).toEqual(wholeJournal.rewritten);
    expect(journal.removed).toEqual(wholeJournal.removed);
    expect(journal.specHashes).toEqual(wholeJournal.specHashes);
    expect(auditFixLines(resumed.summary).replaceAll(resumed.summary.journal, "J")).toBe(auditFixLines(whole.summary).replaceAll(whole.summary.journal, "J"));
  });

  it("pays for no further model call after a signal while a rewrite is judged, and counts what it spent", async () => {
    const cut = await fix({ abortOnRun: (_o, spec) => spec.includes(marker(highRewrite)) });
    expect(cut.calls).toBe(1);
    expect(cut.runsAfter).toBe(0);
    expect(cut.summary).toMatchObject({ status: "aborted", aborted: "SIGINT", rewritten: [], removed: [], tokens: 110 });
    expect(cut.spec).toBe(await fixtureSpec());
    expect(cut.source).toBe(cut.pristine);
  });

  it("makes no model call after a signal while the cases of the spec are listed", async () => {
    const cut = await fix({ abortOnList: 2 });
    expect(cut.calls).toBe(0);
    expect(cut.summary).toMatchObject({ status: "aborted", rewritten: [], tokens: 0 });
  });

  it("puts a cut back that a signal caught before it was proven, so the journal and the spec agree", async () => {
    const cut = await fix({ abortOnRun: (o, spec) => o.coverage && o.files.length === 0 && !spec.includes(REDUNDANT) });
    expect(cut.summary).toMatchObject({ status: "aborted", aborted: "SIGINT", removed: [] });
    expect(cut.summary.rewritten.map((r) => r.status)).toEqual(["accepted", "accepted"]);
    expect((await journalOf(cut.summary)).removed).toBeUndefined();
    expect(cut.spec).toContain(REDUNDANT);
    expect(cut.spec).toContain(marker(highRewrite));
  });

  it("closes the journal aborted with the error when the run throws", async () => {
    const repo = await checkout();
    const pristine = await readFile(join(repo.cwd, SOURCE), "utf8");
    const runner = stubRunner(repo, pristine);
    const broken: Runner = { ...runner, run: async () => { throw new Error("the runner fell over"); } };
    const { generator } = scriptedGenerator([highRewrite.code]);
    const stateRuns = join(stateDirFor(baseConfig, repo), "runs");
    await expect(
      runAuditFix({ config: baseConfig, repo, log, report: report(), limits: createLimits({}), maxFixes: 10, generators: { generator: generator as never, repairer: generator as never }, runner: broken, exec: clean, abort: watchForAbort(fakeSignals()) }),
    ).rejects.toThrow("the runner fell over");
    const file = (await readdir(stateRuns)).find((f) => f.endsWith(".json") && !f.endsWith(".audit.json")) as string;
    const journal = await readJournal(join(stateRuns, file));
    expect(journal.status).toBe("aborted");
    expect(journal.reason).toBe("the runner fell over");
    expect(await readFile(join(repo.cwd, SPEC), "utf8")).toBe(await fixtureSpec());
  });

  it("refuses to resume when a spec the run wrote has drifted", async () => {
    const cut = await fix({ abortOnCall: 2 });
    const path = join(cut.repo.cwd, SPEC);
    await writeFile(path, `${await readFile(path, "utf8")}\n// edited by hand\n`, "utf8");
    await expect(fix({ repo: cut.repo, resume: cut.summary.journal, replies: [] })).rejects.toThrow(
      `cannot resume ${cut.summary.journal}: ${SPEC} has changed since the run wrote it`,
    );
  });

  it("hashes an untouched spec that is also a source, and refuses a resume when it changes", async () => {
    // A file holding its own tests, the way a Rust module does, is a spec in the
    // report through a case the run keeps. The planned redundant case covers it,
    // so it is a source the run depends on and the run never changes it.
    const INLINE = "src/inline.ts";
    const inlineKeeps = one({ spec: INLINE, case: "inline adds", line: 1, covered: [`${INLINE}:1`] });
    const withInline = async (): Promise<RepoConfig> => {
      const r = await checkout();
      await writeFile(join(r.cwd, INLINE), "export const inline = (n: number): number => n + 1;\n", "utf8");
      return r;
    };
    const repo = await withInline();
    // The planned spec is named as a covered path too: the run changes it, so it is left to specHashes.
    const covering = { ...redundant, covered: [...(redundant.covered ?? []), `${INLINE}:1`, `${SPEC}:20`] };
    const cases = [keeps, onlyCoverage, covering, declaration, inlineKeeps];
    const whole = await fix({ repo, report: report(cases) });
    const journal = await journalOf(whole.summary);
    expect(Object.keys(journal.sourceHashes ?? {})).toEqual([INLINE, SOURCE]);
    expect(journal.sourceHashes?.[INLINE]).toBe(await sourceFileHash(repo.cwd, INLINE));

    const cut = await fix({ report: report(cases), abortOnCall: 2, repo: await withInline() });
    await writeFile(join(cut.repo.cwd, INLINE), "export const inline = (n: number): number => n + 2;\n", "utf8");
    const ownEdit = async (_c: string, args: string[]): Promise<GitExecResult> => ({ stdout: args.includes("status") ? ` M ${SPEC}\n` : "", stderr: "", exitCode: 0 });
    await expect(fix({ repo: cut.repo, resume: cut.summary.journal, replies: [], exec: ownEdit })).rejects.toThrow(
      new AuditFixRefused(`cannot resume ${cut.summary.journal}: ${INLINE} has changed since the fix run started`),
    );
  });

  it("refuses to resume when a source changed only in whitespace", async () => {
    const cut = await fix({ abortOnCall: 2 });
    const path = join(cut.repo.cwd, SOURCE);
    await writeFile(path, (await readFile(path, "utf8")).replace("\n", "  \n"), "utf8");
    const ownEdit = async (_c: string, args: string[]): Promise<GitExecResult> => ({ stdout: args.includes("status") ? ` M ${SPEC}\n` : "", stderr: "", exitCode: 0 });
    await expect(fix({ repo: cut.repo, resume: cut.summary.journal, replies: [], exec: ownEdit })).rejects.toThrow(
      new AuditFixRefused(`cannot resume ${cut.summary.journal}: ${SOURCE} has changed since the fix run started`),
    );
  });

  it("refuses to resume a journal whose source hashes are whitespace collapsed, a line-shifting edit or none, and leaves it as it was", async () => {
    const cut = await fix({ abortOnCall: 2 });
    const journal = await journalOf(cut.summary);
    expect(journal.sourceHashKind).toBe("raw");
    // What a journal from before raw source hashes holds: whitespace-collapsed hashes and no kind.
    const { sourceHashKind: _k, ...older } = journal;
    older.sourceHashes = { [SOURCE]: (await specFileHash(cut.repo.cwd, SOURCE)) as string };
    const olderText = JSON.stringify(older);
    await writeFile(cut.summary.journal, olderText, "utf8");
    const path = join(cut.repo.cwd, SOURCE);
    const original = await readFile(path, "utf8");
    const ownEdit = async (_c: string, args: string[]): Promise<GitExecResult> => ({ stdout: args.includes("status") ? ` M ${SPEC}\n` : "", stderr: "", exitCode: 0 });
    const refused = new AuditFixRefused(
      `cannot resume ${cut.summary.journal}: ${SOURCE} was hashed by a journal that predates raw source hashes, so it cannot be shown unchanged: run the audit again`,
    );
    // Two blank lines above every planted line: the collapsed hash still matches, and each re-plant would land two lines off.
    await writeFile(path, `\n\n${original}`, "utf8");
    expect(await specFileHash(cut.repo.cwd, SOURCE)).toBe(older.sourceHashes[SOURCE]);
    await expect(fix({ repo: cut.repo, resume: cut.summary.journal, replies: [], exec: ownEdit })).rejects.toThrow(refused);
    // Byte-identical to what the run measured: the collapsed hash cannot tell this from the shift above, so it refuses too.
    await writeFile(path, original, "utf8");
    await expect(fix({ repo: cut.repo, resume: cut.summary.journal, replies: [], exec: ownEdit })).rejects.toThrow(refused);
    expect(await readFile(cut.summary.journal, "utf8")).toBe(olderText);
    // The same run's raw journal still resumes against that source.
    await writeFile(cut.summary.journal, JSON.stringify(journal), "utf8");
    const resumed = await fix({ repo: cut.repo, resume: cut.summary.journal, replies: [exportsRewrite.code], exec: ownEdit });
    expect(resumed.summary.status).toBe("finished");
    const after = await journalOf(resumed.summary);
    expect(after.sourceHashKind).toBe("raw");
    expect(after.sourceHashes).toEqual({ [SOURCE]: await sourceFileHash(cut.repo.cwd, SOURCE) });
  });

  it("records no source a case only keeps covers", async () => {
    const r = await fix({ report: report([keeps]) });
    expect((await journalOf(r.summary)).sourceHashes).toEqual({});
  });

  it("refuses to resume when a source the audit measured has changed, and names it", async () => {
    const cut = await fix({ abortOnCall: 2 });
    const path = join(cut.repo.cwd, SOURCE);
    const original = await readFile(path, "utf8");
    await writeFile(path, original.replace("return", "return  0 +"), "utf8");
    const ownEdit = async (_c: string, args: string[]): Promise<GitExecResult> => ({ stdout: args.includes("status") ? ` M ${SPEC}\n` : "", stderr: "", exitCode: 0 });
    await expect(fix({ repo: cut.repo, resume: cut.summary.journal, replies: [], exec: ownEdit })).rejects.toThrow(
      new AuditFixRefused(`cannot resume ${cut.summary.journal}: ${SOURCE} has changed since the fix run started`),
    );
    await writeFile(path, original, "utf8");
    const resumed = await fix({ repo: cut.repo, resume: cut.summary.journal, replies: [exportsRewrite.code], exec: ownEdit });
    expect(resumed.summary.status).toBe("finished");
  });

  it("resumes a journal written before sources were hashed, whatever the source holds now", async () => {
    const cut = await fix({ abortOnCall: 2 });
    const journal = await journalOf(cut.summary);
    expect(journal.sourceHashes).not.toEqual({});
    const { sourceHashes: _s, ...older } = journal;
    await writeFile(cut.summary.journal, JSON.stringify(older), "utf8");
    const path = join(cut.repo.cwd, SOURCE);
    // A trailing comment changes the hash but none of the lines the stub runner reads.
    await writeFile(path, `${await readFile(path, "utf8")}\n// edited by hand\n`, "utf8");
    const ownEdit = async (_c: string, args: string[]): Promise<GitExecResult> => ({ stdout: args.includes("status") ? ` M ${SPEC}\n` : "", stderr: "", exitCode: 0 });
    const resumed = await fix({ repo: cut.repo, resume: cut.summary.journal, replies: [exportsRewrite.code], exec: ownEdit });
    expect(resumed.summary.status).toBe("finished");
  });

  it("refuses to resume a journal that is not an audit journal, or belongs to another repo", async () => {
    const repo = await checkout();
    const unit = journalPath(stateDirFor(baseConfig, repo), "unit");
    await writeJournal(unit, newJournal(repo.name, "unit"));
    await expect(fix({ repo, resume: unit })).rejects.toThrow("is not an audit --fix journal");
    const other = journalPath(stateDirFor(baseConfig, repo), "other");
    await writeJournal(other, { ...newJournal("someone-else", "other"), kind: "audit" });
    await expect(fix({ repo, resume: other })).rejects.toThrow('belongs to repo "someone-else", not "audit-vitest"');
  });
});

describe("unproven coverage", () => {
  const oldBun = () =>
    createBunRunner(async () => ({ exitCode: 0, stdout: "v1.3.7\n", stderr: "", durationMs: 1 }));

  it("refuses audit --fix and --resume below bun 1.4.5, and names the override", async () => {
    const repo = await checkout();
    const base = {
      config: baseConfig,
      repo,
      log,
      limits: createLimits({}),
      maxFixes: 10,
      runner: oldBun(),
      exec: clean,
    };
    await expect(runAuditFix({ ...base, report: report() })).rejects.toThrow(
      /refusing to edit tests in audit-vitest: bun 1\.3\.7 is older than 1\.4\.5[\s\S]*COVERGEN_ALLOW_UNPROVEN_COVERAGE=1/,
    );
    await expect(runAuditFix({ ...base, resume: join(repo.cwd, "journal.json") })).rejects.toThrow(/refusing to edit tests/);
    // Nothing was rewritten or removed before the refusal.
    expect(await readFile(join(repo.cwd, SPEC), "utf8")).toBe(await fixtureSpec());
  });

  it("allows the edit when the override is set", async () => {
    const repo = await checkout();
    const previous = process.env[ALLOW_UNPROVEN_COVERAGE_ENV];
    process.env[ALLOW_UNPROVEN_COVERAGE_ENV] = "1";
    try {
      expect(await coverageRefusal(oldBun(), repo)).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env[ALLOW_UNPROVEN_COVERAGE_ENV];
      else process.env[ALLOW_UNPROVEN_COVERAGE_ENV] = previous;
    }
  });

  it("carries a runner warning into a resumed run's output", async () => {
    const cut = await fix({ abortOnCall: 2 });
    const ownEdit = async (_c: string, args: string[]): Promise<GitExecResult> => ({
      stdout: args.includes("status") ? ` M ${SPEC}\n` : "",
      stderr: "",
      exitCode: 0,
    });
    const resumed = await fix({
      repo: cut.repo,
      resume: cut.summary.journal,
      replies: [exportsRewrite.code],
      exec: ownEdit,
      warnings: ["bun 1.3.7 is older than 1.4.5"],
    });
    expect(resumed.summary.warnings).toEqual(["bun 1.3.7 is older than 1.4.5"]);
    expect(auditFixLines(resumed.summary)).toContain("WARN bun 1.3.7 is older than 1.4.5");
  });
});

describe("journals written before audit --fix", () => {
  it("still read unchanged, with none of the audit fields", async () => {
    const dir = await mkdtemp(join(tmpdir(), "covergen-old-journal-"));
    const path = join(dir, "old.json");
    const old = { version: 1, id: "old", repo: "r", startedAt: "x", updatedAt: "x", status: "finished", accepted: [{ spec: "a.test.ts", hash: "h", source: "a.ts", newlyCovered: 1 }], tokens: 5 };
    await writeFile(path, JSON.stringify(old), "utf8");
    const journal = await readJournal(path);
    expect(journal).toEqual(old);
    expect(journal.kind).toBeUndefined();
    expect(journal.rewritten).toBeUndefined();
  });
});

describe("auditCommand", () => {
  const opts = (over: Partial<AuditOpts> = {}): AuditOpts => ({ repo: "audit-vitest", limit: "0", deep: false, pr: false, minSavingsMs: "0", ...over });
  const capture = () => {
    const out: string[] = [];
    const err: string[] = [];
    return { out, err, o: (t: string) => out.push(t), e: (t: string) => err.push(t) };
  };
  const noFix = async (): Promise<AuditFixSummary> => {
    throw new Error("plain audit must not run a fix");
  };

  it("prints plain audit output exactly as before, with no fix and no removal", async () => {
    const repo = await checkout();
    const c = capture();
    const code = await auditCommand({
      config: baseConfig,
      repo,
      log,
      opts: opts(),
      audit: async () => report(),
      removal: async () => {
        throw new Error("plain audit must not remove");
      },
      fix: noFix,
      out: c.o,
      err: c.e,
    });
    expect(code).toBe(EXIT_OK);
    expect(c.out.join("")).toBe(`${auditMarkdown(report())}\nWritten to ${join(stateDirFor(baseConfig, repo), "audit.md")}\n`);
  });

  it("ends on a signal with no report, starts neither the fix nor the removal, and says so in the exit code", async () => {
    const repo = await checkout();
    const never = async (): Promise<never> => {
      throw new Error("nothing may start after the signal");
    };
    const stop = async (signal: NodeJS.Signals, over: Partial<AuditOpts>) => {
      const signals = fakeSignals();
      const c = capture();
      const audit = async (a: { abort?: AbortWatch }) => {
        signals.fire(signal);
        a.abort?.check();
        return report();
      };
      const code = await auditCommand({ config: baseConfig, repo, log, opts: opts(over), audit, removal: never, fix: never, abort: watchForAbort(signals), out: c.o, err: c.e });
      expect(c.out).toEqual([]);
      expect(c.err.join("")).toBe(`Stopped by ${signal}. Every file this command was changing was put back.\n`);
      return code;
    };
    expect(await stop("SIGINT", {})).toBe(130);
    expect(await stop("SIGTERM", {})).toBe(143);
    expect(await stop("SIGHUP", { deep: true })).toBe(129);
    expect(await stop("SIGTERM", { pr: true })).toBe(143);
    expect(await stop("SIGTERM", { fix: true })).toBe(130);
    expect(existsSync(join(stateDirFor(baseConfig, repo), "audit.md"))).toBe(false);
  });

  it("exits by the signal that lands once the audit is done", async () => {
    const repo = await checkout();
    const signals = fakeSignals();
    const audit = async () => (signals.fire("SIGTERM"), report());
    expect(await auditCommand({ config: baseConfig, repo, log, opts: opts(), audit, fix: noFix, abort: watchForAbort(signals), out: () => undefined, err: () => undefined })).toBe(143);
  });

  it("prints audit --pr output exactly as before", async () => {
    const repo = await checkout();
    const c = capture();
    const outcome: RemovalOutcome = {
      status: "opened",
      removed: [],
      repair: [],
      kept: [{ candidate: { ...redundant, start: 19, end: 23 }, caught: 1, rechecked: 2, reason: "kept: caught 1 on the re-check" }],
      urls: ["https://github.com/example/repo/pull/1"],
    };
    const code = await auditCommand({ config: baseConfig, repo, log, opts: opts({ pr: true }), audit: async () => report(), removal: async () => outcome, fix: noFix, out: c.o, err: c.e });
    expect(code).toBe(EXIT_OK);
    expect(c.out.join("")).toBe(
      `${auditMarkdown(report())}\nWritten to ${join(stateDirFor(baseConfig, repo), "audit.md")}\n` +
        "Removal PR: https://github.com/example/repo/pull/1\n" +
        `kept: caught 1 on the re-check: ${SPEC}:19 ${REDUNDANT}\n`,
    );
  });

  it("runs the fix after the audit and exits on what it made", async () => {
    const repo = await checkout();
    const c = capture();
    const seen: unknown[] = [];
    const summary: AuditFixSummary = { journal: "/j.json", status: "finished", rewritten: [], removed: [], kept: [], untouched: [], capped: false, tokens: 0 };
    const code = await auditCommand({
      config: baseConfig,
      repo,
      log,
      opts: opts({ fix: true, maxFixes: "4" }),
      audit: async () => report(),
      fix: async (args) => {
        seen.push([args.maxFixes, args.report === undefined, args.resume]);
        return summary;
      },
      out: c.o,
      err: c.e,
    });
    expect(code).toBe(EXIT_NONE_ACCEPTED);
    expect(seen).toEqual([[4, false, undefined]]);
    expect(c.out.at(-1)).toBe(auditFixLines(summary));
  });

  it("resumes without auditing again, and exits 1 on a refused resume", async () => {
    const repo = await checkout();
    const c = capture();
    const code = await auditCommand({
      config: baseConfig,
      repo,
      log,
      opts: opts({ resume: "j.json" }),
      audit: async () => {
        throw new Error("a resume does not audit");
      },
      fix: async (args) => {
        throw new AuditFixRefused(`refused ${args.resume}`);
      },
      out: c.o,
      err: c.e,
    });
    expect(code).toBe(EXIT_ERROR);
    expect(c.out).toEqual([]);
    expect(c.err).toEqual([`refused ${resolve("j.json")}\n`]);
  });
});
