/**
 * `audit --gaps --fix` with a fake runner and a fake generator over a temp copy
 * of fixtures/audit-gaps. The runner answers from what is on disk, so a planted
 * bug and an added case are both seen. The real vitest run with a replayed reply
 * is in gaps-demo.test.ts.
 */

import { readFileSync, writeFileSync } from "node:fs";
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
import { gapsFixBody, journalPath, newJournal, readJournal, sourceFileHash, writeJournal, type RunJournal } from "./journal.js";
import { createLimits } from "./limits.js";
import { createLogger } from "./logger.js";
import { openPrFromJournal } from "./sweep.js";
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
  const asked: { message: string; history: unknown[]; system?: { stable: string; semiStable: string } }[] = [];
  const gen = {
    asked,
    continueChat: async (history: unknown[], message: string, system?: { stable: string; semiStable: string }) => {
      asked.push({ message, history, system });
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
        `Journal: ${summary.journal}`,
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

  it("takes a spec the same command has just written as its own, and spends no call on a bug one of its tests catches", async () => {
    const repo = await checkout();
    // The spec as a whole fails with the numeric bug planted, as a test for a changed line would make it.
    const { runner, calls } = suite(repo, () => true, {});
    const inner = runner.run;
    runner.run = async (r, opts) => {
      const source = await readFile(join(repo.cwd, SOURCE), "utf8");
      const whole = opts.files.length === 1 && opts.caseFilter === undefined && !opts.coverage;
      return whole && source.includes("fee > 21") ? result(FAILED) : inner(r, opts);
    };
    const gen = generator();
    const dirty = async (_command: string, args: string[]): Promise<GitExecResult> => ({ stdout: args.includes("status") ? ` M ${SPEC}\n` : "", stderr: "", exitCode: 0 });
    const gaps = [await gapOf(repo, NUMERIC), await gapOf(repo, RELATIONAL)];
    const summary = await fix(repo, runner, gen, [], { exec: dirty, earlierSpecs: [SPEC], report: { ...reportOf(gaps), changedSince: "main" } });
    expect(statuses(summary)).toEqual(["caught", "added"]);
    expect(summary.outcomes[0]).toMatchObject({ spec: SPEC });
    expect(summary.outcomes[0]?.case).toBeUndefined();
    expect(gen.asked).toHaveLength(1);
    expect(calls.length).toBeGreaterThan(0);
    expect(gapsFixLines(summary)).toContain(`caught by an added test ${SOURCE}:5 numeric: 20 to 21: a new test in ${SPEC} already fails with it`);
    // A resume reads both from the journal.
    expect(await readJournal(summary.journal)).toMatchObject({ changedSince: "main", earlierSpecs: [SPEC] });
  });

  it("adds no case to a spec a person edited while the run was going, before the call or during it", async () => {
    const NOTE = "// my uncommitted note\n";
    const reason = `${SPEC} was edited while the run was going, so no further test was added to it`;
    for (const when of ["before", "call"] as const) {
      const repo = await checkout();
      let edits = 0;
      const edit = async (): Promise<void> => {
        if ((edits += 1) === 1) await writeFile(join(repo.cwd, SPEC), `${NOTE}${SPEC_TEXT}`);
      };
      const { runner } = suite(repo);
      const inner = runner.run;
      runner.run = async (r, opts) => {
        // The suite run before the first bug.
        const before = when === "before" && opts.coverage && edits === 0;
        const after = await inner(r, opts);
        if (before) await edit();
        return after;
      };
      const gen = generator();
      const ask = gen.continueChat;
      gen.continueChat = async (...args) => (when === "call" && (await edit()), ask(...args));
      const summary = await fix(repo, runner, gen, [NUMERIC]);
      expect(summary.outcomes[0], when).toMatchObject({ status: "not_tried", reason });
      expect(await specNow(repo), when).not.toContain("added 1");
      expect(gen.asked, when).toHaveLength(when === "before" ? 0 : 1);
      expect(summary.written, when).toEqual([]);
    }
  });

  it("puts a save it cannot take the case out of aside, asks for no repair and for no other case there, and prints the path", async () => {
    const repo = await checkout();
    const { runner } = suite(repo);
    const inner = runner.run;
    let saved = "";
    runner.run = async (r, opts) => {
      const spec = await specNow(repo);
      if (saved === "" && spec.includes("added 1")) await writeFile(join(repo.cwd, SPEC), (saved = spec.replaceAll('"', "'")));
      // The reply is refused, which is when a repair would be asked for.
      return saved === "" ? inner(r, opts) : { ...(await inner(r, opts)), ok: false, exitCode: 1, stderr: "AssertionError" };
    };
    const gen = generator();
    const summary = await fix(repo, runner, gen, [NUMERIC, RELATIONAL]);
    expect(statuses(summary)).toEqual(["not_tried", "not_tried"]);
    expect(gen.asked).toHaveLength(1);
    expect(await specNow(repo)).toBe(SPEC_TEXT);
    const path = summary.asides?.[0]?.path ?? "";
    expect(await readFile(path, "utf8")).toBe(saved);
    expect(gapsFixLines(summary)).toContain(`${SPEC} was saved while a test was being tried in it. It is back as it was before that test, and the saved version is in ${path}\n`);
  });

  it("hashes the specs before it asks git whether they are clean, so an edit in between is seen", async () => {
    const repo = await checkout();
    const { runner } = suite(repo);
    const exec = async (_command: string, args: string[]): Promise<GitExecResult> => {
      if (args.includes("status")) await writeFile(join(repo.cwd, SPEC), `// late\n${SPEC_TEXT}`);
      return { stdout: "", stderr: "", exitCode: 0 };
    };
    expect(statuses(await fix(repo, runner, generator(), [NUMERIC], { exec }))).toEqual(["not_tried"]);
  });

  it("takes over the journal of the run that wrote them, and names itself there", async () => {
    const repo = await checkout();
    const { runner } = suite(repo);
    const EARLIER = "src/extra.test.ts";
    await writeFile(join(repo.cwd, EARLIER), "// a test for a changed line\n");
    const linesJournal = join(repo.cwd, "lines.json");
    const first: RunJournal = {
      ...newJournal("audit-gaps", "first"),
      changedSince: "main",
      branch: "feature",
      baseSha: "proven",
      tokens: 700,
      accepted: [{ spec: EARLIER, hash: "h", source: SOURCE, newlyCovered: 1, lines: 1, changedLines: [2] }],
      lineOutcomes: [{ path: SOURCE, line: 2, status: "covered" }],
      specHashes: { [EARLIER]: (await sourceFileHash(repo.cwd, EARLIER)) ?? null },
    };
    await writeJournal(linesJournal, first);
    const report = { ...reportOf([await gapOf(repo, NUMERIC)]), changedSince: "main", uncovered: [{ path: SOURCE, line: 2, text: "x" }] };
    const summary = await fix(repo, runner, generator(), [], { earlierSpecs: [EARLIER], linesJournal, report });
    const { accepted, lineOutcomes } = first;
    expect(await readJournal(summary.journal)).toMatchObject({ kind: "gaps", accepted, lineOutcomes, tokens: summary.tokens, baseSha: "proven", branch: "feature" });
    expect(summary.tokens).toBeGreaterThanOrEqual(700);
    expect((await readJournal(linesJournal)).continuedBy).toBe(summary.journal);

    // One of those tests edited in between was not proven as it is now.
    await writeJournal(linesJournal, first);
    await writeFile(join(repo.cwd, EARLIER), "// edited\n");
    await expect(fix(repo, runner, generator(), [], { earlierSpecs: [EARLIER], linesJournal, report })).rejects.toThrow(`${EARLIER} has changed since the run wrote it, so the missed bugs were not asked about`);
    expect((await readJournal(linesJournal)).continuedBy).toBeUndefined();
  });

  it("records that no line was listed when it is the only half that ran", async () => {
    const repo = await checkout();
    const { runner } = suite(repo);
    const report = { ...reportOf([await gapOf(repo, NUMERIC)]), changedSince: "main", uncovered: [] };
    const exec = async (_command: string, args: string[]): Promise<GitExecResult> => ({ stdout: args[0] === "symbolic-ref" ? "refs/heads/feature\n" : args[0] === "rev-parse" ? "abc\n" : "", stderr: "", exitCode: 0 });
    expect(await readJournal((await fix(repo, runner, generator(), [], { report, exec })).journal)).toMatchObject({ lineOutcomes: [], branch: "feature", baseSha: "abc" });
  });

  it("refuses a resume when a spec the command wrote earlier is gone or edited, instead of reading its failure as a catch", async () => {
    const EARLIER = "src/extra.test.ts";
    for (const change of ["delete", "edit"] as const) {
      const repo = await checkout();
      const { runner } = suite(repo);
      await writeFile(join(repo.cwd, EARLIER), "// a test for a changed line\n");
      const first = await fix(repo, runner, generator(), [NUMERIC], { earlierSpecs: [EARLIER], maxFixes: 0 });
      expect(first.undecided).toBe(1);
      expect(Object.keys((await readJournal(first.journal)).specHashes ?? {})).toContain(EARLIER);
      if (change === "delete") await rm(join(repo.cwd, EARLIER));
      else await writeFile(join(repo.cwd, EARLIER), "// a test for a changed line \n");
      const gen = generator();
      const why = change === "delete" ? `${EARLIER} is gone from the checkout` : `${EARLIER} has changed since the run read it`;
      await expect(fix(repo, runner, gen, [], { resume: first.journal, report: undefined })).rejects.toThrow(new GapsFixRefused(`cannot resume ${first.journal}: ${why}`));
      expect(gen.asked).toHaveLength(0);
      expect((await readJournal(first.journal)).added).toEqual([]);
    }
  });

  it("does not count a run of a spec that is not there as catching a bug", async () => {
    const repo = await checkout();
    const { runner } = suite(repo);
    const inner = runner.run;
    runner.run = async (r, opts) => (opts.files.includes("src/gone.test.ts") ? result(FAILED) : inner(r, opts));
    const gen = generator();
    expect(statuses(await fix(repo, runner, gen, [NUMERIC], { earlierSpecs: ["src/gone.test.ts"] }))).toEqual(["added"]);
    expect(gen.asked).toHaveLength(1);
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

  it("leaves the spec byte-identical when every reply is refused, and reports it once", async () => {
    const repo = await checkout();
    const { runner } = suite(repo, () => false);
    const gen = generator();
    const summary = await fix(repo, runner, gen, [NUMERIC]);
    expect(summary.outcomes[0]).toMatchObject({ status: "refused", verdict: "bug_missed", attempts: 4, reason: "the test still passed with the bug planted (line 5, numeric: 20 to 21)" });
    expect(summary.written).toEqual([]);
    // The first reply and gate.max_repair_rounds more.
    expect(gen.asked).toHaveLength(1 + config.gate.max_repair_rounds);
    expect(summary).toMatchObject({ asked: 1, calls: 4 });
    expect(readFileSync(join(repo.cwd, SPEC)).equals(Buffer.from(SPEC_TEXT))).toBe(true);
    expect(gapsFixLines(summary)).toContain(`refused ${SOURCE}:5 numeric: 20 to 21: bug_missed: the test still passed with the bug planted (line 5, numeric: 20 to 21), after 4 replies\n`);
    expect(gapsFixLines(summary)).toContain("0 tests added, 0 more caught by an added test, 1 refused, 0 not tried. 4 generator calls.");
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

/** The first reply misses every bug, and any later one catches the bug it is asked about. */
const secondTry = (name: string, source: string): boolean => name !== "added 1" && (name !== "added 2" || source.includes("> 21"));
/** Each added case sees only the bug it was written for, so no gap is settled by an earlier test. */
const ownBugOnly = (name: string, source: string): boolean => (name === "added 1") === source.includes("> 21");

describe("runGapsFix repair", () => {
  it("sends a test that missed its bug back with the line and the edit, and keeps the second reply", async () => {
    const repo = await checkout();
    const { runner } = suite(repo, secondTry);
    const gen = generator();
    const summary = await fix(repo, runner, gen, [NUMERIC]);
    expect(summary.outcomes).toEqual([{ gap: await gapOf(repo, NUMERIC), status: "added", spec: SPEC, case: "added 2", attempts: 2 }]);
    expect(summary).toMatchObject({ asked: 1, calls: 2, written: [SPEC] });
    expect(await specNow(repo)).toBe(`${SPEC_TEXT.trimEnd()}\n\n${caseCode(2)}\n`);
    expect(gen.asked).toHaveLength(2);
    const repair = gen.asked[1];
    expect(repair?.message).toContain(`That test passed on both versions of the code, so it does not catch the bug. The bug is on line 5 of ${SOURCE}, numeric: 20 to 21:`);
    expect(repair?.message).toContain("```\nif (fee > 20) return 20;\n```\n\nbecomes\n\n```\nif (fee > 21) return 20;\n```");
    // The same chat goes on: the first prompt and reply are replayed, under the same system blocks.
    expect(repair?.history).toEqual([
      { role: "user", content: gen.asked[0]?.message },
      { role: "assistant", content: `\`\`\`ts\n${caseCode(1)}\n\`\`\`` },
    ]);
    expect(repair?.system).toEqual(gen.asked[0]?.system);
    expect(gapsFixLines(summary)).toContain(`"added 2" in ${SPEC} passes as the code is and fails with the bug, on reply 2\n`);
    expect(gapsFixLines(summary)).toContain("1 test added, 0 more caught by an added test, 0 refused, 0 not tried. 2 generator calls.");
  });

  it("asks once when gate.max_repair_rounds is 0", async () => {
    const repo = await checkout();
    const { runner } = suite(repo, secondTry);
    const gen = generator();
    const summary = await fix(repo, runner, gen, [NUMERIC], { config: { ...config, gate: { ...config.gate, max_repair_rounds: 0 } } });
    expect(summary.outcomes[0]).toMatchObject({ status: "refused", verdict: "bug_missed" });
    expect(summary.outcomes[0]?.attempts).toBeUndefined();
    expect(gen.asked).toHaveLength(1);
  });

  it("does not repair a rule violation", async () => {
    const repo = await checkout();
    const { runner, calls } = suite(repo);
    const gen = generator(() => '```ts\nit("added 1", () => {\n  expect(parkingFee(7)).toBe(parkingFee(7));\n  expect(true).toBe(true);\n});\n```');
    const summary = await fix(repo, runner, gen, [NUMERIC]);
    expect(summary.outcomes[0]?.status).toBe("refused");
    expect(["rule_violation", "tautological"]).toContain(summary.outcomes[0]?.verdict);
    expect(gen.asked).toHaveLength(1);
    // Only the suite's own measurement ran: the gate stopped at the rules.
    expect(calls.filter((c) => c.caseFilter !== undefined)).toEqual([]);
    expect(await specNow(repo)).toBe(SPEC_TEXT);
  });

  it("stops at once when a repaired reply breaks a rule", async () => {
    const repo = await checkout();
    const { runner } = suite(repo, () => false);
    const gen = generator((n) => (n === 1 ? `\`\`\`ts\n${caseCode(1)}\n\`\`\`` : '```ts\nit("added 2", () => {\n  expect(true).toBe(true);\n});\n```'));
    const summary = await fix(repo, runner, gen, [NUMERIC]);
    expect(summary.outcomes[0]?.status).toBe("refused");
    expect(summary.outcomes[0]?.verdict).toBe("declaration_snapshot");
    expect(summary.outcomes[0]?.attempts).toBe(2);
    expect(gen.asked).toHaveLength(2);
  });

  it("does not repair a planted run that was not judged", async () => {
    const repo = await checkout();
    const { runner } = suite(repo);
    const slow: Runner = {
      ...runner,
      run: async (r, opts) => {
        const run = await runner.run(r, opts);
        return run.ok ? run : { ...run, timedOut: true };
      },
    };
    const gen = generator();
    const summary = await fix(repo, slow, gen, [NUMERIC]);
    expect(summary.outcomes[0]).toMatchObject({ status: "refused", verdict: "not_judged" });
    expect(gen.asked).toHaveLength(1);
  });

  it("does not repair when the source moved while the reply was on its way, and plants nothing in it", async () => {
    const repo = await checkout();
    const { runner, calls } = suite(repo, secondTry);
    const edited = CLEAN.replace("fee > 20", "fee > 20.0");
    const gen = generator((n) => {
      writeFileSync(join(repo.cwd, SOURCE), edited);
      return `\`\`\`ts\n${caseCode(n)}\n\`\`\``;
    });
    const summary = await fix(repo, runner, gen, [NUMERIC]);
    expect(summary.outcomes[0]).toMatchObject({ status: "refused", verdict: "source_moved", reason: "the source moved while the case was being judged, so the bug could not be planted again; run --gaps again" });
    expect(gen.asked).toHaveLength(1);
    expect(calls.filter((c) => c.caseFilter !== undefined)).toEqual([]);
    expect(await readFile(join(repo.cwd, SOURCE), "utf8")).toBe(edited);
  });

  it("leaves a gap undecided when a signal ends a repair call, instead of journaling it as refused", async () => {
    const repo = await checkout();
    const signals = fakeSignals();
    const { runner } = suite(repo, secondTry);
    // The repair loop reads a call that throws as a reply that never came, whatever stopped it.
    const gen = generator((n) => {
      if (n === 2) {
        signals.fire("SIGTERM");
        throw new Error("the call was cut off");
      }
      return `\`\`\`ts\n${caseCode(n)}\n\`\`\``;
    });
    const summary = await fix(repo, runner, gen, [NUMERIC], { abort: watchForAbort(signals.source) });
    expect(summary.outcomes).toMatchObject([{ status: "not_tried", reason: "stopped by SIGTERM" }]);
    expect(summary).toMatchObject({ undecided: 1, aborted: "SIGTERM" });
    expect(await readJournal(summary.journal)).toMatchObject({ status: "aborted", added: [] });
    expect(await specNow(repo)).toBe(SPEC_TEXT);
  });

  it("reports a reply the repair call never gave as a refusal, with the verdict that sent it back", async () => {
    const repo = await checkout();
    const { runner } = suite(repo, secondTry);
    const gen = generator((n) => {
      if (n === 2) throw new Error("the backend went away");
      return `\`\`\`ts\n${caseCode(n)}\n\`\`\``;
    });
    const summary = await fix(repo, runner, gen, [NUMERIC]);
    expect(summary.outcomes[0]).toMatchObject({ status: "refused", verdict: "bug_missed" });
    expect(summary.undecided).toBe(0);
  });
});

describe("runGapsFix journal and resume", () => {
  const twoGaps = [NUMERIC, RELATIONAL];

  it("journals every decision beside a copy of the gaps report, with raw hashes of what it read and wrote", async () => {
    const repo = await checkout();
    const { runner } = suite(repo, ownBugOnly);
    const gen = generator(undefined, 100);
    const summary = await fix(repo, runner, gen, twoGaps);
    const journal = await readJournal(summary.journal);
    expect(summary.journal).toBe(journalPath(join(repo.root, config.state_dir), journal.id));
    const gap = await gapOf(repo, NUMERIC);
    const other = await gapOf(repo, RELATIONAL);
    expect(journal).toMatchObject({ kind: "gaps", repo: "audit-gaps", status: "finished", accepted: [], tokens: 200, specHashKind: "raw", sourceHashKind: "raw" });
    expect(journal.reason).toBeUndefined();
    expect(journal.added).toEqual([
      { spec: SPEC, bug: NUMERIC, fingerprint: gap.fingerprint, attempts: 1, status: "added", case: "added 1", passes: config.gate.k, source: SOURCE, line: 5, edit: "numeric: 20 to 21", lines: 3 },
      { spec: SPEC, bug: RELATIONAL, fingerprint: other.fingerprint, attempts: 1, status: "added", case: "added 2", passes: config.gate.k, source: SOURCE, line: 5, edit: other.description, lines: 3 },
    ]);
    expect(journal.gapsReport).toBe(summary.journal.replace(/\.json$/, ".gaps.json"));
    expect(JSON.parse(await readFile(journal.gapsReport as string, "utf8"))).toEqual(reportOf([gap, other]));
    expect(journal.specHashes).toEqual({ [SPEC]: await sourceFileHash(repo.cwd, SPEC) });
    expect(journal.sourceHashes).toEqual({ [SOURCE]: await sourceFileHash(repo.cwd, SOURCE) });
  });

  it("records the commit the run started on when git names one", async () => {
    const repo = await checkout();
    const git = (exitCode: number) => async (_cmd: string, args: string[]): Promise<GitExecResult> => (args[0] === "rev-parse" ? { stdout: "abc123\n", stderr: "", exitCode } : cleanGit());
    const named = await fix(repo, suite(repo).runner, generator(), [NUMERIC], { exec: git(0) });
    expect((await readJournal(named.journal)).baseSha).toBe("abc123");
    const second = await checkout();
    const unnamed = await fix(second, suite(second).runner, generator(), [NUMERIC], { exec: git(128) });
    expect((await readJournal(unnamed.journal)).baseSha).toBeUndefined();
  });

  it("journals a refusal with its verdict, its reason and how many replies it took, and a gap an added test caught", async () => {
    const repo = await checkout();
    const { runner } = suite(repo, () => false);
    const refused = await fix(repo, runner, generator(), [NUMERIC]);
    expect((await readJournal(refused.journal)).added).toMatchObject([
      { bug: NUMERIC, status: "refused", verdict: "bug_missed", attempts: 4, reason: "the test still passed with the bug planted (line 5, numeric: 20 to 21)" },
    ]);
    const second = await checkout();
    const caught = await fix(second, suite(second).runner, generator(), twoGaps);
    expect((await readJournal(caught.journal)).added?.[1]).toEqual({ spec: SPEC, bug: RELATIONAL, fingerprint: (await gapOf(second, RELATIONAL)).fingerprint, attempts: 0, status: "caught", case: "added 1", source: SOURCE, line: 5, edit: "relational: > to <=" });
  });

  /** A run of two gaps that a signal stops as the second gap's first reply comes back. */
  async function killed(repo: RepoConfig, gen: ReturnType<typeof generator>, signals = fakeSignals()): Promise<GapsFixSummary> {
    const { runner } = suite(repo, ownBugOnly);
    let fired = false;
    const stopping: Runner = {
      ...runner,
      run: async (r, opts) => {
        if (gen.asked.length === 2 && !fired) {
          fired = true;
          signals.fire("SIGTERM");
        }
        return runner.run(r, opts);
      },
    };
    return fix(repo, stopping, gen, twoGaps, { abort: watchForAbort(signals.source) });
  }

  it("finishes a run killed after its first decision from the journal, without the report and without asking again", async () => {
    const repo = await checkout();
    const gen = generator();
    const stopped = await killed(repo, gen);
    expect(statuses(stopped)).toEqual(["added", "not_tried"]);
    expect(stopped).toMatchObject({ aborted: "SIGTERM", undecided: 1, asked: 2, calls: 2 });
    const after = await readJournal(stopped.journal);
    expect(after).toMatchObject({ status: "aborted", reason: "stopped by SIGTERM" });
    expect(after.added?.map((e) => e.bug)).toEqual([NUMERIC]);
    expect(await specNow(repo)).toBe(`${SPEC_TEXT.trimEnd()}\n\n${caseCode(1)}\n`);

    const { runner, calls } = suite(repo, ownBugOnly);
    const resumed = await fix(repo, runner, gen, [], { report: undefined, resume: stopped.journal });
    expect(resumed.journal).toBe(stopped.journal);
    expect(resumed.outcomes).toEqual([
      { gap: await gapOf(repo, NUMERIC), status: "added", spec: SPEC, case: "added 1" },
      { gap: await gapOf(repo, RELATIONAL), status: "added", spec: SPEC, case: "added 3" },
    ]);
    expect(resumed).toMatchObject({ undecided: 0, written: [SPEC] });
    // One more call, for the gap that had no decision. The decided one is not asked about or planted again as a gap.
    expect(gen.asked).toHaveLength(3);
    expect(gen.asked[2]?.message.split("\n")[0]).toBe(gapLine(await gapOf(repo, RELATIONAL)));
    expect(calls.some((c) => c.caseFilter === "added 1" && c.source.includes("> 21"))).toBe(false);
    expect(await specNow(repo)).toBe(`${SPEC_TEXT.trimEnd()}\n\n${caseCode(1)}\n\n${caseCode(3)}\n`);
    const done = await readJournal(stopped.journal);
    expect(done.status).toBe("finished");
    expect(done.reason).toBeUndefined();
    expect(done.added?.map((e) => [e.bug, e.status, e.case])).toEqual([
      [NUMERIC, "added", "added 1"],
      [RELATIONAL, "added", "added 3"],
    ]);
    expect(done.specHashes).toEqual({ [SPEC]: await sourceFileHash(repo.cwd, SPEC) });
  });

  it("refuses a resume when a spec changed since the run wrote it, naming the file, even by whitespace alone", async () => {
    const repo = await checkout();
    const gen = generator();
    const stopped = await killed(repo, gen);
    await writeFile(join(repo.cwd, SPEC), `${await specNow(repo)}\n`);
    const { runner, calls } = suite(repo);
    await expect(fix(repo, runner, gen, [], { report: undefined, resume: stopped.journal })).rejects.toThrow(
      new GapsFixRefused(`cannot resume ${stopped.journal}: ${SPEC} has changed since the run wrote it`),
    );
    expect(calls).toEqual([]);
    expect(gen.asked).toHaveLength(2);
  });

  it("refuses a resume when a spec the run only read has changed or is gone", async () => {
    const repo = await checkout();
    const summary = await fix(repo, suite(repo, () => false).runner, generator(), [NUMERIC], { maxFixes: 0 });
    expect(summary.undecided).toBe(1);
    await writeFile(join(repo.cwd, SPEC), SPEC_TEXT.replace("(2)", "(3)").replace("toBe(6)", "toBe(9)"));
    await expect(fix(repo, suite(repo).runner, generator(), [], { report: undefined, resume: summary.journal })).rejects.toThrow(`${SPEC} has changed since the run read it`);
    await rm(join(repo.cwd, SPEC));
    await expect(fix(repo, suite(repo).runner, generator(), [], { report: undefined, resume: summary.journal })).rejects.toThrow(`${SPEC} is gone from the checkout`);
  });

  it("refuses a resume when a source changed since the run read it, naming the file, even by whitespace alone", async () => {
    const repo = await checkout();
    const gen = generator();
    const stopped = await killed(repo, gen);
    await writeFile(join(repo.cwd, SOURCE), `${CLEAN}\n`);
    await expect(fix(repo, suite(repo).runner, gen, [], { report: undefined, resume: stopped.journal })).rejects.toThrow(
      new GapsFixRefused(`cannot resume ${stopped.journal}: ${SOURCE} has changed since the run read it`),
    );
    await rm(join(repo.cwd, SOURCE));
    await expect(fix(repo, suite(repo).runner, gen, [], { report: undefined, resume: stopped.journal })).rejects.toThrow(`${SOURCE} is gone from the checkout`);
    expect(gen.asked).toHaveLength(2);
  });

  it("refuses a resume of a journal that is not a gaps run, belongs to another repo, or has lost its report", async () => {
    const repo = await checkout();
    const stopped = await killed(repo, generator());
    const journal = await readJournal(stopped.journal);
    const resume = (path: string): Promise<GapsFixSummary> => fix(repo, suite(repo).runner, generator(), [], { report: undefined, resume: path });
    const variant = async (name: string, change: Partial<RunJournal>): Promise<string> => {
      const path = join(repo.cwd, `${name}.json`);
      await writeJournal(path, { ...journal, ...change });
      return path;
    };
    await expect(resume(join(repo.cwd, "none.json"))).rejects.toThrow(GapsFixRefused);
    await expect(resume(await variant("audit", { kind: "audit" }))).rejects.toThrow("is not an audit --gaps --fix journal, so it cannot be finished as one");
    await expect(resume(await variant("other", { repo: "other" }))).rejects.toThrow('belongs to repo "other", not "audit-gaps"');
    await expect(resume(await variant("unnamed", { gapsReport: undefined }))).rejects.toThrow("names no gaps report");
    await expect(resume(await variant("lost", { gapsReport: join(repo.cwd, "lost.gaps.json") }))).rejects.toThrow("cannot read the gaps report");
    await writeFile(join(repo.cwd, "bad.gaps.json"), "{}");
    await expect(resume(await variant("bad", { gapsReport: join(repo.cwd, "bad.gaps.json") }))).rejects.toThrow("cannot read the gaps report");
  });

  it("takes a gaps journal with no added field as a run that decided nothing", async () => {
    const repo = await checkout();
    const stopped = await killed(repo, generator());
    const journal = await readJournal(stopped.journal);
    await writeFile(join(repo.cwd, SPEC), SPEC_TEXT);
    const bare = join(repo.cwd, "bare.json");
    const { added: _added, specHashes: _hashes, ...rest } = journal;
    await writeJournal(bare, rest as RunJournal);
    const gen = generator();
    const resumed = await fix(repo, suite(repo, ownBugOnly).runner, gen, [], { report: undefined, resume: bare });
    expect(statuses(resumed)).toEqual(["added", "added"]);
    expect(gen.asked).toHaveLength(2);
    expect((await readJournal(bare)).added).toHaveLength(2);
  });

  it("counts --max-fixes across a resume", async () => {
    const repo = await checkout();
    const gen = generator();
    const first = await fix(repo, suite(repo, ownBugOnly).runner, gen, twoGaps, { maxFixes: 1 });
    expect(statuses(first)).toEqual(["added", "not_tried"]);
    expect(first).toMatchObject({ capped: true, undecided: 1, asked: 1 });
    expect(await readJournal(first.journal)).toMatchObject({ status: "finished", reason: "--max-fixes 1 reached, so the remaining bugs were left for the next run." });

    // The same cap: the one bug it allows was asked about before the resume.
    const same = await fix(repo, suite(repo, ownBugOnly).runner, gen, [], { report: undefined, resume: first.journal, maxFixes: 1 });
    expect(statuses(same)).toEqual(["added", "not_tried"]);
    expect(same.outcomes[1]?.reason).toBe("--max-fixes 1 reached");
    expect(gen.asked).toHaveLength(1);

    const more = await fix(repo, suite(repo, ownBugOnly).runner, gen, [], { report: undefined, resume: first.journal, maxFixes: 2 });
    expect(statuses(more)).toEqual(["added", "added"]);
    expect(more).toMatchObject({ capped: false, undecided: 0, asked: 2, calls: 2 });
    expect(gen.asked).toHaveLength(2);
  });

  it("leaves a run stopped at a ceiling resumable, and charges the journal for both halves", async () => {
    const repo = await checkout();
    const gen = generator(undefined, 100);
    const first = await fix(repo, suite(repo, ownBugOnly).runner, gen, twoGaps, { limits: createLimits({ maxTokens: 50 }) });
    expect(first).toMatchObject({ limit: "tokens", undecided: 1, tokens: 100 });
    expect(await readJournal(first.journal)).toMatchObject({ status: "finished", reason: "Stopped early: the run-wide token ceiling was reached, so the remaining bugs were left for a resume.", tokens: 100 });
    // A fresh generator, as a new process has: it reports only what the resume spent.
    const again = generator((n) => `\`\`\`ts\n${caseCode(n + 1)}\n\`\`\``, 100);
    const resumed = await fix(repo, suite(repo, (name, source) => (name === "added 1") === source.includes("> 21")).runner, again, [], { report: undefined, resume: first.journal });
    expect(statuses(resumed)).toEqual(["added", "added"]);
    expect(resumed.tokens).toBe(200);
    expect((await readJournal(first.journal)).tokens).toBe(200);
  });

  it("closes the journal as aborted with the error when the run breaks partway", async () => {
    const repo = await checkout();
    const gen = generator((n) => {
      if (n === 2) throw new Error("the backend went away");
      return `\`\`\`ts\n${caseCode(n)}\n\`\`\``;
    });
    const failed = (await fix(repo, suite(repo, ownBugOnly).runner, gen, twoGaps).catch((e: unknown) => e)) as GapsFixFailed;
    expect(failed).toBeInstanceOf(GapsFixFailed);
    expect(failed.summary.undecided).toBe(1);
    expect(await readJournal(failed.summary.journal)).toMatchObject({ status: "aborted", reason: "the backend went away" });
  });

  it("leaves a journal pr --from opens the PR from: the bug's line and edit, the added lines and the suite's covered lines", async () => {
    const repo = await checkout();
    const summary = await fix(repo, suite(repo).runner, generator(), [NUMERIC]);
    const journal = await readJournal(summary.journal);
    expect(journal).toMatchObject({ gapsListed: 1, suiteLines: { before: 6, after: 6 } });
    expect(journal.added).toMatchObject([{ status: "added", source: SOURCE, line: 5, edit: "numeric: 20 to 21", lines: 3, passes: config.gate.k }]);
    const asked: { files: string[]; title: string; body: string; sizes?: { path: string; lines: number }[] }[] = [];
    await openPrFromJournal({
      config,
      repo,
      journal,
      log,
      openPr: async (a) => {
        asked.push(a);
        return ["u"];
      },
    });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ files: [SPEC], title: "covergen audit: 1 test added for bugs the suite missed in audit-gaps", sizes: [{ path: SPEC, lines: 3 }] });
    expect(asked[0]?.body).toContain(`| ${SPEC} | added 1 | ${SOURCE}:5 | numeric: 20 to 21 | ${config.gate.k} of ${config.gate.k} |`);
    expect(asked[0]?.body).toContain("Line coverage is unchanged: the suite covered 6 source lines before");
  });

  it("records the line an added test newly covers, so the PR says how far coverage rose", async () => {
    const repo = await checkout();
    const { runner } = suite(repo);
    const inner = runner.run;
    // Line 7 is covered only once the added case is in the spec.
    runner.run = async (r, opts) => {
      const ran = await inner(r, opts);
      if (ran.lcovPath && !(await specNow(repo)).includes("added 1")) {
        await writeFile(ran.lcovPath, (await readFile(ran.lcovPath, "utf8")).replace("DA:7,1", "DA:7,0"), "utf8");
      }
      return ran;
    };
    const summary = await fix(repo, runner, generator(), [NUMERIC]);
    expect(statuses(summary)).toEqual(["added"]);
    const journal = await readJournal(summary.journal);
    expect(journal.suiteLines).toEqual({ before: 5, after: 6 });
    expect(gapsFixBody(journal)).toContain("Line coverage rose by 1 line: the suite covered 5 source lines before and covers 6 with these tests.");
  });

  it("keeps the covered lines of the first measurement as the ones before, across a resume", async () => {
    const repo = await checkout();
    const twoGaps = [NUMERIC, RELATIONAL];
    const first = await fix(repo, suite(repo, ownBugOnly).runner, generator(), twoGaps, { maxFixes: 1 });
    const stored = await readJournal(first.journal);
    await writeJournal(first.journal, { ...stored, suiteLines: { before: 5, after: 6 } });
    await fix(repo, suite(repo, ownBugOnly).runner, generator((n) => `\`\`\`ts\n${caseCode(n + 1)}\n\`\`\``), [], { report: undefined, resume: first.journal });
    expect((await readJournal(first.journal)).suiteLines).toEqual({ before: 5, after: 6 });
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
    journal: "/state/runs/j.json",
    calls: 1,
    undecided: 0,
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

  it("says how to finish a run that left bugs undecided, and exits 130 when a signal was why", async () => {
    const gap = await gapOf(await checkout(), NUMERIC);
    const left = { ...summaryOf(gap, "added"), undecided: 1 };
    const finish = "Finish the run with: covergen audit --repo audit-gaps --resume /state/runs/j.json\n";
    const capped = await command(reportOf([gap]), async () => left);
    expect(capped.code).toBe(EXIT_OK);
    expect(capped.out.endsWith(`${gapsFixLines(left)}${finish}`)).toBe(true);
    const signals = fakeSignals();
    const stopped = await command(
      reportOf([gap]),
      async () => {
        signals.fire("SIGTERM");
        return { ...left, aborted: "SIGTERM" };
      },
      {},
      signals,
    );
    expect(stopped.code).toBe(EXIT_ABORTED);
    expect(stopped.out.endsWith(`Journal: /state/runs/j.json\n${finish}`)).toBe(true);
    // Nothing left, nothing to finish.
    expect((await command(reportOf([gap]), async () => summaryOf(gap, "added"))).out).not.toContain("Finish the run with");
  });

  it("says how to finish a run that broke partway", async () => {
    const gap = await gapOf(await checkout(), NUMERIC);
    const out: string[] = [];
    const run = auditCommand({
      config,
      repo: await checkout(),
      log,
      opts: opts(),
      gaps: async () => reportOf([gap]),
      gapsFix: async () => {
        throw new GapsFixFailed(new Error("the backend went away"), { ...summaryOf(gap, "added"), undecided: 2 });
      },
      out: (t) => out.push(t),
      abort: watchForAbort(fakeSignals().source),
    });
    await expect(run).rejects.toThrow("the backend went away");
    expect(out.join("").endsWith("Finish the run with: covergen audit --repo audit-gaps --resume /state/runs/j.json\n")).toBe(true);
  });

  /** `covergen audit --resume <journal>` on a journal of the given kind, with every step stubbed. */
  async function resumeCommand(kind: RunJournal["kind"] | "unreadable", over: Partial<AuditOpts> = {}, journal: Partial<RunJournal> = {}) {
    const repo = await checkout();
    const path = join(repo.cwd, "journal.json");
    if (kind === "unreadable") await writeFile(path, "not json");
    else await writeJournal(path, { ...newJournal("audit-gaps", "j1"), ...(kind === undefined ? {} : { kind }), ...journal });
    const gap = await gapOf(repo, NUMERIC);
    const ran: string[] = [];
    const seen: GapsFixArgs[] = [];
    const out: string[] = [];
    const code = auditCommand({
      config,
      repo,
      log,
      opts: { repo: "audit-gaps", limit: "0", deep: false, pr: false, minSavingsMs: "0", resume: path, ...over },
      audit: async () => {
        throw new Error("a resume must not audit");
      },
      gaps: async () => {
        throw new Error("a resume must not list the gaps again");
      },
      gapsFix: async (args) => {
        ran.push("gaps fix");
        seen.push(args);
        return summaryOf(gap, "added");
      },
      fix: async (args) => {
        ran.push(`audit fix ${args.resume === path ? "resume" : "fresh"}`);
        return { journal: path, status: "finished", rewritten: [], removed: [], kept: [], untouched: [], capped: false, tokens: 0 };
      },
      out: (t) => out.push(t),
      err: () => undefined,
      abort: watchForAbort(fakeSignals().source),
    });
    return { code, ran, seen, path, out };
  }

  it("finishes a gaps journal with --resume alone, without listing the gaps again", async () => {
    const resumed = await resumeCommand("gaps", { maxFixes: "4" });
    expect(await resumed.code).toBe(EXIT_OK);
    expect(resumed.ran).toEqual(["gaps fix"]);
    expect(resumed.seen[0]).toMatchObject({ resume: resumed.path, maxFixes: 4 });
    expect(resumed.seen[0]?.report).toBeUndefined();
    expect(resumed.out.join("")).toContain("1 test added");
  });

  it("leaves the resume of an audit --fix journal, of one with no kind and of an unreadable one to audit --fix", async () => {
    for (const kind of ["audit", undefined, "unreadable"] as const) {
      const resumed = await resumeCommand(kind);
      expect(await resumed.code, String(kind)).toBe(EXIT_NONE_ACCEPTED);
      expect(resumed.ran, String(kind)).toEqual(["audit fix resume"]);
    }
  });

  it("refuses --gaps with --resume", async () => {
    const withGaps = await resumeCommand("gaps", { gaps: true });
    await expect(withGaps.code).rejects.toThrow("finish a stopped --gaps --fix run with --resume <journal> alone");
    expect(withGaps.ran).toEqual([]);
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
