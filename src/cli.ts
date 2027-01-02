#!/usr/bin/env node
/**
 * covergen CLI.
 *
 * Exit codes: 0 at least one test accepted, 2 nothing accepted (a normal
 * outcome, not an error), 1 something broke.
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { parseEnv } from "node:util";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Command } from "commander";
import { EXIT_ABORTED, signalExitCode, Stopped, watched, type AbortWatch } from "./abort.js";
import { auditMarkdown, runAudit, writeAudit, writeAuditJson, type AuditReport } from "./audit.js";
import { AuditFixRefused, auditFixLines, fixesMade, runAuditFix, type AuditFixSummary } from "./audit-fix.js";
import { branchBase, provenOn, requireCommitted } from "./branch-base.js";
import { claudeExec, preflightClaudeCode } from "./claude-code.js";
import { compareReport, gitTreeState, runComparison } from "./compare.js";
import { findRepo, generatorBackend, loadConfig, MAX_EXPLORE_CLICKS, stateDirFor, type Config } from "./config.js";
import { buildFlows, exploreEnv, fetchSitemap, renderReport } from "./explore.js";
import { openBrowserReader } from "./explore-browser.js";
import { crawlTarget, runExplore, SessionCheckFailed, verdictLine, type ExploreSummary } from "./explore-run.js";
import { showFlowPrompt } from "./explore-prompt.js";
import { indexSpecs, loadSpecs } from "./explore-specs.js";
import { gapsMarkdown, runGaps, writeGaps, type GapsReport } from "./gaps.js";
import { GapsFixFailed, GapsFixRefused, gapsFixed, gapsFixLines, runGapsFix, type GapsFixArgs, type GapsFixSummary } from "./gaps-fix.js";
import { matchesSources, shellWord } from "./git.js";
import { readJournal, type RunJournal } from "./journal.js";
import { PrNotOpened, type CmdExec, type openDraftPrs } from "./pr.js";
import { readLcov } from "./lcov.js";
import { createLimits, limitNote, parseCeiling, totalTokens, type RunLimits } from "./limits.js";
import { createLogger, type Logger } from "./logger.js";
import { mutationScore, prBody } from "./emit.js";
import { runPipeline } from "./pipeline.js";
import { runRemoval } from "./removal.js";
import { parseScope, scopeCoverage, scopesDiffer } from "./scope.js";
import { openPrFromJournal, reportLines, requireOpenable, runFields, sweepAll, sweepTargets, writeReport } from "./sweep.js";
import { runUncoveredFix, uncoveredFixLines, type UncoveredFixSummary } from "./uncovered-fix.js";
import { getRunner } from "./runners/index.js";
import { rankByValue, valueTable } from "./value.js";
import type { CoverageMap, CoverageScope, CoverageSummary, ExploreOptions, GeneratorBackend, RepoConfig, RunSummary, ScopedCoverage } from "./types.js";

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_NONE_ACCEPTED = 2;

/** package.json always ships, one level above both dist/ and src/. */
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };

const DEFAULT_CONFIG = "./covergen.yaml";
const DEFAULT_SWEEP_LIMIT = 10;
const MAX_EXPLORE_SPECS = 20;
const DEFAULT_MAX_FIXES = 10;

interface GlobalOpts {
  config: string;
  logLevel?: string;
}

/**
 * Load a project-local .env next to covergen.yaml, so the Anthropic key lives
 * with this checkout and never has to be exported into the shell. Variables
 * already set in the environment win.
 */
export function loadProjectEnv(configPath: string): { path?: string; values: Record<string, string> } {
  const envPath = join(dirname(configPath), ".env");
  if (!existsSync(envPath)) return { values: {} };
  // Parsed into a private map, never into process.env: the test runners inherit
  // process.env, and a leaked Anthropic key makes suites that check for one
  // (some do) call the real API and time out.
  const values: Record<string, string> = {};
  for (const [k, v] of Object.entries(parseEnv(readFileSync(envPath, "utf8")))) if (v !== undefined) values[k] = v;
  return { path: envPath, values };
}

/** The Anthropic key from the project .env or the ambient environment, .env first. */
export function resolveApiKey(config: Config, secrets: Record<string, string>): string | undefined {
  const keyEnv = config.anthropic.api_key_env;
  return secrets[keyEnv] ?? process.env[keyEnv];
}

function context(program: Command): { config: Config; log: Logger; apiKey?: string } {
  const opts = program.opts<GlobalOpts>();
  const log = createLogger({ level: opts.logLevel });
  const configPath = resolve(opts.config ?? DEFAULT_CONFIG);
  const env = loadProjectEnv(configPath);
  if (env.path) log.debug({ envPath: env.path }, "loaded project .env");
  const config = loadConfig(configPath);
  for (const warning of config.warnings) log.warn({ config: configPath }, warning);
  const apiKey = resolveApiKey(config, env.values);
  // Only a repo that still calls the metered API needs a key; a claude-code repo
  // authenticates through the local Claude Code login instead.
  const needsKey = config.repos.some((repo) => generatorBackend(config, repo) === "api");
  if (!apiKey && needsKey) {
    log.warn(
      { keyEnv: config.anthropic.api_key_env, envPath: join(dirname(configPath), ".env") },
      "Anthropic key not set; run/sweep will fail at generation",
    );
  }
  return { config, log, apiKey };
}

/**
 * What to tell someone whose run was killed. The accepted tests are still in the
 * checkout rather than rolled back, so the next move is a human one, and the
 * cheapest version of it is the command that turns the journal into the PR the
 * run would have opened. Nothing is regenerated by it. A dry run left no test
 * behind, so there is nothing to say about any.
 */
export function resumeNote(accepted: number, journal: string | undefined, signal: string, dryRun = false): string {
  if (dryRun) return `\nAborted on ${signal}. This was a dry run, so no test was left on disk.\n`;
  const head = `\nAborted on ${signal}. ${accepted} accepted ${accepted === 1 ? "test is" : "tests are"} on disk, not rolled back.\n`;
  if (accepted === 0 || !journal) return head;
  return `${head}Open the draft PR for them without regenerating:\n  covergen pr --from ${journal}\n`;
}

/** The commands that open a PR later, in the order to run them. */
function laterNote(journal: string, steps: string[] = [], repo = ""): string {
  const first = steps.length > 0 ? `First bring the tests back into the checkout, which replaces those files there:\n${steps.map((line) => `  ${line}\n`).join("")}` : "";
  return `${first}Open the draft PR${repo && ` for ${repo}`} later without running again:\n  covergen pr --from ${journal}\n`;
}

/** What exists after a PR did not open, and the command that opens it. */
function notOpenedNote(e: PrNotOpened): string {
  return `${e.message}\n${e.journal ? laterNote(e.journal, e.steps) : ""}`;
}

/** Open a PR. One a signal stopped is said so and is not an error: the caller exits by the signal. */
async function unlessStopped(abort: AbortWatch, err: (text: string) => void, open: () => Promise<void>): Promise<void> {
  try {
    await open();
  } catch (e) {
    if (!(e instanceof PrNotOpened) || !abort.aborted()) throw e;
    err(notOpenedNote(e));
  }
}

function finish(summary: RunSummary, dryRun: boolean): number {
  process.stdout.write(prBody(summary));
  if (summary.aborted) {
    process.stdout.write(resumeNote(summary.accepted.length, summary.journal, summary.aborted, dryRun));
    return EXIT_ABORTED;
  }
  return summary.accepted.length > 0 ? EXIT_OK : EXIT_NONE_ACCEPTED;
}

async function baselineCoverage(repo: RepoConfig, timeoutMs: number): Promise<CoverageMap> {
  const runner = getRunner(repo.runner);
  await runner.preflight(repo);
  const result = await runner.run(repo, { files: [], coverage: true, timeoutMs, wholeProject: true });
  if (!result.lcovPath) {
    const tail = `${result.stderr}\n${result.stdout}`.trim().split("\n").slice(-30).join("\n");
    throw new Error(`no lcov produced for ${repo.name} (exit ${result.exitCode}). Runner output:\n${tail}`);
  }
  // To stdout, like the runner's warnings, so --log-level silent cannot hide it.
  if (result.notice) process.stdout.write(`WARN ${result.notice}\n`);
  return readLcov(result.lcovPath, { cwd: repo.cwd });
}

/**
 * The headline above the value table. Under the default scope both figures are
 * printed whenever they disagree, because "the repo is at 1.8 percent" and "the
 * code covergen targets is at 16.0 percent" are both true and only one of them
 * is the number a sweep can move.
 */
export function baselineSummaryText(name: string, coverage: ScopedCoverage, scope: CoverageScope): string {
  const row = (label: string, s: CoverageSummary): string =>
    `${name} ${label}: ${s.covered}/${s.total} lines covered (${s.pct.toFixed(1)}%) across ${s.files} ${s.files === 1 ? "file" : "files"}\n`;
  if (scope === "all") return `${row("whole report", coverage.all)}\n`;
  const scoped = row("sources", coverage.sources);
  return scopesDiffer(coverage) ? `${scoped}${row("whole report", coverage.all)}\n` : `${scoped}\n`;
}

/**
 * What `explore` prints without --dry-run: the flow report, one verdict line per
 * targeted flow, the specs written, the journal and the command that opens the
 * PR. Explore never opens one itself.
 */
export function exploreOutput(summary: ExploreSummary): string {
  const lines = [summary.report, ...summary.verdicts.map(verdictLine)];
  if (summary.written.length > 0) lines.push("", "Specs written:", ...summary.written.map((p) => `  ${p}`));
  const note = limitNote(summary.limitHit);
  if (note) lines.push("", note);
  lines.push("", `Journal: ${summary.journal}`);
  if (summary.aborted) return `${lines.join("\n")}\n${resumeNote(summary.written.length, summary.journal, summary.aborted)}`;
  if (summary.written.length > 0) lines.push("Open the draft PR for them:", `  covergen pr --from ${summary.journal}`);
  return `${lines.join("\n")}\n`;
}

/** Exit code: accepted specs, none, a signal, or a failed session check. */
export function exploreExitCode(summary: ExploreSummary): number {
  if (summary.aborted) return EXIT_ABORTED;
  return summary.written.length > 0 ? EXIT_OK : EXIT_NONE_ACCEPTED;
}

export interface AuditOpts {
  repo: string;
  limit: string;
  report?: string;
  deep: boolean;
  pr: boolean;
  minSavingsMs: string;
  fix?: boolean;
  maxFixes?: string;
  resume?: string;
  gaps?: boolean;
  changedSince?: string;
}

/**
 * `covergen audit`. Plain reports only, as does --gaps, which judges the suite
 * instead of its cases. --pr opens a removal PR; --fix (or
 * --resume) is the only mode that calls a model, and with --pr it opens the PR
 * from its journal exactly as `covergen pr --from` would. --gaps --fix adds a
 * test for each bug --gaps lists, and with --pr opens the PR for them the same
 * way; --resume on its journal finishes it without listing the gaps again. With
 * --changed-since it writes tests for the changed lines no test runs first, and
 * the PR for both goes into the branch the checkout is on. One
 * signal watch covers every step, so a signal in one starts none of the next.
 */
export async function auditCommand(args: AuditCommandArgs): Promise<number> {
  const err = args.err ?? ((text: string) => process.stderr.write(text));
  return watched(args.abort, async (watch) => {
    try {
      return await auditSteps(args, watch);
    } catch (e) {
      if (!(e instanceof Stopped)) throw e;
      err(`Stopped by ${e.signal}. Every file this command was changing was put back.\n`);
      return auditStopCode(args.opts, e.signal);
    }
  });
}

/** `--fix` exits 130 on any signal, as `run` does. A plain audit, and any that may open a PR, says which signal it was. */
function auditStopCode(opts: AuditOpts, signal: NodeJS.Signals): number {
  const fixing = opts.fix === true || opts.resume !== undefined;
  return fixing && !opts.pr ? EXIT_ABORTED : signalExitCode(signal);
}

interface AuditCommandArgs {
  config: Config;
  repo: RepoConfig;
  log: Logger;
  apiKey?: string;
  opts: AuditOpts;
  audit?: typeof runAudit;
  removal?: typeof runRemoval;
  fix?: typeof runAuditFix;
  gaps?: typeof runGaps;
  gapsFix?: typeof runGapsFix;
  linesFix?: typeof runUncoveredFix;
  /** Injected in tests so --fix --pr opens no real PR. */
  openPr?: typeof openDraftPrs;
  /** Runs git and gh for the PR of a --changed-since run. Injected in tests. */
  exec?: CmdExec;
  /** Injected in tests so no real signal is sent. */
  abort?: AbortWatch;
  out?: (text: string) => void;
  err?: (text: string) => void;
}

/** What a gaps fix acts on: a listing, with what the same command added before it, or a journal to finish. */
type GapsFrom = Pick<GapsFixArgs, "report" | "earlierSpecs" | "linesJournal" | "resume">;

async function auditSteps(args: AuditCommandArgs, watch: AbortWatch): Promise<number> {
  const { config, repo, log, opts } = args;
  const out = args.out ?? ((text: string) => process.stdout.write(text));
  const err = args.err ?? ((text: string) => process.stderr.write(text));
  const fixing = opts.fix === true || opts.resume !== undefined;
  const maxFixes = parseCeiling(opts.maxFixes, "--max-fixes", DEFAULT_MAX_FIXES);

  const fixLimits = (): RunLimits => createLimits({ maxTokens: config.sweep.max_tokens_per_run, maxMinutes: config.sweep.max_minutes });

  /** One half's run of the gaps fix, without what comes after it. `code` is set when there is nothing more to do. */
  interface GapsHalf {
    fixed?: GapsFixSummary;
    code?: number;
  }

  /** The command that finishes a gaps run, or nothing when every bug has a decision. */
  const finishLine = (fixed: GapsFixSummary, change = opts.changedSince): string =>
    fixed.undecided > 0 ? `Finish the run with: covergen audit --repo ${repo.name} --resume ${fixed.journal}${opts.pr && change !== undefined ? " --pr" : ""}\n` : "";

  const runGapsHalf = async (from: GapsFrom, limits: RunLimits, change = opts.changedSince): Promise<GapsHalf> => {
    let fixed: GapsFixSummary;
    try {
      fixed = await (args.gapsFix ?? runGapsFix)({
        config,
        repo,
        log,
        ...from,
        apiKey: args.apiKey,
        limits,
        maxFixes,
        abort: watch,
      });
    } catch (e) {
      if (e instanceof GapsFixFailed) {
        // What was added before the run broke is in the checkout, so it is said before the error.
        out(gapsFixLines(e.summary));
        out(finishLine(e.summary, change));
        throw e.cause;
      }
      if (!(e instanceof GapsFixRefused)) throw e;
      err(`${e.message}\n`);
      return { code: EXIT_ERROR };
    }
    out(gapsFixLines(fixed));
    const signal = watch.signal();
    if (!signal) return { fixed };
    // A stopped run is finished first: its PR would leave the bugs in hand behind.
    out(finishLine(fixed, change));
    return { code: auditStopCode(opts, signal) };
  };

  /** Opens the PR of a journal through the function `pr --from` uses, and says whether it did. */
  const openFrom = async (path: string, label: string): Promise<boolean> => {
    const journal = await readJournal(path);
    let opened = false;
    await unlessStopped(watch, err, async () => {
      const urls = await openPrFromJournal({ config, repo, journal, path, log, abort: watch, ...(args.exec ? { exec: args.exec } : {}), ...(args.openPr ? { openPr: args.openPr } : {}) });
      opened = true;
      out(`${label}: ${urls.join(", ")}\n`);
    });
    return opened;
  };
  const lateCode = (): number => {
    const late = watch.signal();
    return late ? auditStopCode(opts, late) : EXIT_OK;
  };

  /** The fix half of a whole-repo gaps run, fresh or resumed. With --pr it then opens the PR from the run's journal. */
  const fixGaps = async (from: GapsFrom): Promise<number> => {
    const { fixed, code } = await runGapsHalf(from, fixLimits());
    if (!fixed) return code ?? EXIT_ERROR;
    if (gapsFixed(fixed) === 0) {
      out(finishLine(fixed));
      if (opts.pr) out("No pull request opened: the run added no test.\n");
      return EXIT_NONE_ACCEPTED;
    }
    if (!opts.pr) {
      out(finishLine(fixed));
      return EXIT_OK;
    }
    const opened = await openFrom(fixed.journal, "Gaps PR");
    // The added tests went onto the PR's branch, so the journal's run cannot go on from this checkout.
    if (opened && fixed.undecided > 0) {
      out(`${fixed.undecided} ${fixed.undecided === 1 ? "bug" : "bugs"} had no decision. List what is left once the PR is merged: covergen audit --repo ${repo.name} --gaps --fix\n`);
    } else if (!opened) out(finishLine(fixed));
    return lateCode();
  };

  /**
   * What follows both halves of a --changed-since run: nothing, the way to go
   * on, or one PR for the tests of both, from the last journal the run wrote.
   */
  const settleChange = async (since: string, journal: string | undefined, tests: number, fixed: GapsFixSummary | undefined, linesLeft: number): Promise<number> => {
    const finish = fixed ? finishLine(fixed, since) : "";
    if (tests === 0) {
      out(finish);
      if (opts.pr) out("No pull request opened: the run added no test.\n");
      return EXIT_NONE_ACCEPTED;
    }
    if (!opts.pr) {
      out(finish);
      return EXIT_OK;
    }
    if (journal === undefined) throw new Error("the run journal could not be written, so no pull request can be opened from it. The tests are in the checkout for you to commit.");
    const opened = await openFrom(journal, "Changed lines PR");
    if (!opened) out(finish);
    else if (linesLeft + (fixed?.undecided ?? 0) > 0) {
      out(`Some changed lines or bugs were not asked about. Once the PR is merged and pulled, run it again for the rest: covergen audit --repo ${repo.name} --gaps --changed-since ${shellWord(since)} --fix --pr\n`);
    }
    return lateCode();
  };

  /**
   * The fix half of a --changed-since run: tests for the changed lines no test
   * runs, then for the missed bugs, under one pair of ceilings. The bugs go last
   * because their journal hashes the specs as it starts, which is what lets
   * --resume finish them.
   */
  const fixChanged = async (report: GapsReport, since: string): Promise<number> => {
    // Before the first reply is paid for: tests for code that is in no commit cannot go into a PR.
    if (opts.pr) await requireCommitted(repo.cwd, undefined, [...(report.uncovered ?? []), ...report.gaps].map((at) => at.path), args.exec);
    const limits = fixLimits();
    let lines: UncoveredFixSummary;
    try {
      lines = await (args.linesFix ?? runUncoveredFix)({ config, repo, log, report, apiKey: args.apiKey, limits, maxFixes, abort: watch });
    } catch (e) {
      if (!(e instanceof GapsFixRefused)) throw e;
      err(`${e.message}\n`);
      return EXIT_ERROR;
    }
    out(uncoveredFixLines(lines));
    if (lines.reverted !== undefined) return EXIT_ERROR;
    const signal = watch.signal();
    if (signal) {
      const stopped = `Stopped by ${signal}${report.gaps.length > 0 ? " before any missed bug was asked about" : ""}.`;
      if (opts.pr && lines.tests > 0 && lines.journal !== undefined) out(`${stopped} No pull request was opened. The tests added so far are in the checkout. ${laterNote(lines.journal)}`);
      else out(`${stopped} ${lines.tests > 0 ? "The tests added so far are in the checkout. Commit them, then run" : "Run"} the same command again for the rest.\n`);
      return auditStopCode(opts, signal);
    }
    const linesLeft = lines.outcomes.filter((o) => o.status === "not_tried").length;
    if (report.gaps.length === 0) return settleChange(since, lines.journal, lines.tests, undefined, linesLeft);

    /** The first half's tests outlive a second half that refused or broke. */
    const keepFirst = async (): Promise<void> => {
      if (lines.tests === 0 || lines.journal === undefined) return;
      const first = await readJournal(lines.journal);
      out(`The tests for changed lines are in the checkout. ${laterNote(first.continuedBy ?? lines.journal)}`);
    };
    let half: GapsHalf;
    try {
      half = await runGapsHalf({ report, earlierSpecs: lines.written, ...(lines.journal === undefined ? {} : { linesJournal: lines.journal }) }, limits);
    } catch (e) {
      await keepFirst();
      throw e;
    }
    if (!half.fixed) {
      if (half.code === EXIT_ERROR) await keepFirst();
      return half.code ?? EXIT_ERROR;
    }
    return settleChange(since, half.fixed.journal, lines.tests + gapsFixed(half.fixed), half.fixed, linesLeft);
  };

  /** The bugs half of a stopped --changed-since run, whose journal holds the first half's tests too. */
  const resumeChange = async (path: string, journal: RunJournal, since: string): Promise<number> => {
    if (opts.pr) {
      await requireOpenable(repo, journal, args.exec);
      // The bugs still to ask about are in these, and nothing is added for them yet.
      await requireCommitted(repo.cwd, journal.baseSha, Object.keys(journal.sourceHashes ?? {}), args.exec);
    }
    const { fixed, code } = await runGapsHalf({ resume: path }, fixLimits(), since);
    if (!fixed) return code ?? EXIT_ERROR;
    return settleChange(since, path, journal.accepted.length + gapsFixed(fixed), fixed, (journal.lineOutcomes ?? []).filter((l) => l.status === "not_tried").length);
  };

  if (opts.changedSince !== undefined && !opts.gaps) {
    throw new Error("--changed-since needs --gaps: it lists the changed lines no test runs and the planted bugs on changed lines the suite misses. With --fix it adds tests for both. `sweep --changed-since` writes tests for whole changed files.");
  }

  if (opts.gaps) {
    if (opts.resume !== undefined || opts.deep) {
      throw new Error("--gaps cannot be combined with --resume or --deep. Add --fix to write a test for each bug it lists, and finish a stopped --gaps --fix run with --resume <journal> alone.");
    }
    if (opts.pr && !opts.fix) {
      throw new Error("--gaps --pr needs --fix: --gaps alone only lists the bugs, so there is no test to open a pull request with.");
    }
    // Asked before the listing, which takes a while: the PR goes into the branch on the remote.
    if (opts.changedSince !== undefined && opts.pr) await branchBase(repo.root, await provenOn(repo.root, args.exec), args.exec);
    const found = await (args.gaps ?? runGaps)({
      config,
      repo,
      log,
      ...(opts.changedSince === undefined ? {} : { changedSince: opts.changedSince }),
      limit: parseCeiling(opts.limit, "--limit", 0),
      limits: createLimits({ maxMinutes: config.sweep.max_minutes }),
      abort: watch,
    });
    const path = await writeGaps(config, repo, found, opts.report);
    out(gapsMarkdown(found));
    out(`\nWritten to ${path}\n`);
    if (found.unreliable || found.edited) return EXIT_ERROR;
    if (found.aborted) return EXIT_ABORTED;
    if (!opts.fix) return found.gaps.length > 0 || (found.uncovered?.length ?? 0) > 0 ? EXIT_OK : EXIT_NONE_ACCEPTED;
    if (found.changedSince !== undefined) return (found.uncovered?.length ?? 0) + found.gaps.length > 0 ? fixChanged(found, found.changedSince) : EXIT_NONE_ACCEPTED;
    // Nothing missed leaves nothing to write a test for, and no model is called.
    if (found.gaps.length === 0) return EXIT_NONE_ACCEPTED;
    return fixGaps({ report: found });
  }

  // A journal says what kind of run wrote it, so one flag finishes either kind. One that cannot be read is left to the audit fix, which says why.
  const resumed = opts.resume === undefined ? undefined : await readJournal(resolve(opts.resume)).catch(() => undefined);
  if (opts.resume !== undefined && resumed?.kind === "gaps") {
    if (resumed.changedSince !== undefined) return resumeChange(resolve(opts.resume), resumed, resumed.changedSince);
    return fixGaps({ resume: resolve(opts.resume) });
  }

  let report: AuditReport | undefined;
  if (opts.resume === undefined) {
    const parsed = Number.parseInt(opts.limit, 10);
    report = await (args.audit ?? runAudit)({
      config,
      repo,
      log,
      deep: opts.deep,
      limit: Number.isFinite(parsed) && parsed > 0 ? parsed : 0,
      limits: createLimits({ maxMinutes: config.sweep.max_minutes }),
      abort: watch,
    });
    const markdown = auditMarkdown(report);
    const path = await writeAudit(config, repo, markdown);
    if (opts.report) await writeAuditJson(opts.report, report);
    out(markdown);
    out(`\nWritten to ${path}\n`);
  }

  if (fixing) {
    let summary: AuditFixSummary;
    try {
      summary = await (args.fix ?? runAuditFix)({
        config,
        repo,
        log,
        report,
        apiKey: args.apiKey,
        limits: createLimits({ maxTokens: config.sweep.max_tokens_per_run, maxMinutes: config.sweep.max_minutes }),
        maxFixes,
        resume: opts.resume === undefined ? undefined : resolve(opts.resume),
        abort: watch,
      });
    } catch (e) {
      if (!(e instanceof AuditFixRefused)) throw e;
      err(`${e.message}\n`);
      return EXIT_ERROR;
    }
    out(auditFixLines(summary));
    const signal = watch.signal();
    const complete = summary.aborted === undefined && fixesMade(summary) > 0;
    // A complete run with --pr goes on to the PR step, which says how to open it later.
    if (signal && !(opts.pr && complete)) {
      const written = summary.rewritten.filter((e) => e.status === "accepted").length;
      out(resumeNote(written, summary.journal, signal));
      out(`Finish the run with: covergen audit --repo ${repo.name} --resume ${summary.journal}\n`);
      return auditStopCode(opts, signal);
    }
    if (fixesMade(summary) === 0) return EXIT_NONE_ACCEPTED;
    if (opts.pr) {
      // The same function and the same file pr --from uses, so the two cannot
      // open different PRs for one run.
      const journal = await readJournal(summary.journal);
      await unlessStopped(watch, err, async () => {
        const urls = await openPrFromJournal({ config, repo, journal, log, abort: watch, ...(args.openPr ? { openPr: args.openPr } : {}) });
        out(`Audit fix PR: ${urls.join(", ")}\n`);
      });
    }
    const late = watch.signal();
    return late ? auditStopCode(opts, late) : EXIT_OK;
  }

  if (opts.pr && report) {
    const savings = Number.parseInt(opts.minSavingsMs, 10);
    const cases = report;
    await unlessStopped(watch, err, async () => {
      const outcome = await (args.removal ?? runRemoval)({ config, repo, log, report: cases, minSavingsMs: Number.isFinite(savings) && savings > 0 ? savings : 0, abort: watch });
      const said = outcome.status === "opened" ? outcome.urls.join(", ") : (outcome.reason ?? outcome.status);
      out(`Removal PR: ${said}\n`);
      for (const k of outcome.kept) out(`${k.reason}: ${k.candidate.spec}:${k.candidate.line} ${k.candidate.case}\n`);
    });
  }
  const signal = watch.signal();
  if (signal) return signalExitCode(signal);
  // Nothing flagged is the good outcome and still not a finding, so it takes
  // the same exit code an empty run does.
  return report && report.totals.cases > report.totals.keeps ? EXIT_OK : EXIT_NONE_ACCEPTED;
}

function parseMaxClicks(value: string | undefined, explore: ExploreOptions): number {
  const maxClicks = parseCeiling(value, "--max-clicks", explore.maxClicks ?? 0);
  if (maxClicks > MAX_EXPLORE_CLICKS) throw new Error(`--max-clicks must be at most ${MAX_EXPLORE_CLICKS}.`);
  return maxClicks;
}

export async function exploreCommand(args: {
  config: Config;
  repo: RepoConfig;
  log: Logger;
  apiKey?: string;
  limit?: string;
  maxPages?: string;
  maxClicks?: string;
  run?: typeof runExplore;
  out?: (text: string) => void;
  err?: (text: string) => void;
}): Promise<number> {
  const { config, repo } = args;
  const explore = repo.explore;
  if (!explore) throw new Error(`repo "${repo.name}" has no explore: block in covergen.yaml.`);
  const maxSpecs = parseCeiling(args.limit, "--limit", explore.maxSpecs ?? 3);
  if (maxSpecs < 1 || maxSpecs > MAX_EXPLORE_SPECS) throw new Error(`--limit must be between 1 and ${MAX_EXPLORE_SPECS}.`);
  const maxPages = parseCeiling(args.maxPages, "--max-pages", explore.maxPages);
  if (maxPages < 1) throw new Error("--max-pages must be at least 1. There is no unlimited crawl.");
  const maxClicks = parseMaxClicks(args.maxClicks, explore);
  const out = args.out ?? ((text: string) => process.stdout.write(text));
  try {
    const summary = await (args.run ?? runExplore)({
      config,
      repo,
      log: args.log,
      apiKey: args.apiKey,
      maxSpecs,
      maxPages,
      maxClicks,
      limits: createLimits({ maxTokens: config.sweep.max_tokens_per_run, maxMinutes: config.sweep.max_minutes }),
    });
    out(exploreOutput(summary));
    return exploreExitCode(summary);
  } catch (err) {
    if (!(err instanceof SessionCheckFailed)) throw err;
    (args.err ?? ((text: string) => process.stderr.write(text)))(`${err.message}\n`);
    return EXIT_ERROR;
  }
}

export function buildProgram(): Command {
  const program = new Command();

  program
    .name("covergen")
    .description("Coverage-gated LLM test generation. Keeps only tests that build, pass k times, and raise coverage.")
    .version(version, "--version", "print the installed covergen version")
    .option("--config <path>", "path to covergen.yaml", DEFAULT_CONFIG)
    .option("--log-level <level>", "trace, debug, info, warn, error, fatal or silent")
    .showHelpAfterError();

  program
    .command("run")
    .description("Generate tests for specific source files")
    .requiredOption("--repo <name>", "repo name from covergen.yaml")
    .requiredOption("--file <rel...>", "source file(s), relative to the repo cwd")
    .option("--dry-run", "gate everything but do not write spec files", false)
    .option("--fast", "baseline only the target's existing spec instead of the whole suite", false)
    .option("--refresh-baseline", "ignore the cached whole-suite baseline", false)
    .action(async (opts: { repo: string; file: string[]; dryRun: boolean; fast: boolean; refreshBaseline: boolean }) => {
      const { config, log, apiKey } = context(program);
      const repo = findRepo(config, opts.repo);
      const summary = await runPipeline({
        config,
        repo,
        targets: opts.file,
        dryRun: opts.dryRun,
        fast: opts.fast,
        log,
        apiKey,
        refreshBaseline: opts.refreshBaseline,
        limits: createLimits({ maxTokens: config.sweep.max_tokens_per_run, maxMinutes: config.sweep.max_minutes }),
      });
      process.exitCode = finish(summary, opts.dryRun);
    });

  program
    .command("sweep")
    .description("Generate tests across one repo or, with --all, every repo in covergen.yaml")
    .option("--repo <name>", "repo name from covergen.yaml")
    .option("--all", "sweep every repo in covergen.yaml, in config order", false)
    .option("--pr", "commit the accepted tests on a covergen/ branch and open a draft PR", false)
    .option("--changed-since <ref>", "only files changed since this git ref")
    .option("--limit <n>", "maximum source files to target per repo", String(DEFAULT_SWEEP_LIMIT))
    .option(
      "--order <mode>",
      "target order before --limit: value (branch-weighted), gap (most uncovered lines first) or glob",
      "value",
    )
    .option("--pr-max-lines <n>", "lines of accepted spec one draft PR may hold, overriding sweep.pr_max_lines. 0 opens one PR")
    .option("--max-tokens <n>", "run-wide token ceiling, overriding sweep.max_tokens_per_run")
    .option("--max-minutes <n>", "run-wide wall-clock ceiling, overriding sweep.max_minutes")
    .option("--report <path>", "write a JSON report of the run to this path")
    .option("--dry-run", "gate everything but do not write spec files", false)
    .option("--refresh-baseline", "ignore the cached whole-suite baseline", false)
    .action(async (opts: {
      repo?: string;
      all: boolean;
      pr: boolean;
      changedSince?: string;
      limit: string;
      order: string;
      prMaxLines?: string;
      maxTokens?: string;
      maxMinutes?: string;
      report?: string;
      dryRun: boolean;
      refreshBaseline: boolean;
    }) => {
      const { config, log, apiKey } = context(program);
      if (opts.all && opts.repo) throw new Error("--all sweeps every repo; do not also pass --repo.");
      if (!opts.all && !opts.repo) throw new Error("sweep needs --repo <name> or --all.");
      const parsedLimit = Number.parseInt(opts.limit, 10);
      const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : DEFAULT_SWEEP_LIMIT;
      const limits = createLimits({
        maxTokens: parseCeiling(opts.maxTokens, "--max-tokens", config.sweep.max_tokens_per_run),
        maxMinutes: parseCeiling(opts.maxMinutes, "--max-minutes", config.sweep.max_minutes),
      });
      const prMaxLines = parseCeiling(opts.prMaxLines, "--pr-max-lines", config.sweep.pr_max_lines);
      const common = { changedSince: opts.changedSince, order: opts.order, limit, refreshBaseline: opts.refreshBaseline };

      // --pr needs the per-repo branch, commit and report bookkeeping the --all
      // loop already does, so one repo is that loop over a config of one.
      if (opts.all || opts.pr) {
        const scoped = opts.all ? config : { ...config, repos: [findRepo(config, opts.repo as string)] };
        const report = await sweepAll({ ...common, config: scoped, log, apiKey, dryRun: opts.dryRun, pr: opts.pr, prMaxLines, limits });
        if (opts.report) await writeReport(opts.report, report);
        process.stdout.write(reportLines(report));
        for (const r of report.repos) if (r.unopened && r.journal) process.stdout.write(laterNote(r.journal, r.steps, r.repo));
        const opened = report.repos.some((r) => r.prUrl);
        const accepted = report.repos.reduce((sum, r) => sum + r.accepted, 0);
        if (report.abortedBy) {
          // The killed repo is the last one in the report. Its PR may already be
          // open, in which case there is nothing left to resume.
          const killed = report.repos.find((r) => r.aborted && !r.prUrl && !r.unopened);
          if (killed) process.stdout.write(resumeNote(killed.accepted, killed.journal, report.abortedBy, opts.dryRun));
          process.exitCode = opts.pr ? signalExitCode(report.abortedBy) : EXIT_ABORTED;
          return;
        }
        process.exitCode = opened || accepted > 0 ? EXIT_OK : EXIT_NONE_ACCEPTED;
        return;
      }

      const repo = findRepo(config, opts.repo as string);
      // One watch for both, or a signal that lands as the ordering ends is lost.
      const { targets, summary } = await watched(undefined, async (abort) => {
        const targets = await sweepTargets({ ...common, config, repo, log, abort });
        if (targets.length === 0) return { targets, summary: undefined };
        const summary = await runPipeline({
          config,
          repo,
          targets,
          dryRun: opts.dryRun,
          fast: false,
          log,
          apiKey,
          refreshBaseline: opts.refreshBaseline,
          limits,
          abort,
        });
        return { targets, summary };
      });
      if (!summary) {
        log.warn({ repo: repo.name, changedSince: opts.changedSince }, "no targets matched, nothing to do");
        process.exitCode = EXIT_NONE_ACCEPTED;
        return;
      }
      if (opts.report) {
        await writeReport(opts.report, {
          startedAt: new Date(Date.now() - summary.durationMs).toISOString(),
          endedAt: new Date().toISOString(),
          durationMs: summary.durationMs,
          dryRun: opts.dryRun,
          tokens: totalTokens(summary.tokens),
          mutation: mutationScore(summary.accepted),
          ceilingHit: summary.limitHit,
          repos: [
            {
              repo: repo.name,
              status: "ran",
              targetsAttempted: targets.length,
              tokens: totalTokens(summary.tokens),
              durationMs: summary.durationMs,
              coverage: summary.coverage,
              ...runFields(summary),
            },
          ],
        });
      }
      process.exitCode = finish(summary, opts.dryRun);
    });

  program
    .command("preflight")
    .description("Check that the repo's runner and coverage reporter are usable")
    .requiredOption("--repo <name>", "repo name from covergen.yaml")
    .option("--deep", "also run the smoke coverage pass, which builds the tree", false)
    .action(async (opts: { repo: string; deep: boolean }) => {
      const { config } = context(program);
      const repo = findRepo(config, opts.repo);
      try {
        const runner = getRunner(repo.runner);
        await runner.preflight(repo, { deep: opts.deep });
        process.stdout.write(`OK ${repo.name} (${repo.runner}) in ${repo.cwd}${opts.deep ? " (deep)" : ""}\n`);
        if (generatorBackend(config, repo) === "claude-code") {
          const auth = await preflightClaudeCode(
            claudeExec(config.claude_code.binary, tmpdir(), config.claude_code.timeout_ms),
          );
          process.stdout.write(`OK generator claude-code, logged in via ${auth}\n`);
        }
        // A warning is not a failure: the toolchain works, but something about it
        // will cost candidates. Printed after OK so a green preflight still reads green.
        for (const warning of (await runner.warnings?.(repo)) ?? []) process.stdout.write(`WARN ${warning}\n`);
        process.exitCode = EXIT_OK;
      } catch (err) {
        process.stdout.write(`FAIL ${repo.name} (${repo.runner})\n${err instanceof Error ? err.message : String(err)}\n`);
        process.exitCode = EXIT_ERROR;
      }
    });

  program
    .command("explore")
    .description("Crawl a live web app read-only, then generate, gate and write end to end specs for the flows no spec covers")
    .requiredOption("--repo <name>", "repo name from covergen.yaml, with an explore: block")
    .option("--dry-run", "report only: crawl, rank and print the uncovered flows, generate nothing", false)
    .option("--limit <n>", `most open flows to generate specs for, best value first, overriding explore.max_specs (at most ${MAX_EXPLORE_SPECS})`)
    .option("--max-pages <n>", "override explore.max_pages for this crawl")
    .option("--max-clicks <n>", `override explore.max_clicks: click at most this many harmless controls to find pages no link reaches (0 never clicks, at most ${MAX_EXPLORE_CLICKS})`)
    .option("--show-prompt", "with --dry-run, after the report, print the prompt blocks for the top-ranked open flow. Constructs no generator", false)
    .action(async (opts: { repo: string; dryRun: boolean; limit?: string; maxPages?: string; maxClicks?: string; showPrompt?: boolean }) => {
      const { config, log, apiKey } = context(program);
      const repo = findRepo(config, opts.repo);
      if (!repo.explore) throw new Error(`repo "${repo.name}" has no explore: block in covergen.yaml.`);
      if (!opts.dryRun) {
        process.exitCode = await exploreCommand({ config, repo, log, apiKey, limit: opts.limit, maxPages: opts.maxPages, maxClicks: opts.maxClicks });
        return;
      }
      const { baseUrl, storageStatePath } = exploreEnv(repo.explore);
      const maxPages = parseCeiling(opts.maxPages, "--max-pages", repo.explore.maxPages);
      if (maxPages < 1) throw new Error("--max-pages must be at least 1. There is no unlimited crawl.");
      const maxClicks = parseMaxClicks(opts.maxClicks, repo.explore);
      // Logged as a boolean, never as a path: the session file is the credential.
      log.info({ repo: repo.name, baseUrl, session: storageStatePath !== undefined, maxPages }, "explore dry run");
      const explore = repo.explore;
      const specFiles = await loadSpecs(repo.cwd, explore.specGlob);
      const specs = indexSpecs(specFiles, baseUrl);
      const sitemap = explore.sitemap ? await fetchSitemap(baseUrl, explore.ignorePatterns) : [];
      const names = { corrected: 0, appended: 0 };
      const reader = await openBrowserReader({
        storageStatePath,
        scope: { baseUrl, ignore: explore.ignorePatterns },
        onNames: (counts) => {
          names.corrected += counts.corrected;
          names.appended += counts.appended;
        },
      });
      try {
        const { pages, clicks, session } = await crawlTarget({
          reader,
          explore,
          baseUrl,
          hasSession: storageStatePath !== undefined,
          maxPages,
          maxClicks,
          sitemap,
        });
        // Counts only: a corrected name is page content, and the log is not the report.
        log.info({ ...names, seeds: explore.seedRoutes.length, sitemap: sitemap.length }, "explore names and seeds");
        const flows = buildFlows(pages, baseUrl, specs, explore.allowMutations);
        process.stdout.write(renderReport(flows, { baseUrl, pages: pages.length, maxPages, session, clicks }));
        if (opts.showPrompt) {
          const exists = (path: string) => existsSync(join(repo.cwd, path));
          process.stdout.write(`\n${showFlowPrompt({ flows, specs: specFiles, explore, baseUrl, exists })}`);
        }
        process.exitCode = flows.some((f) => !f.covered) ? EXIT_OK : EXIT_NONE_ACCEPTED;
      } catch (err) {
        if (!(err instanceof SessionCheckFailed)) throw err;
        process.stderr.write(`${err.message}\n`);
        process.exitCode = EXIT_ERROR;
      } finally {
        await reader.close();
      }
    });

  program
    .command("audit")
    .description("Judge the tests this repo already has: which ones run code without checking it, and what they cost")
    .requiredOption("--repo <name>", "repo name from covergen.yaml")
    .option("--limit <n>", "audit at most this many spec files, cheapest-value first; with --gaps, this many source files, highest-value first", "0")
    .option("--report <path>", "write the JSON report to this path")
    .option("--deep", "plant bugs against every case, not only the ones the static pass flagged", false)
    .option("--gaps", "list the planted bugs on covered lines that no test in the suite catches, instead of judging cases; calls no model. With --fix, add a test for each one, which calls the generator backend", false)
    .option("--changed-since <ref>", "with --gaps, look only at the source lines changed since this git ref: list the ones no test runs, and the planted bugs on the covered ones that no test catches; calls no model. With --fix, add tests for both, which calls the generator backend")
    .option("--pr", "the go-ahead to open a draft PR: alone, for removing the cases that catch nothing and cover nothing unique; with --fix, for everything the run changed; with --gaps --fix, for the tests it added, and with --changed-since into the branch you are on, which has to be pushed", false)
    .option("--min-savings-ms <n>", "leave a case alone unless cutting it gives back at least this many ms per run", "0")
    .option("--fix", "rewrite the weak cases and remove the redundant ones in the checkout; calls the generator backend. With --pr, opens the draft PR from the run's journal", false)
    .option("--max-fixes <n>", "with --fix, rewrite at most this many cases per run; with --gaps --fix, ask about at most this many bugs, and with --changed-since about at most this many places no test runs as well", String(DEFAULT_MAX_FIXES))
    .option("--resume <journal>", "finish an audit --fix or audit --gaps --fix run from its journal, without auditing or listing the gaps again (implies --fix)")
    .action(async (opts: AuditOpts) => {
      const { config, log, apiKey } = context(program);
      process.exitCode = await auditCommand({ config, repo: findRepo(config, opts.repo), log, apiKey, opts });
    });

  program
    .command("pr")
    .description("Open the draft PR for a run that ended without one, from the journal it left behind")
    .requiredOption("--from <path>", "run journal, `<state dir>/runs/<id>.json` in the target repo")
    .option("--pr-max-lines <n>", "override sweep.pr_max_lines for this PR")
    .action(async (opts: { from: string; prMaxLines?: string }) => {
      const { config, log } = context(program);
      process.exitCode = await watched(undefined, async (abort) => {
        // The journal names its own repo, so the config entry is looked up rather
        // than asked for: a --repo that disagreed with the journal would open a PR
        // in the wrong checkout.
        const path = resolve(opts.from);
        const journal = await readJournal(path);
        const repo = findRepo(config, journal.repo);
        await unlessStopped(abort, (text) => process.stderr.write(text), async () => {
          const urls = await openPrFromJournal({
            config,
            repo,
            journal,
            path,
            log,
            prMaxLines: parseCeiling(opts.prMaxLines, "--pr-max-lines", config.sweep.pr_max_lines),
            abort,
          });
          process.stdout.write(`${urls.join("\n")}\n`);
        });
        const signal = abort.signal();
        return signal ? signalExitCode(signal) : EXIT_OK;
      });
    });

  program
    .command("compare")
    .description("Run the same files once per generator backend, as dry runs, and report them side by side")
    .requiredOption("--repo <name>", "repo name from covergen.yaml")
    .requiredOption("--file <rel...>", "source file(s), relative to the repo cwd, in the order every run takes them")
    .option("--generators <list>", "comma-separated backends, run in this order", "claude-code,openai-compatible")
    .option("--seed <n>", "seed for the openai-compatible backend, over openai_compatible.seed")
    .option("--out <path>", "where to write the markdown report. Default <state dir>/compare.md in the target")
    .option("--fast", "baseline only the target's existing spec instead of the whole suite", false)
    .action(async (opts: { repo: string; file: string[]; generators: string; seed?: string; out?: string; fast: boolean }) => {
      const { config, log, apiKey } = context(program);
      const repo = findRepo(config, opts.repo);
      const known: GeneratorBackend[] = ["api", "claude-code", "openai-compatible"];
      const generators = opts.generators.split(",").map((g) => g.trim()).filter(Boolean);
      const bad = generators.filter((g) => !(known as string[]).includes(g));
      if (generators.length === 0 || bad.length > 0) {
        throw new Error(`--generators takes ${known.join(", ")}; got ${opts.generators}`);
      }
      // Before any run, so a missing endpoint does not surface after an hour on the Claude path.
      if (generators.includes("openai-compatible") && !(config.openai_compatible.base_url && config.openai_compatible.model)) {
        throw new Error("compare with openai-compatible needs openai_compatible.base_url and openai_compatible.model in covergen.yaml");
      }
      const seed = opts.seed === undefined ? config.openai_compatible.seed : Number.parseInt(opts.seed, 10);
      if (seed !== undefined && !Number.isInteger(seed)) throw new Error(`--seed must be an integer, got ${opts.seed}`);
      const runConfig = { ...config, openai_compatible: { ...config.openai_compatible, seed } };
      const stateDir = stateDirFor(config, repo);
      const rows = await runComparison({
        generators: generators as GeneratorBackend[],
        treeState: () => gitTreeState(repo.root, relative(repo.root, stateDir) || "."),
        runOne: async (backend, wrapGenerator) => {
          const summary = await runPipeline({
            config: runConfig,
            repo,
            targets: opts.file,
            dryRun: true,
            fast: opts.fast,
            log,
            apiKey,
            backend,
            wrapGenerator,
            saveState: false,
          });
          // Half a run compares with nothing, so a signal ends the command with no report.
          if (summary.aborted) throw new Stopped(summary.aborted);
          return summary;
        },
      });
      const report = compareReport({ repo: repo.name, targets: opts.file, seed }, rows);
      const out = resolve(opts.out ?? join(stateDir, "compare.md"));
      await mkdir(dirname(out), { recursive: true });
      await writeFile(out, report, "utf8");
      process.stdout.write(`${report}\nReport written to ${out}\n`);
      process.exitCode = EXIT_OK;
    });

  program
    .command("baseline")
    .description("Run the suite with coverage and print the highest-value targets")
    .requiredOption("--repo <name>", "repo name from covergen.yaml")
    .option("--top <n>", "how many files to print", "30")
    .option("--scope <which>", "measure over the repo's sources minus exclude, or over the whole report", "sources")
    .action(async (opts: { repo: string; top: string; scope?: string }) => {
      const { config } = context(program);
      const scope = parseScope(opts.scope);
      const repo = findRepo(config, opts.repo);
      for (const warning of (await getRunner(repo.runner).warnings?.(repo)) ?? []) process.stdout.write(`WARN ${warning}\n`);
      const map = await baselineCoverage(repo, config.gate.timeout_ms);
      // Ranking the whole map would offer targets the repo does not claim as
      // sources, which the sweep would then refuse to touch.
      const targets = [...map.keys()].filter((path) => scope === "all" || matchesSources(repo, path));
      // The same ranking a sweep uses, with the components printed, so the file
      // at the top can be argued with instead of taken on faith.
      const rows = await rankByValue({ repo, baseline: map, targets });

      const parsedTop = Number.parseInt(opts.top, 10);
      const top = Number.isFinite(parsedTop) && parsedTop > 0 ? parsedTop : 30;
      // Both numbers, always, when they differ: the scoped one is what a sweep
      // of this repo can move, the whole-report one is what a coverage badge
      // shows, and reading either as the other has cost real debugging time.
      process.stdout.write(baselineSummaryText(repo.name, scopeCoverage(repo, map), scope));
      process.stdout.write(valueTable(rows.slice(0, top)));
    });

  return program;
}

export async function main(argv: string[] = process.argv): Promise<void> {
  const program = buildProgram();
  try {
    await program.parseAsync(argv);
  } catch (err) {
    process.stderr.write(`covergen: ${err instanceof PrNotOpened ? notOpenedNote(err) : `${err instanceof Error ? err.message : String(err)}\n`}`);
    process.exitCode = err instanceof Stopped ? EXIT_ABORTED : EXIT_ERROR;
  }
}

/**
 * True when this module is the process entry point. `npm i -g` puts a symlink in
 * the bin directory pointing at dist/cli.js, so `process.argv[1]` is the link
 * while `import.meta.url` is the file it resolves to. Comparing the two without
 * resolving the link made the installed binary exit 0 and print nothing.
 */
export function isEntryPoint(moduleUrl: string, entry: string | undefined): boolean {
  if (entry === undefined) return false;
  const abs = resolve(entry);
  let real = abs;
  try {
    real = realpathSync(abs);
  } catch {
    // The entry may not exist as a file, for example under a bundler. Fall back
    // to the unresolved path rather than throwing at import time.
  }
  return moduleUrl === pathToFileURL(real).href || moduleUrl === pathToFileURL(abs).href;
}

if (isEntryPoint(import.meta.url, process.argv[1])) {
  await main();
}
