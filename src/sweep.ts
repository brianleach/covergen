/**
 * The unattended multi-repo sweep: every repo in covergen.yaml, in config order,
 * under one pair of run-wide ceilings, with a draft PR per repo that accepted a
 * test and a JSON report of the whole run.
 *
 * A per-repo failure is logged and skipped, never fatal: an overnight run that
 * dies on the third of seven repos is worse than one that reports four PRs and
 * three reasons.
 */

import { mkdir, readdir, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { Stopped, watched, type AbortWatch } from "./abort.js";
import { coveredTargets, openPrCover, type OpenPrCover } from "./backlog.js";
import { refreshBase } from "./base.js";
import { branchBase, requireCommitted, requireLooseSpecs } from "./branch-base.js";
import { stateDirFor, type Config } from "./config.js";
import { mutationScore, prBody, prTitle, specQuality, type MutationScore, type SpecQuality } from "./emit.js";
import { changedFiles, listSources, matchesSources, toCwdRelative } from "./git.js";
import {
  acceptedRewrites,
  addedTests,
  auditFixBody,
  changedFixBody,
  driftedAuditSpecs,
  driftedGapsSpecs,
  driftedSpecs,
  exploreBody,
  gapsFixBody,
  journalBody,
  journalPath,
  journalTitle,
  provenRemovals,
  readJournal,
  unhashedSpecs,
  unopened,
  writeJournal,
  type RunJournal,
} from "./journal.js";
import { ceilingHit, limitNote, totalTokens, type RunLimits } from "./limits.js";
import type { Logger } from "./logger.js";
import { orderTargetsByGap, orderTargetsByValue, RunFailed, runPipeline } from "./pipeline.js";
import { dirtyPaths, openDraftPrs, PrNotOpened, specSizes, uncommittedOf, type CmdExec, type PrBase } from "./pr.js";
import type { Outcome, Reverify } from "./reverify.js";
import { getRunner } from "./runners/index.js";
import { movementLine } from "./scope.js";
import type { RepoConfig, RunCoverage, RunSummary } from "./types.js";

export interface TargetArgs {
  config: Config;
  repo: RepoConfig;
  log: Logger;
  changedSince?: string;
  /** "value" (branch-weighted, the default), "gap" (most uncovered lines first) or "glob". */
  order: string;
  limit: number;
  refreshBaseline?: boolean;
  /** Files an open covergen PR already writes. Their sources are not targeted again. */
  cover?: OpenPrCover;
  /** Filled in with the targets `cover` dropped, so the run summary can say so. */
  excluded?: string[];
  /** The command's signal watch. A signal while the targets are ordered ends that with `Stopped`. */
  abort?: AbortWatch;
}

/** The sweep target list for one repo, ordered and capped. Shared by --repo and --all. */
export async function sweepTargets(args: TargetArgs): Promise<string[]> {
  const { config, repo, log, order, limit } = args;
  if (order !== "value" && order !== "gap" && order !== "glob") {
    throw new Error(`Unknown --order "${order}". Use value, gap or glob.`);
  }
  let targets: string[];
  // An empty ref is a mistake git refuses, not a request for the whole repo.
  if (args.changedSince !== undefined) {
    const changed = await changedFiles(repo.root, args.changedSince);
    targets = toCwdRelative(repo, changed).filter((rel) => matchesSources(repo, rel));
  } else {
    targets = await listSources(repo);
  }
  // Before ordering, which is the expensive part: a file whose spec is sitting
  // in an unmerged covergen PR still reads as uncovered here, and generating for
  // it again buys a second PR that collides with the first.
  if (args.cover && targets.length > 0) {
    const already = coveredTargets(repo, targets, args.cover);
    if (already.length > 0) {
      args.excluded?.push(...already);
      log.info(
        { repo: repo.name, skipped: already.length, prs: args.cover.prs.map((pr) => pr.url) },
        "skipping targets whose files an open covergen PR already writes",
      );
      targets = targets.filter((rel) => !already.includes(rel));
    }
  }
  if (targets.length === 0) return [];
  // Order before the cap, or the cap decides which files matter by filename.
  if (order !== "glob" && targets.length > 1) {
    const rank = order === "value" ? orderTargetsByValue : orderTargetsByGap;
    targets = await rank({ config, repo, targets, log, refreshBaseline: args.refreshBaseline, abort: args.abort });
  }
  if (targets.length > limit) {
    log.info({ repo: repo.name, matched: targets.length, limit }, "capping targets at the limit");
    targets = targets.slice(0, limit);
  }
  return targets;
}

export interface RepoReport {
  repo: string;
  status: "ran" | "skipped" | "failed";
  targetsAttempted: number;
  accepted: number;
  /** Rejected candidate counts, keyed by candidate status. */
  rejected: Record<string, number>;
  tokens: number;
  durationMs: number;
  /** The first PR opened for this repo, which is the only one when the run fit in one. */
  prUrl?: string;
  /** Every PR opened for this repo, in part order. */
  prUrls?: string[];
  /** Why nothing ran, or why no PR was opened. */
  reason?: string;
  /** The signal that stopped this repo's run, when one did. */
  aborted?: string;
  /** Set when accepted tests are still in the checkout and in no PR, from this run or an earlier one. `journal` opens it. */
  unopened?: true;
  /** Commands to run before `journal` can open it, in order, when the tests are not in the checkout itself. */
  steps?: string[];
  /** Journal path, which names the accepted specs an aborted run left in the checkout. */
  journal?: string;
  /**
   * Mutants killed over mutants tried by the accepted tests. This is the quality
   * number the coverage ledger reads: `repos[].mutation.score`.
   */
  mutation: MutationScore;
  /** One line per accepted test: what it covers, what it killed, what it asserts. */
  acceptedSpecs: SpecQuality[];
  /** The commit this repo's run was proved on, which is what its PR branch is cut from. */
  baseSha?: string;
  /** What happened to the checkout before the run: fast-forwarded, or why it was not. */
  baseRefresh?: string;
  /** Targets skipped because an open covergen PR already writes their files. */
  openPrBacklog?: number;
  /**
   * Line coverage before and after this repo's run, measured both over the
   * repo's `sources` minus `exclude` and over the whole report. Absent when the
   * repo never ran, and on a fast run, which has no repo-wide baseline.
   */
  coverage?: RunCoverage;
  /**
   * The accepted specs re-run on the default branch that moved during the run.
   * `failed` lists the specs that no longer pass there, over every part PR.
   */
  reverify?: Reverify;
}

/** Every part PR's outcome as one report entry. */
export function mergeReverify(results: Reverify[]): Reverify | undefined {
  const first = results[0];
  if (!first) return undefined;
  const skipped = results.find((r) => r.skipped)?.skipped;
  return { base: first.base, failed: results.flatMap((r) => r.failed), ...(skipped ? { skipped } : {}) };
}

export interface SweepReport {
  startedAt: string;
  endedAt: string;
  durationMs: number;
  dryRun: boolean;
  tokens: number;
  /** The run-wide mutation score, summed over every repo. Read as `mutation.score`. */
  mutation: MutationScore;
  ceilingHit?: string;
  /** Set when a signal stopped the sweep. The repos after that one never started. */
  abortedBy?: NodeJS.Signals;
  repos: RepoReport[];
}

export interface SweepAllArgs extends Omit<TargetArgs, "repo"> {
  apiKey?: string;
  dryRun: boolean;
  /** Open a draft PR per repo that accepted a test. */
  pr: boolean;
  /** Lines of accepted spec one PR may hold. Defaults to sweep.pr_max_lines. */
  prMaxLines?: number;
  limits: RunLimits;
  /** Injected in tests so the loop can be exercised without a model or a runner. */
  runOne?: typeof runPipeline;
  openPr?: typeof openDraftPrs;
  dirty?: typeof dirtyPaths;
}

/**
 * Rejected candidates by reason, from the same array the markdown groups. Every
 * report row that has a summary goes through this, so the JSON and last-run.md
 * cannot disagree about why a repo landed nothing.
 */
function countRejected(summary: RunSummary): Record<string, number> {
  const out: Record<string, number> = {};
  for (const c of summary.candidates) if (c.status !== "accepted") out[c.status] = (out[c.status] ?? 0) + 1;
  return out;
}

/** The report fields one finished pipeline run contributes. Shared by `sweep` and `run --report`. */
export function runFields(summary: RunSummary): Pick<RepoReport, "accepted" | "rejected" | "mutation" | "acceptedSpecs"> {
  return {
    accepted: summary.accepted.length,
    rejected: countRejected(summary),
    mutation: mutationScore(summary.accepted),
    acceptedSpecs: specQuality(summary.accepted),
  };
}

/** Every repo's mutation score added up, for the run-wide figure. */
export function totalMutation(repos: RepoReport[]): MutationScore {
  const killed = repos.reduce((sum, r) => sum + r.mutation.killed, 0);
  const tried = repos.reduce((sum, r) => sum + r.mutation.tried, 0);
  const notJudged = repos.reduce((sum, r) => sum + (r.mutation.notJudged ?? 0), 0);
  return { killed, tried, ...(notJudged > 0 ? { notJudged } : {}), score: tried === 0 ? null : Number((killed / tried).toFixed(3)) };
}

/** Run every sweepable repo in config order under one set of ceilings. */
export async function sweepAll(args: SweepAllArgs): Promise<SweepReport> {
  return watched(args.abort, (watch) => sweepRepos(args, watch));
}

/**
 * The newest run whose files are what makes the checkout dirty, still as the run
 * left them, so `pr --from` its journal is what cleans it. Not a --changed-since
 * run: that one is a person's work on their own branch, not an unattended run's.
 */
async function waitingJournal(config: Config, repo: RepoConfig, dirty: string[]): Promise<string | undefined> {
  const dir = dirname(journalPath(stateDirFor(config, repo), ""));
  const isDirty = (spec: string): boolean => {
    const path = relative(repo.root, resolve(repo.cwd, spec));
    // Git names a new directory, not the files in it.
    return dirty.some((d) => d === path || (d.endsWith("/") && path.startsWith(d)));
  };
  for (const name of (await readdir(dir).catch(() => [])).sort().reverse()) {
    const path = join(dir, name);
    const journal = await readJournal(path).then(unopened, () => undefined);
    if (journal?.repo !== repo.name || journal.status === "running" || journal.changedSince !== undefined) continue;
    const audit = journal.kind === "audit";
    const specs = audit ? Object.keys(journal.specHashes ?? {}) : journal.accepted.map((e) => e.spec);
    if (specs.length === 0 || !specs.every(isDirty)) continue;
    if ((await (audit ? driftedAuditSpecs : driftedSpecs)(repo.cwd, journal)).length === 0) return path;
  }
  return undefined;
}

async function sweepRepos(args: SweepAllArgs, watch: AbortWatch): Promise<SweepReport> {
  const { config, log, limits } = args;
  const runOne = args.runOne ?? runPipeline;
  const openPr = args.openPr ?? openDraftPrs;
  const prMaxLines = args.prMaxLines ?? config.sweep.pr_max_lines;
  const dirty = args.dirty ?? dirtyPaths;
  const started = Date.now();
  const repos: RepoReport[] = [];
  /** The signal that stopped a repo's run, which stops the sweep with it. */
  let abortedBy: NodeJS.Signals | undefined;

  for (const repo of config.repos) {
    // A killed run ends the sweep: the process is going away, and starting the
    // next repo would only buy work it cannot finish.
    abortedBy ??= watch.signal();
    if (abortedBy) break;
    const repoStarted = Date.now();
    /** This repo's finished run, kept so a failure after it still reports what the gate decided. */
    let ran: RunSummary | undefined;
    const add = (report: Omit<RepoReport, "durationMs">): void => {
      repos.push({ ...report, durationMs: Date.now() - repoStarted });
    };
    const empty = {
      repo: repo.name,
      targetsAttempted: 0,
      accepted: 0,
      rejected: {},
      tokens: 0,
      mutation: { killed: 0, tried: 0, score: null },
      acceptedSpecs: [],
    };

    if (repo.sweep === false) {
      add({ ...empty, status: "skipped", reason: "sweep: false in covergen.yaml" });
      continue;
    }
    const stop = ceilingHit(limits);
    if (stop) {
      limits.hit = stop;
      add({ ...empty, status: "skipped", reason: `run-wide ${stop} ceiling reached` });
      continue;
    }

    try {
      // Before the run, not after: the commit names the paths covergen wrote, so
      // anything already modified would either be swept into the PR or block it.
      if (args.pr && !args.dryRun) {
        const already = await dirty(repo.root, [config.state_dir]);
        if (already.length > 0) {
          const journal = await waitingJournal(config, repo, already);
          add({
            ...empty,
            ...(journal ? { unopened: true, journal } : {}),
            status: "skipped",
            reason: `checkout is dirty (${already.slice(0, 5).join(", ")}${already.length > 5 ? ", ..." : ""}), ${journal ? "with tests of an earlier run that are in no pull request yet" : "commit or stash before an unattended run"}`,
          });
          continue;
        }
      }

      // A run is only as good as the base it ran on, so the checkout is brought
      // up to the default branch first and the commit it lands on is what the
      // PR branch is cut from hours later.
      const fresh = await refreshBase({
        root: repo.root,
        enabled: config.refresh_base,
        ignore: [config.state_dir],
      });
      const baseSha = fresh.after;
      const baseRefresh = fresh.refreshed
        ? `fast-forwarded ${fresh.before.slice(0, 7)} to ${fresh.after.slice(0, 7)} (${fresh.base})`
        : fresh.reason;
      log.info({ repo: repo.name, base: baseSha.slice(0, 7), refresh: baseRefresh }, "base for this run");

      // Only the PR path needs this: a run that opens nothing cannot collide
      // with a PR that is already open. A caller may pass its own, which is how
      // the loop is exercised without a `gh`.
      const cover = args.cover ?? (args.pr && !args.dryRun ? await openPrCover(repo) : undefined);
      const excluded: string[] = [];
      const targets = await sweepTargets({ ...args, repo, cover, excluded, abort: watch });
      if (targets.length === 0) {
        const backlog = excluded.length > 0;
        add({
          ...empty,
          status: "skipped",
          baseSha,
          baseRefresh,
          openPrBacklog: excluded.length,
          reason: backlog
            ? `open_pr_backlog: ${excluded.length} target${excluded.length === 1 ? "" : "s"} already written by an open covergen PR`
            : "no source files matched",
        });
        continue;
      }

      const summary = await runOne({
        config,
        repo,
        targets,
        dryRun: args.dryRun,
        fast: false,
        log,
        apiKey: args.apiKey,
        refreshBaseline: args.refreshBaseline,
        baseSha,
        limits,
        abort: watch,
      });
      ran = summary;
      abortedBy = summary.aborted;
      const base = {
        repo: repo.name,
        targetsAttempted: targets.length,
        tokens: totalTokens(summary.tokens),
        aborted: summary.aborted,
        journal: summary.journal,
        baseSha,
        baseRefresh,
        openPrBacklog: excluded.length,
        coverage: summary.coverage,
        ...runFields(summary),
      };

      if (!args.pr || summary.accepted.length === 0) {
        add({ ...base, status: "ran", reason: args.pr ? "no test accepted, nothing to open a PR with" : undefined });
        continue;
      }
      if (args.dryRun) {
        // A dry run writes no spec file, so there is nothing to commit and --pr
        // has nothing to do. Saying so beats printing a PR that does not exist.
        add({ ...base, status: "ran", reason: "--dry-run writes no files, so --pr opened nothing" });
        continue;
      }

      const runner = getRunner(repo.runner);
      const results: Outcome[] = [];
      const urls = await notingOpened(summary.journal, () =>
        openPr({
          repo,
          files: [...new Set(summary.accepted.map((c) => c.specPath))],
          title: prTitle(summary),
          body: prBody(summary),
          maxLines: prMaxLines,
          baseSha,
          abort: watch,
          finishOnSignal: true,
          reverify: {
            runSpec: (spec) =>
              runner.run(repo, { files: [spec], coverage: false, timeoutMs: config.gate.timeout_ms, gate: true }),
            maxCommits: config.sweep.reverify_max_commits,
            pastDeadline: () => limits.deadlineAt !== undefined && Date.now() >= limits.deadlineAt,
            results,
          },
        }),
      );
      log.info({ repo: repo.name, urls, parts: urls.length }, urls.length === 1 ? "draft PR opened" : "draft PRs opened");
      add({ ...base, status: "ran", prUrl: urls[0], prUrls: urls, reverify: mergeReverify(results) });
    } catch (err) {
      if (err instanceof Stopped) {
        add({ ...empty, status: "skipped", reason: err.message, aborted: err.signal });
        continue;
      }
      const reason = err instanceof Error ? err.message : String(err);
      log.error({ repo: repo.name, err: reason }, "repo failed, continuing with the next one");
      // A repo can fail after its candidates were gated: the combined specs did
      // not pass together, or opening the PR did. The run landed nothing either
      // way, but the reasons are known and last-run.md already lists them, so
      // the row says them too rather than an empty map that reads as "no work".
      // The spend is known for the same reason, and a row that says zero tokens
      // would hide it from the row and from the sweep total both.
      const gated = ran ?? (err instanceof RunFailed ? err.summary : undefined);
      add({
        ...empty,
        ...(gated
          ? { targetsAttempted: gated.targets.length, tokens: totalTokens(gated.tokens), rejected: countRejected(gated) }
          : {}),
        ...(err instanceof PrNotOpened
          ? { unopened: true, steps: err.steps, journal: err.journal, aborted: watch.signal(), prUrl: err.urls[0], prUrls: err.urls }
          : {}),
        status: "failed",
        reason,
      });
    }
  }

  const ended = Date.now();
  return {
    startedAt: new Date(started).toISOString(),
    endedAt: new Date(ended).toISOString(),
    durationMs: ended - started,
    dryRun: args.dryRun,
    tokens: repos.reduce((sum, r) => sum + r.tokens, 0),
    mutation: totalMutation(repos),
    ceilingHit: limits.hit,
    abortedBy: abortedBy ?? watch.signal(),
    repos,
  };
}

/** One line per repo, plus the ceiling note when a ceiling stopped the run. */
export function reportLines(report: SweepReport): string {
  const n = report.repos.length;
  const out = [`covergen sweep --all: ${n} ${n === 1 ? "repo" : "repos"} in ${(report.durationMs / 1000).toFixed(1)}s`];
  for (const r of report.repos) {
    const rejected = Object.entries(r.rejected).map(([status, count]) => `${count} ${status}`).join(", ");
    // Every PR URL, not just the first: a split run is only actionable if the
    // line that reports it names every part.
    const detail = (r.prUrls?.length ? r.prUrls.join(", ") : r.prUrl) ?? r.reason ?? rejected;
    out.push(
      `  ${r.status.padEnd(7)} ${r.repo}: ${r.accepted}/${r.targetsAttempted} accepted, ` +
        `${r.tokens.toLocaleString("en-US")} tokens${detail ? `, ${detail}` : ""}`,
    );
    if (r.reverify?.skipped) out.push(`          tests not checked on the new base ${r.reverify.base.slice(0, 7)}: ${r.reverify.skipped}`);
    // Scoped, and said so, for the same reason the PR body scopes it: the
    // whole-report percentage is a different denominator, not a correction.
    if (r.coverage) out.push(`          ${movementLine(r.coverage.before, r.coverage.after)}`);
  }
  // Spent tokens are visible on every line above; unspent ones are not, so the
  // reason a repo was quiet has to be said out loud.
  const backlog = report.repos.filter((r) => (r.openPrBacklog ?? 0) > 0);
  for (const r of backlog) {
    out.push(`  ${r.repo}: ${r.openPrBacklog} target${r.openPrBacklog === 1 ? "" : "s"} left to an open covergen PR`);
  }
  const score = report.mutation;
  if (score.tried > 0) {
    out.push(`  planted bugs caught ${score.killed}/${score.tried} (${((score.killed / score.tried) * 100).toFixed(0)}%)`);
  }
  const note = limitNote(report.ceilingHit as "tokens" | "minutes" | undefined);
  if (note) out.push(note);
  return `${out.join("\n")}\n`;
}

export async function writeReport(path: string, report: SweepReport): Promise<void> {
  const abs = resolve(path);
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, `${JSON.stringify(report, null, 2)}\n`, "utf8");
}

/**
 * Open the PRs of one run. When one does not open, the journal is told which files
 * an earlier part did open, so `pr --from` opens the rest and nothing twice.
 */
async function notingOpened(path: string | undefined, open: () => Promise<string[]>): Promise<string[]> {
  try {
    return await open();
  } catch (err) {
    if (err instanceof PrNotOpened && path) {
      err.journal = path;
      if (err.opened.length > 0) {
        const journal = await readJournal(path);
        await writeJournal(path, { ...journal, opened: [...(journal.opened ?? []), ...err.opened] });
      }
    }
    throw err;
  }
}

export interface PrFromJournalArgs {
  config: Config;
  repo: RepoConfig;
  journal: RunJournal;
  /** Where the journal was read from, when that is not the state directory. */
  path?: string;
  log: Logger;
  /** Lines of accepted spec one PR may hold. Defaults to sweep.pr_max_lines. */
  prMaxLines?: number;
  /** Injected in tests so the path runs against a fixture checkout. */
  openPr?: typeof openDraftPrs;
  /** Runs git and gh. Injected in tests and by the demo. */
  exec?: CmdExec;
  now?: Date;
  /** The command's signal watch. A person who stopped the command gets no PR. */
  abort?: AbortWatch;
}

/**
 * An audit journal's PR: every spec the run changed, deletions included, as the
 * run left them. A removal-only file counts as the lines cut out of it, since
 * that is what a reviewer reads, so a big file with one case gone stays one
 * small PR; a file with a rewrite counts whole.
 */
async function openAuditPrFromJournal(args: PrFromJournalArgs, openPr: typeof openDraftPrs): Promise<string[]> {
  const { config, repo, journal, log } = args;
  const rewrites = acceptedRewrites(journal);
  const removals = provenRemovals(journal);
  if (rewrites.length === 0 && removals.length === 0) {
    throw new Error(`journal ${journal.id} rewrote no case and removed none, so there is nothing to open a PR with.`);
  }
  if (journal.status === "running") {
    log.warn({ journal: journal.id }, "this journal was never closed, so check that no covergen run is still using this checkout");
  }
  const specHashes = journal.specHashes ?? {};
  const files = Object.keys(specHashes);
  if (files.length === 0) throw new Error(`journal ${journal.id} recorded no changed spec file, so there is nothing to commit.`);
  const drift = await driftedAuditSpecs(repo.cwd, journal);
  if (drift.length > 0) {
    throw new Error(
      `refusing to open a PR from journal ${journal.id}: ${drift.join(", ")}. ` +
        "These changes were proven as the run left them, so put the files back or run the audit again.",
    );
  }
  const rewritten = new Set(rewrites.map((e) => e.spec));
  const measured = await specSizes(repo, files.filter((f) => rewritten.has(f)));
  const sizes = files.map(
    (path) =>
      measured.find((m) => m.path === path) ?? {
        path,
        lines: removals.filter((e) => e.spec === path).reduce((sum, e) => sum + (e.endLine - e.startLine + 1), 0),
      },
  );
  // The changed specs are in the PR. Of the others, only what is committed may be named there.
  const others = [...(journal.rewritten ?? []), ...(journal.kept ?? []), ...(journal.repair ?? [])].map((e) => e.spec).filter((spec) => !files.includes(spec));
  const uncommitted = await uncommittedOf(repo.cwd, [...new Set(others)]);
  const urls = await openPr({
    repo,
    files,
    title: journalTitle(journal),
    body: auditFixBody(journal, uncommitted),
    maxLines: args.prMaxLines ?? config.sweep.pr_max_lines,
    sizes,
    baseSha: journal.baseSha,
    now: args.now,
    abort: args.abort,
    // Random, since a branch of this journal may be on the remote already without a PR.
    suffixes: files.map((_, i) => `${Math.random().toString(36).slice(2, 8)}-audit${i === 0 ? "" : `-${i + 1}`}`),
  });
  log.info({ repo: repo.name, journal: journal.id, urls, files: files.length }, "draft PR opened from an audit journal");
  return urls;
}

/**
 * A gaps journal's PR: the specs the run added a case to, as the run left them,
 * and no other file. A spec counts as the lines of the cases added to it, since
 * that is what a reviewer reads, so one new case in a long spec stays one small
 * PR; a journal that recorded no such count measures the whole file. The body is
 * built from the `whole` journal, since its counts are about the whole run.
 */
async function openGapsPrFromJournal(args: PrFromJournalArgs, whole: RunJournal, openPr: typeof openDraftPrs): Promise<string[]> {
  const { config, repo, journal, log } = args;
  const added = addedTests(journal);
  if (added.length === 0) {
    throw new Error(`journal ${journal.id} added no test, so there is nothing to open a PR with.`);
  }
  if (journal.status === "running") {
    log.warn({ journal: journal.id }, "this journal was never closed, so check that no covergen run is still using this checkout");
  }
  const drift = await driftedGapsSpecs(repo.cwd, journal);
  if (drift.length > 0) {
    throw new Error(
      `refusing to open a PR from journal ${journal.id}: ${drift.join(", ")}. ` +
        "These tests were proven as the run left them, so put the files back or run the audit again.",
    );
  }
  const files = [...new Set(added.map((e) => e.spec))];
  const counted = files.filter((path) => added.every((e) => e.spec !== path || e.lines !== undefined));
  const measured = await specSizes(repo, files.filter((path) => !counted.includes(path)));
  const sizes = files.map(
    (path) => measured.find((m) => m.path === path) ?? { path, lines: added.filter((e) => e.spec === path).reduce((sum, e) => sum + (e.lines ?? 0), 0) },
  );
  const urls = await openPr({
    repo,
    files,
    title: journalTitle(journal),
    body: gapsFixBody(whole),
    maxLines: args.prMaxLines ?? config.sweep.pr_max_lines,
    sizes,
    baseSha: journal.baseSha,
    now: args.now,
    abort: args.abort,
    // Random, since a branch of this journal may be on the remote already without a PR.
    suffixes: files.map((_, i) => `${Math.random().toString(36).slice(2, 8)}-gaps${i === 0 ? "" : `-${i + 1}`}`),
  });
  log.info({ repo: repo.name, journal: journal.id, urls, files: files.length }, "draft PR opened from a gaps journal");
  return urls;
}

/**
 * The PR of an `audit --gaps --changed-since --fix` run, from the last journal it
 * wrote: every spec either half added a test to, into the branch the run was on.
 * Everything that can refuse it is asked again here, since a journal can wait.
 */
async function openChangedPrFromJournal(args: PrFromJournalArgs, whole: RunJournal, openPr: typeof openDraftPrs): Promise<string[]> {
  const { config, repo, journal, log, exec } = args;
  if (journal.continuedBy !== undefined) {
    throw new Error(`journal ${journal.id} is only the first half of its run. The journal that holds all of it is ${journal.continuedBy}: covergen pr --from ${journal.continuedBy}`);
  }
  if (journal.lineOutcomes === undefined) {
    throw new Error(`journal ${journal.id} does not say what became of the changed lines no test ran, so a pull request from it would describe half of the run. Its tests are in the checkout: read them and commit them yourself.`);
  }
  const added = addedTests(journal);
  const entries = [...journal.accepted, ...added];
  if (entries.length === 0 || journal.status === "reverted") {
    throw new Error(`journal ${journal.id} added no test, so there is nothing to open a PR with.`);
  }
  if (journal.status === "running") {
    log.warn({ journal: journal.id }, "this journal was never closed, so check that no covergen run is still using this checkout");
  }
  const drift = await driftedGapsSpecs(repo.cwd, journal);
  if (drift.length > 0) {
    throw new Error(
      `refusing to open a PR from journal ${journal.id}: ${drift.join(", ")}. ` +
        "These tests were proven as the run left them, so put the files back or run the audit again.",
    );
  }
  const files = [...new Set(entries.map((e) => e.spec))];
  await requireLooseSpecs(repo.cwd, files);
  const base = await requireOpenable(repo, whole, exec);
  const sizes = files.map((path) => ({ path, lines: entries.filter((e) => e.spec === path).reduce((sum, e) => sum + (e.lines ?? 0), 0) }));
  const urls = await openPr({
    repo,
    files,
    title: journalTitle(journal),
    body: changedFixBody(whole),
    maxLines: args.prMaxLines ?? config.sweep.pr_max_lines,
    sizes,
    baseSha: journal.baseSha,
    base,
    proven: journal.specHashes ?? {},
    now: args.now,
    abort: args.abort,
    ...(exec ? { exec } : {}),
    // Random, since a branch of this journal may be on the remote already without a PR.
    suffixes: files.map((_, i) => `${Math.random().toString(36).slice(2, 8)}-changed${i === 0 ? "" : `-${i + 1}`}`),
  });
  log.info({ repo: repo.name, journal: journal.id, urls, files: files.length, base: base.name }, "draft PR opened from a --changed-since journal");
  return urls;
}

/** The branch a --changed-since journal's PR goes into, or an error that says what has to be committed or pushed first. */
export async function requireOpenable(repo: RepoConfig, journal: RunJournal, exec?: CmdExec): Promise<PrBase> {
  const sources = [...journal.accepted.map((e) => e.source), ...addedTests(journal).flatMap((e) => e.source ?? [])];
  await requireCommitted(repo.cwd, journal.baseSha, sources, exec);
  return branchBase(repo.root, journal, exec);
}

/**
 * Open the draft PR a run never got to, from the journal it left behind.
 *
 * Nothing is regenerated and no gate is re-run: the accepted specs are already
 * in the checkout and the journal says which ones and what they cost. The one
 * thing this has to establish is that the checkout still holds what the run put
 * there, because a PR built on an edited spec would claim a gate result for
 * code that never passed it. A drifted or missing spec is refused outright
 * rather than quietly dropped from the file list.
 */
export async function openPrFromJournal(args: PrFromJournalArgs): Promise<string[]> {
  const { config, repo, abort } = args;
  const openPr = args.openPr ?? openDraftPrs;
  const openUnlessStopped: typeof openDraftPrs = async (a) => {
    const signal = abort?.signal();
    if (signal) throw new PrNotOpened(`stopped by ${signal}`, "Nothing was pushed, and no pull request was opened.");
    return openPr(a);
  };
  const path = args.path ?? journalPath(stateDirFor(config, repo), args.journal.id);
  return notingOpened(path, () => openRest({ ...args, journal: unopened(args.journal) }, args.journal, openUnlessStopped));
}

async function openRest(args: PrFromJournalArgs, whole: RunJournal, openPr: typeof openDraftPrs): Promise<string[]> {
  const { config, repo, journal, log } = args;
  if (journal.repo !== repo.name) {
    throw new Error(`journal ${journal.id} belongs to repo "${journal.repo}", not "${repo.name}".`);
  }
  if (journal.changedSince !== undefined) return openChangedPrFromJournal(args, whole, openPr);
  if (journal.kind === "gaps") return openGapsPrFromJournal(args, whole, openPr);
  if (journal.kind === "audit") return openAuditPrFromJournal(args, openPr);
  if (journal.accepted.length === 0) {
    throw new Error(`journal ${journal.id} accepted no test, so there is nothing to open a PR with.`);
  }
  // Not fatal: a journal written before crashes were journalled still reads
  // `running`, and refusing it would strand the runs this command exists for.
  // Said out loud, because the other thing it can mean is a run still going.
  if (journal.status === "running") {
    log.warn({ journal: journal.id }, "this journal was never closed, so check that no covergen run is still using this checkout");
  }
  const drift = await driftedSpecs(repo.cwd, journal);
  if (drift.length > 0) {
    throw new Error(
      `refusing to open a PR from journal ${journal.id}: ${drift.join(", ")}. ` +
        "These tests were proven as the run left them, so put the files back or run covergen again.",
    );
  }
  // Not fatal either: an older journal recorded no hash, so these files could
  // only be checked for existence. Said out loud, because the PR still claims
  // the gate passed them as they are now.
  const unhashed = unhashedSpecs(journal);
  if (unhashed.length > 0) {
    log.warn(
      { journal: journal.id, specs: unhashed },
      `this journal recorded no hash for ${unhashed.join(", ")}, so only their existence was checked, not that they are the files the run proved`,
    );
  }
  const files = [...new Set(journal.accepted.map((entry) => entry.spec))];
  const urls = await openPr({
    repo,
    files,
    title: journalTitle(journal),
    body: journal.kind === "explore" ? exploreBody(journal) : journalBody(journal),
    maxLines: args.prMaxLines ?? config.sweep.pr_max_lines,
    baseSha: journal.baseSha,
    now: args.now,
    abort: args.abort,
  });
  log.info({ repo: repo.name, journal: journal.id, urls, files: files.length }, "draft PR opened from a run journal");
  return urls;
}
