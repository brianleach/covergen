/**
 * covergen audit --gaps --fix: add a test for each planted bug the suite misses.
 *
 * `--gaps` lists the bugs. This takes them in report order, plants each again
 * by its id and line fingerprint, asks the generator for one new case that
 * passes on the code as it is and fails with that bug, and keeps the case only
 * when the gap gate accepts it. A new covered line is never required, which is
 * why none of this can go through the unit gate.
 *
 * One added test often catches more than the bug it was written for, so before
 * a call is spent on the next gap it is planted against the tests this run has
 * already added, and one of them failing settles it for free.
 *
 * A reply the gate refuses goes back to the generator with the reason, up to
 * `gate.max_repair_rounds` times. A rule violation, a source that moved and a
 * planted run that was not judged are not repaired.
 *
 * Every decision is journaled as it is made, beside a copy of the gaps report,
 * so a run stopped by a signal or a ceiling is finished with `--resume`: the
 * gaps are not listed again and no decided bug is asked about twice. Nothing is
 * branched or pushed here: a PR is opened from the journal, by `--pr` or by
 * `covergen pr --from`. The spec and the source the gate changes are guarded, so
 * a signal puts them back and the tests already added stay. The run-wide
 * ceilings are checked between gaps.
 */

import { existsSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { plant, snapshot, stoppable, stoppableGenerators, Stopped, watched, type AbortWatch } from "./abort.js";
import { sourceLines } from "./audit.js";
import { asideLines, asidesOf, type Aside } from "./aside.js";
import { provenOn } from "./branch-base.js";
import { countLines } from "./chunk.js";
import { stateDirFor, type Config } from "./config.js";
import { evaluateAddedCase, type GapGateResult, type GapGateStatus } from "./gap-gate.js";
import type { Gap, GapsReport } from "./gaps.js";
import { classifyFailure, mutantCompiled, spliceBlock, tailOf } from "./gate.js";
import { extractCode, hashCode } from "./generate.js";
import { matchesSources } from "./git.js";
import { driftedGapsFiles, driftedGapsSpecs, journalId, journalPath, newJournal, rawHash, rawHashNow, readJournal, sourceFileHash, writeJournal, type AddedEntry, type JournalStatus, type RunJournal } from "./journal.js";
import { discardCoverageDir, readLcov } from "./lcov.js";
import { ceilingHit, totalTokens, type LimitKind, type RunLimits } from "./limits.js";
import { warnAlways, type Logger } from "./logger.js";
import { createGenerators, type Generators } from "./pipeline.js";
import { runCmd, type CmdExec } from "./pr.js";
import { loadIdiomPack, numberLines, outputFormat } from "./prompt.js";
import { dirtySpecs } from "./removal.js";
import { GAP_SHARED_ROUNDS, GAP_UNREPAIRED, gapRepairMessage, repairLoop, type GapRepairCandidate, type RepairableCandidate } from "./repair.js";
import { mutantsById, type ReplantedMutant } from "./replant.js";
import { tokensOf } from "./rewrite.js";
import { rulesText } from "./rules.js";
import type { runCommand } from "./runners/exec.js";
import { coverageRefusal, getRunner } from "./runners/index.js";
import type { PromptBlocks, RepoConfig, Runner, RunnerName } from "./types.js";

/** Thrown before anything is edited when the run must not start. The CLI exits EXIT_ERROR on it. */
export class GapsFixRefused extends Error {}

/**
 * The run broke partway, on something other than a refusal or a signal. It
 * carries what was decided up to then, so tests already added are still
 * reported, and the error that ended it.
 */
export class GapsFixFailed extends Error {
  readonly summary: GapsFixSummary;
  override readonly cause: unknown;

  constructor(cause: unknown, summary: GapsFixSummary) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "GapsFixFailed";
    this.cause = cause;
    this.summary = summary;
  }
}

/** What became of one gap. */
export interface GapOutcome {
  gap: Gap;
  /** added: a new case catches it. caught: a case added earlier in this run already does. */
  status: "added" | "caught" | "refused" | "not_tried";
  /** The spec the catching case is in, for added and caught. */
  spec?: string;
  /** The catching case's name, for added and caught, when it is known. */
  case?: string;
  /** The gate's verdict on a refused case, when the gate was reached. */
  verdict?: GapGateStatus;
  /** Why it was refused or not tried. */
  reason?: string;
  /** Replies the generator gave for it, when more than one. */
  attempts?: number;
}

export interface GapsFixArgs {
  config: Config;
  repo: RepoConfig;
  log: Logger;
  /** The gaps report this run acts on. Unset on a resume, which reads the journal's own copy. */
  report?: GapsReport;
  /**
   * Specs the same command has just added tests to. They hold edits nobody
   * committed, and one of those tests may catch a listed bug already.
   */
  earlierSpecs?: string[];
  /**
   * The journal of the run that added them. Its tests, outcomes and tokens are
   * taken over, so this run's journal is enough for the whole pull request.
   */
  linesJournal?: string;
  apiKey?: string;
  limits: RunLimits;
  /** Bugs asked about at most, counted across a resume. */
  maxFixes: number;
  /** Injected in tests so no model is called. */
  generators?: Pick<Generators, "generator" | "repairer">;
  runner?: Runner;
  /** Runs git, for the dirty check. */
  exec?: CmdExec;
  /** Runs repo.validate commands inside the gate. */
  validateExec?: typeof runCommand;
  abort?: AbortWatch;
  /** A journal path to finish instead of starting a new run. */
  resume?: string;
  now?: Date;
}

export interface GapsFixSummary {
  /** The run journal, which `--resume` finishes the run from. */
  journal: string;
  /** One per gap of the report, in report order, a resumed run's earlier decisions included. */
  outcomes: GapOutcome[];
  /** Specs the run wrote a case into. */
  written: string[];
  /** Bugs the generator was asked about. */
  asked: number;
  /** Replies the generator gave, the repair rounds included. */
  calls: number;
  /** Gaps left without a decision, which a resume takes. */
  undecided: number;
  /** Specs saved with a case being tried in them, and where that version is now. */
  asides?: Aside[];
  /** Runner warnings in force for this run, when there were any. */
  warnings?: string[];
  aborted?: NodeJS.Signals;
  limit?: LimitKind;
  /** True when --max-fixes left gaps for the next run. */
  capped: boolean;
  /** Tokens the journal has charged, a resumed run's earlier ones included. */
  tokens: number;
}

export interface GapPromptArgs {
  /** Idiom pack markdown, verbatim. */
  idiomPack: string;
  /** Rendered rules registry, from rules.ts. */
  rulesText: string;
  runner: RunnerName;
  gap: Gap;
  /** The whole source file the bug is planted in. */
  sourceText: string;
  /** The line as the planted bug leaves it. */
  editedLine: string;
  /** The spec the case is added to, and its text as it is now. */
  spec: string;
  specText: string;
}

/** The fixed first line of the volatile block. A replayed generator keys on it. */
export const gapLine = (gap: Pick<Gap, "path" | "line" | "description">): string => `Bug to catch: line ${gap.line} of ${gap.path}, ${gap.description}.`;

/**
 * The three cache tiers of the unit prompt, with the unit prompt's idiom pack,
 * rules and reply shape in the stable block: only the job differs.
 */
export function buildGapBlocks(args: GapPromptArgs): PromptBlocks {
  const { gap, runner, spec } = args;
  const stable = [
    `You write ${runner} tests for an existing codebase. Every line of the file you are given is already run by some test, and the tests still miss a bug: one small edit to one line that the whole suite passes with. Write one new test case that passes on the code as it is and fails with that edit.`,
    "",
    args.idiomPack.trim().length > 0
      ? ["Repository test conventions (follow them exactly):", "", args.idiomPack.trim()].join("\n")
      : "There is no idiom pack for this repository. Follow the conventions visible in the existing spec below.",
    "",
    args.rulesText,
    "- Write exactly one test case, at the top level of the file, not wrapped in a describe or any other block.",
    "- Give it a name that shares no wording with an existing case: it must not contain an existing case's name, be contained in one, or use characters that have a meaning in a pattern, such as ( ) [ ] . * + ? | ^ $.",
    "- Never focus or skip anything: no only, no skip, no todo, on the case or around it.",
    "- Pick an input for which the code as it is and the edited code give different results, and assert on the exact result the code as it is gives.",
    "- The gate runs your case alone on the code as it is, then again with the edit made. It has to pass the first and fail the second. Covering a new line is not required and earns nothing.",
    "- Use only what the spec file already imports or declares. Nothing can be added outside the case.",
    "- No helper scaffolding. Inline the setup, and keep it the length a reviewer would write by hand.",
    "",
    outputFormat(runner, false),
  ].join("\n");

  const semiStable = [
    `File under test: ${gap.path} (line numbers added for reference).`,
    "",
    "```",
    numberLines(args.sourceText),
    "```",
    "",
    `The spec file ${spec} your case is added to. Match its style, helpers, and setup:`,
    "",
    "```",
    args.specText,
    "```",
  ].join("\n");

  const volatile = [
    gapLine(gap),
    "",
    "The line as it is:",
    "",
    "```",
    gap.text,
    "```",
    "",
    "The line with the edit, which every test in the suite still passes with:",
    "",
    "```",
    args.editedLine.trim(),
    "```",
    "",
    `Write one new test case for ${spec} that passes on this code and fails with that edit.`,
    "",
    "Return one fenced code block and nothing else.",
  ].join("\n");

  return { stable, semiStable, volatile };
}

const describeGap = (gap: Gap): string => `${gap.path}:${gap.line} ${gap.description}`;
const firstLine = (text: string): string => text.split("\n")[0] ?? "";

export async function runGapsFix(args: GapsFixArgs): Promise<GapsFixSummary> {
  return watched(args.abort, (watch) => fixGaps(args, watch));
}

/** One reply for one bug, as the repair loop carries it. */
interface GapCandidate extends RepairableCandidate, GapRepairCandidate {}

async function readReport(path: string): Promise<GapsReport> {
  try {
    const report = JSON.parse(await readFile(path, "utf8")) as GapsReport;
    if (!Array.isArray(report.gaps)) throw new Error("no gaps");
    return report;
  } catch {
    throw new GapsFixRefused(`cannot read the gaps report ${path} that the journal names, so the run cannot be resumed`);
  }
}

const outcomeOf = (gap: Gap, e: AddedEntry): GapOutcome => ({
  gap,
  status: e.status,
  ...(e.status === "added" || e.status === "caught" ? { spec: e.spec, ...(e.case === undefined ? {} : { case: e.case }) } : {}),
  ...(e.verdict === undefined ? {} : { verdict: e.verdict as GapGateStatus }),
  ...(e.reason === undefined ? {} : { reason: e.reason }),
  ...(e.attempts > 1 ? { attempts: e.attempts } : {}),
});

async function fixGaps(args: GapsFixArgs, watch: AbortWatch): Promise<GapsFixSummary> {
  const { config, repo, log, limits } = args;
  const exec = args.exec ?? runCmd;
  const runner = stoppable(args.runner ?? getRunner(repo.runner), watch);
  const refusal = await coverageRefusal(runner, repo);
  if (refusal !== undefined) throw new GapsFixRefused(refusal);
  if (!runner.listCases) throw new GapsFixRefused(`the ${runner.name} runner cannot name a single case, so an added case cannot be judged alone and --gaps --fix has nothing to do`);
  const warnings = (await runner.warnings?.(repo)) ?? [];
  for (const warning of warnings) warnAlways(log, { repo: repo.name }, warning);
  const stateDir = stateDirFor(config, repo);
  const specOf = (gap: Gap): string => repo.specPath(gap.path);

  let journal: RunJournal;
  let path: string;
  let report: GapsReport;
  let first: RunJournal | undefined;
  if (args.resume) {
    path = resolve(args.resume);
    try {
      journal = await readJournal(path);
    } catch (err) {
      throw new GapsFixRefused(err instanceof Error ? err.message : String(err));
    }
    if (journal.kind !== "gaps") throw new GapsFixRefused(`${path} is not an audit --gaps --fix journal, so it cannot be finished as one`);
    if (journal.repo !== repo.name) throw new GapsFixRefused(`${path} belongs to repo "${journal.repo}", not "${repo.name}"`);
    if (!journal.gapsReport) throw new GapsFixRefused(`${path} names no gaps report, so the run cannot be resumed`);
    report = await readReport(journal.gapsReport);
    // The run's own added cases are in these hashes, so a spec it wrote is not checked for being dirty.
    const drift = await driftedGapsFiles(repo.cwd, journal);
    if (drift.length > 0) throw new GapsFixRefused(`cannot resume ${path}: ${drift.join("; ")}`);
    journal = { ...journal, added: journal.added ?? [], specHashes: journal.specHashes ?? {} };
    if (journal.changedSince === undefined) {
      // A spec an older journal holds no hash of is taken as it is now. Never for a change, whose specs go into a pull request.
      const hashes = journal.specHashes as Record<string, string | null>;
      for (const spec of new Set(report.gaps.map(specOf))) {
        const hash = rawHashNow(repo.cwd, spec);
        if (hash !== undefined) hashes[spec] ??= hash;
      }
    }
  } else {
    if (!args.report) throw new Error("runGapsFix needs a report or a journal to resume");
    report = args.report;
    const specs = [...new Set(report.gaps.map(specOf))];
    const earlierSpecs = args.earlierSpecs ?? [];
    // Hashed before they are asked about, so an edit made in between shows up as one.
    const clean = new Map([...new Set([...specs, ...earlierSpecs])].sort().map((spec) => [spec, rawHashNow(repo.cwd, spec)]));
    const dirty = await dirtySpecs(repo, specs.filter((spec) => !earlierSpecs.includes(spec)), exec);
    if (dirty.length > 0) throw new GapsFixRefused(`uncommitted changes on ${dirty.join(", ")}: commit or stash them and run the audit again`);
    first = args.linesJournal === undefined ? undefined : await readJournal(args.linesJournal);
    const moved = first ? await driftedGapsSpecs(repo.cwd, first) : [];
    if (moved.length > 0) throw new GapsFixRefused(`${moved.join(", ")}, so the missed bugs were not asked about: put the files back or run the audit again`);
    journal = { ...newJournal(repo.name, journalId(args.now), args.now), kind: "gaps", added: [], gapsListed: report.gaps.length, specHashes: {}, specHashKind: "raw", sourceHashes: {}, sourceHashKind: "raw" };
    if (report.changedSince !== undefined) {
      journal.changedSince = report.changedSince;
      if (report.uncovered?.length === 0) journal.lineOutcomes = [];
    }
    if (earlierSpecs.length > 0) journal.earlierSpecs = earlierSpecs;
    path = journalPath(stateDir, journal.id);
    const { branch, baseSha } = await provenOn(repo.root, exec);
    if (baseSha !== undefined) journal.baseSha = baseSha;
    if (branch !== undefined && report.changedSince !== undefined) journal.branch = branch;
    if (first) {
      // Where the first half's tests were proven stands for the whole run.
      const { accepted, lineOutcomes, tokens } = first;
      Object.assign(journal, { accepted, lineOutcomes, tokens, baseSha: first.baseSha, branch: first.branch });
    }
    // Every file the run reads to decide a gap, hashed before it reads one. The
    // earlier specs are among them: a resume that finds one gone or edited would
    // read its failing run as a bug caught.
    for (const [spec, found] of clean) {
      if (found !== undefined) (journal.specHashes as Record<string, string | null>)[spec] = found;
    }
    for (const source of [...new Set(report.gaps.map((g) => g.path))].sort()) {
      const hash = await sourceFileHash(repo.cwd, source);
      if (hash !== undefined) (journal.sourceHashes as Record<string, string>)[source] = hash;
    }
    const reportPath = join(stateDir, "runs", `${journal.id}.gaps.json`);
    await mkdir(dirname(reportPath), { recursive: true });
    await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    journal.gapsReport = reportPath;
  }
  const entries = journal.added as AddedEntry[];
  const asides = asidesOf(path, log);
  const specHashes = journal.specHashes as Record<string, string | null>;
  const gaps = report.gaps;

  const priorTokens = journal.tokens;
  let spent = 0;
  let closed = false;
  const note = async (status: JournalStatus = "running", reason?: string): Promise<void> => {
    journal.status = status;
    if (status !== "running") closed = true;
    journal.tokens = priorTokens + spent;
    if (reason !== undefined) journal.reason = reason;
    else delete journal.reason;
    await writeJournal(path, journal);
  };

  const decided = new Set(entries.map((e) => e.bug));
  const added: { spec: string; case: string }[] = entries.flatMap((e) => (e.status === "added" && e.case !== undefined ? [{ spec: e.spec, case: e.case }] : []));
  /** Why a gap this run looked at has no decision, by bug id. */
  const left = new Map<string, string>();
  let gens: GapsFixArgs["generators"];
  // Both count across a resume: the journal holds what the earlier run asked.
  let asked = entries.filter((e) => e.attempts > 0).length;
  let calls = entries.reduce((sum, e) => sum + e.attempts, 0);
  let limit: LimitKind | undefined;
  let capped = false;
  let failure: { err: unknown } | undefined;
  const tokensNow = (): number => (gens ? totalTokens(tokensOf(gens.generator, gens.repairer)) : 0);

  /**
   * The first case added in this run that fails with the bug planted, or the
   * first spec the command added tests to before it. The suite passed with the
   * bug before those tests, so a spec of theirs that fails now is one of them
   * catching it. Left unasked, the gate would read that as a clash of names.
   */
  const caughtByAdded = async (bug: ReplantedMutant): Promise<{ spec: string; case?: string } | undefined> => {
    const earlier: { spec: string; case?: string }[] = (journal.earlierSpecs ?? []).map((spec) => ({ spec }));
    for (const test of [...earlier, ...added]) {
      // A run of a file that is not there fails whatever is planted.
      if (!existsSync(join(repo.cwd, test.spec))) continue;
      const planted = plant(watch, snapshot(join(repo.cwd, bug.path)), bug.mutant.source);
      let run;
      try {
        run = await runner.run(repo, { files: [test.spec], coverage: false, timeoutMs: config.mutation.timeout_ms, gate: true, ...(test.case === undefined ? {} : { caseFilter: test.case }) });
      } finally {
        planted.undo();
      }
      // The gate's own bar for a catch: a run that failed to build caught nothing.
      if (!run.ok && !run.timedOut && mutantCompiled(run) && classifyFailure(`${run.stderr}\n${run.stdout}`) !== "build_failed") return test;
    }
    return undefined;
  };

  /** The decision on one gap, or the reason it was left for the next run. */
  const fixOne = async (gap: Gap, suiteBefore: { lines: Set<string> }): Promise<AddedEntry | string> => {
    const spec = specOf(gap);
    const entry = (rest: Pick<AddedEntry, "status"> & Partial<AddedEntry>): AddedEntry => ({
      spec,
      bug: gap.id,
      fingerprint: gap.fingerprint,
      attempts: 0,
      // What a PR body says about the bug, so it is built from the journal with no report.
      source: gap.path,
      line: gap.line,
      edit: gap.description,
      ...rest,
    });
    const replant = async (): Promise<ReplantedMutant | undefined> => (await mutantsById(repo, [gap.id], { [gap.id]: gap.fingerprint })).mutants[0];
    const bug = await replant();
    if (!bug) return entry({ status: "not_tried", reason: "the source moved since the report, so the bug could not be planted again; run --gaps again" });

    const earlier = await caughtByAdded(bug);
    if (earlier) return entry({ status: "caught", ...earlier });

    // A spec that is one of the sources holds its tests inside the code the bug is planted in.
    if (matchesSources(repo, spec)) return entry({ status: "not_tried", reason: `its tests live in a source file (${spec}), which this command does not edit` });
    if (!existsSync(join(repo.cwd, spec))) return entry({ status: "not_tried", reason: `${spec} does not exist, and this command only adds a case to a spec file that does` });

    if (asked >= args.maxFixes) {
      capped = true;
      return `--max-fixes ${args.maxFixes} reached`;
    }
    if (!gens) gens = stoppableGenerators(args.generators ?? (await createGenerators({ config, repo, log, apiKey: args.apiKey })), watch);
    const { generator, repairer } = gens;

    const sourceText = await readFile(join(repo.cwd, gap.path), "utf8");
    const specBytes = await readFile(join(repo.cwd, spec));
    // A case spliced into a person's own edit would carry that edit into a pull request.
    /** The gate leaves a person's edit in the spec or puts it aside, and a case spliced into one is not this run's to write. */
    const moved = (): boolean => asides.has(spec) || rawHashNow(repo.cwd, spec) !== specHashes[spec];
    const edited = { status: "not_tried", reason: `${spec} was edited while the run was going, so no further test was added to it` } as const;
    if (asides.has(spec) || rawHash(specBytes) !== specHashes[spec]) return entry(edited);
    const specText = specBytes.toString("utf8");
    const editedLine = bug.mutant.source.split("\n")[gap.line - 1] ?? "";
    const blocks = buildGapBlocks({
      idiomPack: loadIdiomPack(repo.idiomPackPath),
      rulesText: rulesText(repo.runner, repo.disableRules),
      runner: repo.runner,
      gap,
      sourceText,
      editedLine,
      spec,
      specText,
    });
    const system = { stable: blocks.stable, semiStable: blocks.semiStable };
    asked += 1;
    const reply = await generator.continueChat([], blocks.volatile, system);
    calls += 1;
    spent = tokensNow();
    let code: string;
    try {
      code = extractCode(reply);
    } catch (err) {
      return entry({ status: "refused", attempts: 1, reason: err instanceof Error ? err.message : String(err) });
    }

    const evaluate = async (c: GapCandidate): Promise<GapGateResult> => {
      // Planted again from the source as it is for every reply: the gate writes the whole file the bug carries.
      const now = await replant();
      if (!now) return { status: "source_moved", runs: [], error: "the source moved while the case was being judged, so the bug could not be planted again; run --gaps again" };
      return evaluateAddedCase({
        repo,
        runner,
        spec,
        code: c.code,
        bug: now,
        suiteBefore: suiteBefore.lines,
        opts: { k: config.gate.k, timeoutMs: config.gate.timeout_ms },
        bugTimeoutMs: config.mutation.timeout_ms,
        suiteTimeoutMs: config.gate.baseline_timeout_ms,
        abort: watch,
        aside: asides.keeperOf(spec),
        exec: args.validateExec,
      });
    };

    let candidate: GapCandidate = {
      code,
      hash: hashCode(code),
      attempts: 1,
      status: "generated",
      history: [
        { role: "user", content: blocks.volatile },
        { role: "assistant", content: reply },
      ],
      system,
      spec,
      bug: { path: gap.path, line: gap.line, description: gap.description, text: gap.text, edited: editedLine },
    };
    let result = await evaluate(candidate);
    if (!moved() && result.status !== "accepted" && !GAP_UNREPAIRED.includes(result.status)) {
      const counted = {
        continueChat: async (...chat: Parameters<typeof repairer.continueChat>): Promise<string> => {
          const answer = await repairer.continueChat(...chat);
          calls += 1;
          return answer;
        },
      };
      const repaired = await repairLoop<GapCandidate, GapGateResult>({
        candidate: { ...candidate, status: result.status, lastError: result.error },
        gateResult: result,
        generator: counted,
        evaluate,
        maxRounds: config.gate.max_repair_rounds,
        message: gapRepairMessage,
        sharedRounds: GAP_SHARED_ROUNDS,
        accepted: (c) => ({ ...c, status: "accepted", lastError: undefined }),
        stopOn: GAP_UNREPAIRED,
      });
      candidate = repaired.candidate;
      result = repaired.result;
      spent = tokensNow();
      // The loop reads a call a signal stopped as a reply that never came. The gap is undecided, for a resume to take again.
      watch.check();
    }

    if (moved()) return entry({ ...edited, attempts: candidate.attempts });
    if (result.status !== "accepted" || result.caseName === undefined) {
      return entry({ status: "refused", attempts: candidate.attempts, verdict: result.status, reason: firstLine(result.error ?? candidate.lastError ?? result.status) });
    }
    // Nothing ran since, so the same splice gives the file the gate judged.
    const withCase = spliceBlock(specText, candidate.code, repo.runner);
    writeFileSync(join(repo.cwd, spec), withCase);
    specHashes[spec] = rawHash(withCase);
    added.push({ spec, case: result.caseName });
    if (result.suiteLines) suiteBefore.lines = result.suiteLines;
    return entry({ status: "added", case: result.caseName, attempts: candidate.attempts, passes: config.gate.k, lines: countLines(candidate.code) });
  };

  const summarize = (): GapsFixSummary => {
    const aborted = watch.signal();
    const why = failure
      ? `the run failed: ${firstLine(failure.err instanceof Error ? failure.err.message : String(failure.err))}`
      : aborted
        ? `stopped by ${aborted}`
        : limit
          ? `the run-wide ${limit === "tokens" ? "token" : "time"} ceiling was reached`
          : "the run ended early";
    const byBug = new Map(entries.map((e) => [e.bug, e]));
    const outcomes = gaps.map((gap): GapOutcome => {
      const e = byBug.get(gap.id);
      return e ? outcomeOf(gap, e) : { gap, status: "not_tried", reason: left.get(gap.id) ?? why };
    });
    return {
      journal: path,
      outcomes,
      written: [...new Set(entries.filter((e) => e.status === "added").map((e) => e.spec))],
      asked,
      calls,
      undecided: gaps.filter((gap) => !byBug.has(gap.id)).length,
      ...(asides.list.length > 0 ? { asides: asides.list } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(aborted ? { aborted } : {}),
      ...(limit ? { limit } : {}),
      capped,
      tokens: priorTokens + spent,
    };
  };

  try {
    await note();
    // Said only once there is a journal that took it over.
    if (first && args.linesJournal !== undefined) await writeJournal(args.linesJournal, { ...first, continuedBy: path });
    try {
      // What the suite covers before anything is added, which every accepted case has to keep.
      let suiteBefore: { lines: Set<string> } | undefined;
      for (const gap of gaps) {
        if (decided.has(gap.id)) continue;
        // Every run, call and planted file after a signal throws, but a gap that needs none of them would still be decided.
        if (watch.aborted()) break;
        limit = ceilingHit(limits, spent);
        if (limit) {
          limits.hit = limit;
          break;
        }
        if (!suiteBefore) {
          const run = await runner.run(repo, { files: [], coverage: true, timeoutMs: config.gate.baseline_timeout_ms });
          if (!run.ok) throw new GapsFixRefused(`--gaps --fix needs a passing suite, and ${repo.name}'s fails with nothing added:\n${tailOf(run) ?? `exit ${run.exitCode}`}`);
          if (!run.lcovPath) throw new GapsFixRefused(`--gaps --fix needs a suite coverage run for ${repo.name}, and the runner produced no lcov (exit ${run.exitCode}).`);
          const map = await readLcov(run.lcovPath, { cwd: repo.cwd });
          await discardCoverageDir(run.lcovPath);
          suiteBefore = { lines: sourceLines(repo, map) };
          // A resume measures the suite with the earlier tests in it, so the first measurement stands as the one before.
          journal.suiteLines = { before: journal.suiteLines?.before ?? suiteBefore.lines.size, after: suiteBefore.lines.size };
        }
        const outcome = await fixOne(gap, suiteBefore);
        if (typeof outcome === "string") {
          left.set(gap.id, outcome);
          continue;
        }
        entries.push(outcome);
        decided.add(gap.id);
        if (outcome.status === "added") {
          journal.suiteLines = { before: journal.suiteLines?.before ?? suiteBefore.lines.size, after: suiteBefore.lines.size };
        }
        // Written before the decision is announced, so a run killed on that line can be finished from it.
        await note();
        log.info({ repo: repo.name, gap: gap.id, status: outcome.status }, "gap decided");
      }
    } catch (err) {
      if (err instanceof GapsFixRefused) throw err;
      spent = tokensNow();
      // A signal leaves the gap in hand undecided, for a resume to take again. What it cost is still counted.
      if (!(err instanceof Stopped)) failure = { err };
    }

    const aborted = watch.signal();
    if (failure) await note("aborted", failure.err instanceof Error ? failure.err.message : String(failure.err));
    else if (aborted) await note("aborted", `stopped by ${aborted}`);
    else if (limit) await note("finished", `Stopped early: the run-wide ${limit === "tokens" ? "token" : "time"} ceiling was reached, so the remaining bugs were left for a resume.`);
    else if (capped) await note("finished", `--max-fixes ${args.maxFixes} reached, so the remaining bugs were left for the next run.`);
    else await note("finished");
    limits.spent += spent;
  } catch (err) {
    // A crash leaves the added tests on disk, and the journal says so instead of reading `running` forever.
    if (!closed) await note("aborted", err instanceof Error ? err.message : String(err)).catch(() => undefined);
    throw err;
  }

  const summary = summarize();
  // The tests already added are on disk, so the caller is told about them before the error.
  if (failure) throw new GapsFixFailed(failure.err, summary);
  return summary;
}

/** Tests added, which decides the exit code. */
export const gapsFixed = (summary: GapsFixSummary): number => summary.outcomes.filter((o) => o.status === "added").length;

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** One line per gap and a closing count. What the CLI prints after the gaps report. */
export function gapsFixLines(summary: GapsFixSummary): string {
  const out: string[] = [];
  for (const warning of summary.warnings ?? []) out.push(`WARN ${warning}`);
  for (const o of summary.outcomes) {
    const at = describeGap(o.gap);
    if (o.status === "added") out.push(`added ${at}: "${o.case}" in ${o.spec} passes as the code is and fails with the bug${o.attempts ? `, on reply ${o.attempts}` : ""}`);
    else if (o.status === "caught") out.push(`caught by an added test ${at}: ${o.case === undefined ? "a new test" : `"${o.case}"`} in ${o.spec} already fails with it, so no call was spent`);
    else if (o.status === "refused") out.push(`refused ${at}: ${o.verdict ? `${o.verdict}: ` : ""}${o.reason ?? "no reason given"}${o.attempts ? `, after ${o.attempts} replies` : ""}`);
    else out.push(`not tried ${at}: ${o.reason ?? "no reason given"}`);
  }
  const count = (status: GapOutcome["status"]): number => summary.outcomes.filter((o) => o.status === status).length;
  out.push(
    `${plural(count("added"), "test")} added, ${count("caught")} more caught by an added test, ${count("refused")} refused, ${count("not_tried")} not tried. ${plural(summary.calls, "generator call")}.`,
  );
  out.push(...asideLines(summary.asides));
  if (summary.written.length > 0) out.push(`Changed in the checkout, nothing committed: ${summary.written.join(", ")}`);
  out.push(`Journal: ${summary.journal}`);
  return `${out.join("\n")}\n`;
}
