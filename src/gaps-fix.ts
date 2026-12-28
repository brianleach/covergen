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
 * There is one ask per gap and no repair round: a refused case is reported
 * once. Nothing is journaled, branched or pushed. The spec and the source the
 * gate changes are guarded, so a signal puts them back and the tests already
 * added stay. The run-wide ceilings are checked between gaps.
 */

import { existsSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { plant, snapshot, stoppable, stoppableGenerators, Stopped, watched, type AbortWatch } from "./abort.js";
import { sourceLines } from "./audit.js";
import type { Config } from "./config.js";
import { evaluateAddedCase, type GapGateStatus } from "./gap-gate.js";
import type { Gap, GapsReport } from "./gaps.js";
import { classifyFailure, mutantCompiled, spliceBlock, tailOf } from "./gate.js";
import { extractCode } from "./generate.js";
import { matchesSources } from "./git.js";
import { discardCoverageDir, readLcov } from "./lcov.js";
import { ceilingHit, totalTokens, type LimitKind, type RunLimits } from "./limits.js";
import { warnAlways, type Logger } from "./logger.js";
import { createGenerators, type Generators } from "./pipeline.js";
import { runCmd, type CmdExec } from "./pr.js";
import { loadIdiomPack, numberLines, outputFormat } from "./prompt.js";
import { dirtySpecs } from "./removal.js";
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
  /** The catching case's name, for added and caught. */
  case?: string;
  /** The gate's verdict on a refused case, when the gate was reached. */
  verdict?: GapGateStatus;
  /** Why it was refused or not tried. */
  reason?: string;
}

export interface GapsFixArgs {
  config: Config;
  repo: RepoConfig;
  log: Logger;
  /** The gaps report this run acts on. */
  report: GapsReport;
  apiKey?: string;
  limits: RunLimits;
  /** Bugs asked about per run at most. */
  maxFixes: number;
  /** Injected in tests so no model is called. */
  generators?: Pick<Generators, "generator" | "repairer">;
  runner?: Runner;
  /** Runs git, for the dirty check. */
  exec?: CmdExec;
  /** Runs repo.validate commands inside the gate. */
  validateExec?: typeof runCommand;
  abort?: AbortWatch;
}

export interface GapsFixSummary {
  /** One per gap of the report, in report order. */
  outcomes: GapOutcome[];
  /** Specs this run wrote a case into. */
  written: string[];
  /** Bugs the generator was asked about. */
  asked: number;
  /** Runner warnings in force for this run, when there were any. */
  warnings?: string[];
  aborted?: NodeJS.Signals;
  limit?: LimitKind;
  /** True when --max-fixes left gaps for the next run. */
  capped: boolean;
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

async function fixGaps(args: GapsFixArgs, watch: AbortWatch): Promise<GapsFixSummary> {
  const { config, repo, log, limits, report } = args;
  const runner = stoppable(args.runner ?? getRunner(repo.runner), watch);
  const refusal = await coverageRefusal(runner, repo);
  if (refusal !== undefined) throw new GapsFixRefused(refusal);
  if (!runner.listCases) throw new GapsFixRefused(`the ${runner.name} runner cannot name a single case, so an added case cannot be judged alone and --gaps --fix has nothing to do`);
  const warnings = (await runner.warnings?.(repo)) ?? [];
  for (const warning of warnings) warnAlways(log, { repo: repo.name }, warning);

  const gaps = report.gaps;
  const specOf = (gap: Gap): string => repo.specPath(gap.path);
  const dirty = await dirtySpecs(repo, [...new Set(gaps.map(specOf))], args.exec ?? runCmd);
  if (dirty.length > 0) throw new GapsFixRefused(`uncommitted changes on ${dirty.join(", ")}: commit or stash them and run the audit again`);

  const outcomes: GapOutcome[] = [];
  const added: { spec: string; case: string }[] = [];
  const written = new Set<string>();
  let gens: GapsFixArgs["generators"];
  let spent = 0;
  let asked = 0;
  let limit: LimitKind | undefined;
  let capped = false;
  let failure: { err: unknown } | undefined;
  const tokensNow = (): number => (gens ? totalTokens(tokensOf(gens.generator, gens.repairer)) : 0);

  /** The first case added in this run that fails with the bug planted. */
  const caughtByAdded = async (bug: ReplantedMutant): Promise<{ spec: string; case: string } | undefined> => {
    for (const test of added) {
      const planted = plant(watch, snapshot(join(repo.cwd, bug.path)), bug.mutant.source);
      let run;
      try {
        run = await runner.run(repo, { files: [test.spec], coverage: false, timeoutMs: config.mutation.timeout_ms, gate: true, caseFilter: test.case });
      } finally {
        planted.undo();
      }
      // The gate's own bar for a catch: a run that failed to build caught nothing.
      if (!run.ok && !run.timedOut && mutantCompiled(run) && classifyFailure(`${run.stderr}\n${run.stdout}`) !== "build_failed") return test;
    }
    return undefined;
  };

  const fixOne = async (gap: Gap, suiteBefore: { lines: Set<string> }): Promise<GapOutcome> => {
    const replanted = await mutantsById(repo, [gap.id], { [gap.id]: gap.fingerprint });
    const bug = replanted.mutants[0];
    if (!bug) return { gap, status: "not_tried", reason: "the source moved since the report, so the bug could not be planted again; run --gaps again" };

    const earlier = await caughtByAdded(bug);
    if (earlier) return { gap, status: "caught", ...earlier };

    const spec = specOf(gap);
    // A spec that is one of the sources holds its tests inside the code the bug is planted in.
    if (matchesSources(repo, spec)) return { gap, status: "not_tried", reason: `its tests live in a source file (${spec}), which this command does not edit` };
    if (!existsSync(join(repo.cwd, spec))) return { gap, status: "not_tried", reason: `${spec} does not exist, and this command only adds a case to a spec file that does` };

    if (asked >= args.maxFixes) {
      capped = true;
      return { gap, status: "not_tried", reason: `--max-fixes ${args.maxFixes} reached` };
    }
    if (!gens) gens = stoppableGenerators(args.generators ?? (await createGenerators({ config, repo, log, apiKey: args.apiKey })), watch);

    const sourceText = await readFile(join(repo.cwd, gap.path), "utf8");
    const specText = await readFile(join(repo.cwd, spec), "utf8");
    const blocks = buildGapBlocks({
      idiomPack: loadIdiomPack(repo.idiomPackPath),
      rulesText: rulesText(repo.runner, repo.disableRules),
      runner: repo.runner,
      gap,
      sourceText,
      editedLine: bug.mutant.source.split("\n")[gap.line - 1] ?? "",
      spec,
      specText,
    });
    asked += 1;
    const reply = await gens.generator.continueChat([], blocks.volatile, { stable: blocks.stable, semiStable: blocks.semiStable });
    spent = tokensNow();
    let code: string;
    try {
      code = extractCode(reply);
    } catch (err) {
      return { gap, status: "refused", reason: err instanceof Error ? err.message : String(err) };
    }

    const result = await evaluateAddedCase({
      repo,
      runner,
      spec,
      code,
      bug,
      suiteBefore: suiteBefore.lines,
      opts: { k: config.gate.k, timeoutMs: config.gate.timeout_ms },
      bugTimeoutMs: config.mutation.timeout_ms,
      suiteTimeoutMs: config.gate.baseline_timeout_ms,
      abort: watch,
      exec: args.validateExec,
    });
    if (result.status !== "accepted" || result.caseName === undefined) {
      return { gap, status: "refused", verdict: result.status, reason: firstLine(result.error ?? result.status) };
    }
    // The gate put the spec back as it found it. Nothing ran since, so the same splice gives the file it judged.
    writeFileSync(join(repo.cwd, spec), spliceBlock(specText, code, repo.runner));
    written.add(spec);
    added.push({ spec, case: result.caseName });
    if (result.suiteLines) suiteBefore.lines = result.suiteLines;
    return { gap, status: "added", spec, case: result.caseName };
  };

  try {
    // What the suite covers before anything is added, which every accepted case has to keep.
    let suiteBefore: { lines: Set<string> } | undefined;
    for (const gap of gaps) {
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
      }
      const outcome = await fixOne(gap, suiteBefore);
      outcomes.push(outcome);
      log.info({ repo: repo.name, gap: gap.id, status: outcome.status }, "gap decided");
    }
  } catch (err) {
    if (err instanceof GapsFixRefused) throw err;
    spent = tokensNow();
    if (!(err instanceof Stopped)) failure = { err };
  }

  const aborted = watch.signal();
  const why = failure
    ? `the run failed: ${firstLine(failure.err instanceof Error ? failure.err.message : String(failure.err))}`
    : aborted
      ? `stopped by ${aborted}`
      : limit
        ? `the run-wide ${limit === "tokens" ? "token" : "time"} ceiling was reached`
        : "the run ended early";
  for (const gap of gaps.slice(outcomes.length)) outcomes.push({ gap, status: "not_tried", reason: why });
  limits.spent += spent;

  const summary: GapsFixSummary = {
    outcomes,
    written: [...written],
    asked,
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(aborted ? { aborted } : {}),
    ...(limit ? { limit } : {}),
    capped,
    tokens: spent,
  };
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
    if (o.status === "added") out.push(`added ${at}: "${o.case}" in ${o.spec} passes as the code is and fails with the bug`);
    else if (o.status === "caught") out.push(`caught by an added test ${at}: "${o.case}" in ${o.spec} already fails with it, so no call was spent`);
    else if (o.status === "refused") out.push(`refused ${at}: ${o.verdict ? `${o.verdict}: ` : ""}${o.reason ?? "no reason given"}`);
    else out.push(`not tried ${at}: ${o.reason ?? "no reason given"}`);
  }
  const count = (status: GapOutcome["status"]): number => summary.outcomes.filter((o) => o.status === status).length;
  out.push(
    `${plural(count("added"), "test")} added, ${count("caught")} more caught by an added test, ${count("refused")} refused, ${count("not_tried")} not tried. ${plural(summary.asked, "generator call")}.`,
  );
  if (summary.written.length > 0) out.push(`Changed in the checkout, nothing committed: ${summary.written.join(", ")}`);
  return `${out.join("\n")}\n`;
}
