/**
 * covergen audit --pr: the half of the audit that proposes a deletion.
 *
 * The audit names cases that run code without checking it. This turns the ones
 * that are safe to lose into a draft PR and leaves the decision to whoever
 * reads it. Two rules bound what "safe to lose" means, and neither has an
 * override:
 *
 *  - a case that catches even one planted bug is never proposed, whatever its
 *    coverage. It checks something, and this command is not the judge of
 *    whether the thing it checks is worth checking.
 *  - a case that is the only coverage of any line is never proposed, whatever
 *    it asserts. Cutting it would lose coverage, so the PR lists it as a case
 *    to repair rather than delete.
 *
 * What is left is a case that catches nothing and covers nothing of its own:
 * `redundant`, or `weak_static` and `weak_dynamic` together. The cut is
 * textual, at the block the case opens. Before it is made, each case runs
 * alone again against the bugs that can be planted on the lines it covers, and
 * one that catches any of them leaves the plan: the audit's sample was bounded,
 * and a case is not cut on a sample. The whole suite then runs with coverage
 * once before the cut and once after it, on this checkout, and unless the
 * after set holds every line of the before set, every file is put back and the
 * run reports `reverted`. Every restore is in a finally, the way the gate
 * restores a spliced spec, so a killed run cannot leave a suite short of a test
 * or a source file with a bug in it.
 */

import { readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { plant, snapshot, stoppable, watched, type AbortWatch, type Planted } from "./abort.js";
import { stateDirFor, type Config } from "./config.js";
import { matchesSources } from "./git.js";
import { MUTANT_ATTEMPT_FACTOR } from "./gate.js";
import { journalId, journalPath, newJournal, specFileHash, writeJournal, type KeptEntry, type RemovalEntry, type RepairEntry, type RunJournal } from "./journal.js";
import { discardCoverageDir, readLcov } from "./lcov.js";
import type { Logger } from "./logger.js";
import { dirtyPaths, openDraftPrs, runCmd, type CmdExec } from "./pr.js";
import { openPrFromJournal } from "./sweep.js";
import { blockSpanAt } from "./segments.js";
import { auditLead, plantBugs, sortedKeys, sourceLines, type AuditedCase, type AuditReport } from "./audit.js";
import { coverageRefusal, getRunner } from "./runners/index.js";
import type { RepoConfig, Runner } from "./types.js";

/** An audited case with the line span a cut would take out of its spec file. */
export interface RemovalCandidate extends AuditedCase {
  start: number;
  end: number;
  /** Planted bugs run against this case alone just before the cut, all survived. Set by the re-check. */
  rechecked?: number;
}

/** A case the plan proposed and the re-check took back out of it, and why. */
export interface KeptCase {
  candidate: RemovalCandidate;
  /** Planted bugs it failed on in the re-check, over the ones it ran against. */
  caught: number;
  rechecked: number;
  reason: string;
}

export interface RemovalPlan {
  remove: RemovalCandidate[];
  /** Weak cases held back because they are some line's only coverage. */
  repair: AuditedCase[];
  savedMs: number;
  /** Cases the re-check took out of `remove`. Unset until the re-check ran. */
  kept?: KeptCase[];
}

/** True when this case catches nothing, covers nothing of its own, and asserts nothing real. */
export function proposable(c: AuditedCase): boolean {
  if (c.caught > 0 || c.uniqueLines > 0) return false;
  if (c.verdict === "redundant") return true;
  return c.flags.includes("weak_static") && c.flags.includes("weak_dynamic");
}

/** True when the case is weak but deleting it would drop a line nothing else reaches. */
export function repairable(c: AuditedCase): boolean {
  return c.caught === 0 && c.uniqueLines > 0 && c.verdict !== "keeps";
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * The cases to cut and the cases to hold back, given the audit and the current
 * text of every spec file it read. A case whose block this heuristic cannot
 * bound is left alone: a cut at a guessed line is worse than no proposal, and
 * so is one whose spec is also a source, where a cut that empties the file
 * deletes the source with it.
 */
export function planRemovals(report: AuditReport, texts: Map<string, string>, repo: RepoConfig, minSavingsMs = 0): RemovalPlan {
  const remove: RemovalCandidate[] = [];
  const repair: AuditedCase[] = [];
  for (const audited of report.repos) {
    // A runner that cannot name a case audited the file whole, so there is no
    // case to cut and the file itself is not a removal proposal.
    if (audited.granularity !== "case") continue;
    for (const c of audited.auditedCases) {
      if (matchesSources(repo, c.spec)) continue;
      if (repairable(c)) repair.push(c);
      if (!proposable(c) || c.durationMs < minSavingsMs) continue;
      const text = texts.get(c.spec);
      if (text === undefined) continue;
      const span = blockSpanAt(c.spec, text.split(/\r?\n/), c.line);
      if (span) remove.push({ ...c, ...span });
    }
  }
  return { remove, repair, savedMs: remove.reduce((sum, c) => sum + c.durationMs, 0) };
}

const COMMENT = /^\s*(\/\/|#|\*|\/\*)/;

/** The file with these spans gone, along with the comment above each and the blank line under it. */
export function cutSpans(text: string, spans: readonly { start: number; end: number }[]): string {
  const lines = text.split(/\r?\n/);
  const drop = new Array<boolean>(lines.length).fill(false);
  for (const span of spans) {
    for (let n = span.start; n <= Math.min(span.end, lines.length); n += 1) drop[n - 1] = true;
    for (let n = span.start - 1; n >= 1 && COMMENT.test(lines[n - 1] ?? ""); n -= 1) drop[n - 1] = true;
    if ((lines[span.end] ?? "x").trim() === "") drop[span.end] = true;
  }
  return lines.filter((_, i) => !drop[i]).join("\n");
}

export interface RemovalArgs {
  config: Config;
  repo: RepoConfig;
  log: Logger;
  report: AuditReport;
  /** Leave a case alone unless cutting it gives back at least this many ms per run. */
  minSavingsMs: number;
  /** Injected in tests so the path runs with no runner, no git and no gh. */
  runner?: Runner;
  openPr?: typeof openDraftPrs;
  exec?: CmdExec;
  now?: Date;
  /** The command's signal watch. A signal before the cut is proven puts it back and throws `Stopped`. */
  abort?: AbortWatch;
}

export interface RemovalOutcome {
  /** none: nothing met the rules. reverted: the gate refused the cut. opened: the PR is up. */
  status: "none" | "reverted" | "opened";
  reason?: string;
  removed: RemovalCandidate[];
  repair: AuditedCase[];
  /** Cases the re-check kept, each with its reason. */
  kept: KeptCase[];
  urls: string[];
  journal?: string;
}

/**
 * Which of these specs (relative to repo.cwd) carry uncommitted edits. An edit
 * already on a spec would be mixed into the change covergen makes to it.
 */
export async function dirtySpecs(repo: RepoConfig, specs: readonly string[], exec: CmdExec = runCmd): Promise<string[]> {
  if (specs.length === 0) return [];
  const prefix = relative(repo.root, repo.cwd);
  return (await dirtyPaths(repo.root, [], exec)).filter((p) => specs.includes(prefix ? relative(prefix, p) : p));
}

/** Spec paths of this audit, and the text each had when it was audited. */
export async function specTexts(repo: RepoConfig, report: AuditReport): Promise<Map<string, string>> {
  const specs = new Set(report.repos.flatMap((r) => r.auditedCases.map((c) => c.spec)));
  const out = new Map<string, string>();
  for (const spec of specs) {
    const text = await readFile(join(repo.cwd, spec), "utf8").catch(() => undefined);
    if (text !== undefined) out.set(spec, text);
  }
  return out;
}

/** The journal entry for one case a cut takes out. */
export const removalEntryOf = (c: RemovalCandidate): RemovalEntry => ({
  spec: c.spec,
  case: c.case,
  startLine: c.start,
  endLine: c.end,
  verdict: c.verdict,
  caught: c.caught,
  planted: c.planted,
  uniqueLines: c.uniqueLines,
  durationMs: c.durationMs,
  ...(c.rechecked === undefined ? {} : { rechecked: c.rechecked }),
  flags: [...c.flags],
  coveredLines: c.coveredLines,
});

/** The journal entry for one case the re-check kept. */
export const keptEntryOf = (k: KeptCase): KeptEntry => ({
  spec: k.candidate.spec,
  case: k.candidate.case,
  line: k.candidate.line,
  caught: k.caught,
  rechecked: k.rechecked,
  reason: k.reason,
});

/** The journal entry for one weak case held back as some line's only coverage. */
export const repairEntryOf = (c: AuditedCase): RepairEntry => ({
  spec: c.spec,
  case: c.case,
  line: c.line,
  uniqueLines: c.uniqueLines,
  ...(c.reason === undefined ? {} : { reason: c.reason }),
});

/** The source lines one case covers when it runs alone, or undefined when the runner wrote no coverage. */
async function remeasure(config: Config, repo: RepoConfig, runner: Runner, c: AuditedCase): Promise<string[] | undefined> {
  const run = await runner.run(repo, { files: [c.spec], coverage: true, timeoutMs: config.gate.timeout_ms, caseFilter: c.case });
  if (!run.lcovPath) return undefined;
  const map = await readLcov(run.lcovPath, { cwd: repo.cwd });
  await discardCoverageDir(run.lcovPath);
  return sortedKeys(sourceLines(repo, map));
}

/**
 * Re-run each proposed case alone against every bug that can be planted on the
 * lines it covers, up to `mutation.max_mutants * MUTANT_ATTEMPT_FACTOR` that
 * compile. The audit judged on a bounded sample; a cut is judged on all of it.
 * A report from a covergen that recorded no covered lines is measured again
 * first, and a case whose coverage cannot be measured is kept, not guessed at.
 */
export async function recheckPlan(config: Config, repo: RepoConfig, runner: Runner, plan: RemovalPlan, abort: AbortWatch): Promise<RemovalPlan> {
  const remove: RemovalCandidate[] = [];
  const kept: KeptCase[] = [];
  const max = config.mutation.max_mutants * MUTANT_ATTEMPT_FACTOR;
  for (const c of plan.remove) {
    const covered = c.covered ?? (await remeasure(config, repo, runner, c));
    if (covered === undefined) {
      kept.push({ candidate: c, caught: 0, rechecked: 0, reason: "kept: its coverage could not be measured again, so it was not cut on a guess" });
      continue;
    }
    // Every compiled bug counts here, up to the bound, and one timeout ends the re-check.
    const bugs = await plantBugs(repo, runner, c.spec, c.case, covered, { max, attempts: max, maxTimeouts: 1, abort }, config.mutation.timeout_ms);
    if (bugs.notJudged) {
      const n = bugs.notJudged;
      kept.push({
        candidate: c,
        caught: bugs.caught,
        rechecked: bugs.planted,
        reason: `kept: ${n} planted ${n === 1 ? "run" : "runs"} timed out and ${n === 1 ? "was" : "were"} not judged`,
      });
      continue;
    }
    if (bugs.caught > 0) {
      kept.push({ candidate: c, caught: bugs.caught, rechecked: bugs.planted, reason: `kept: caught ${bugs.caught} on the re-check` });
      continue;
    }
    remove.push({ ...c, covered, rechecked: bugs.planted });
  }
  return { ...plan, remove, kept, savedMs: remove.reduce((sum, c) => sum + c.durationMs, 0) };
}

/** Whole-suite coverage as a set of `path:line` keys, or why it could not be had. */
async function suiteCoverage(config: Config, repo: RepoConfig, runner: Runner, when: string): Promise<{ lines: Set<string> } | { reason: string }> {
  const run = await runner.run(repo, { files: [], coverage: true, timeoutMs: config.gate.baseline_timeout_ms });
  if (!run.ok) return { reason: `the suite failed ${when} (exit ${run.exitCode})` };
  if (!run.lcovPath) return { reason: `the suite produced no coverage ${when}` };
  const map = await readLcov(run.lcovPath, { cwd: repo.cwd });
  await discardCoverageDir(run.lcovPath);
  return { lines: sourceLines(repo, map) };
}

/** Lost lines named in a refusal, at most ten, the rest counted. */
function lostList(lost: readonly string[]): string {
  const shown = sortedKeys(lost).slice(0, 10).join(", ");
  return lost.length > 10 ? `${shown}, and ${lost.length - 10} more` : shown;
}

/** What `proveRemoval` decided, with the plan as the re-check left it. */
export interface RemovalProof {
  /** none: nothing was cut. reverted: the cut was made and put back. proven: the cut stands. */
  status: "none" | "reverted" | "proven";
  reason?: string;
  plan: RemovalPlan;
  /** Spec files the cut touched, set on reverted and proven. */
  specs: string[];
}

export interface ProveRemovalArgs {
  config: Config;
  repo: RepoConfig;
  log: Logger;
  runner: Runner;
  report: AuditReport;
  /** The planned cut, with spans resolved against `texts`. */
  plan: RemovalPlan;
  /** Every planned spec's text as it is in the checkout now, which a revert puts back. */
  texts: Map<string, string>;
  /** A signal before the cut is proven puts every file back and throws `Stopped`. */
  abort: AbortWatch;
}

/**
 * The re-check, the cut and the suite comparison, shared by `audit --pr` and
 * `audit --fix` so the two cannot judge a removal differently. A cut that is
 * not proven is put back.
 */
export async function proveRemoval(args: ProveRemovalArgs): Promise<RemovalProof> {
  const { config, repo, log, report, texts, abort } = args;
  const runner = stoppable(args.runner, abort);
  const plan = await recheckPlan(config, repo, runner, args.plan, abort);
  for (const k of plan.kept ?? []) log.info({ repo: repo.name, spec: k.candidate.spec, case: k.candidate.case, reason: k.reason }, "removal candidate kept");
  if (plan.remove.length === 0) return { status: "none", reason: "every proposed case was kept by the re-check, so nothing was cut", plan, specs: [] };

  // The before set is measured now, on this checkout, not read from the report:
  // a checkout that moved since the audit is compared against itself.
  const before = await suiteCoverage(config, repo, runner, "before the cut");
  if ("reason" in before) return { status: "none", reason: `${before.reason}, so nothing was cut`, plan, specs: [] };

  const specs = [...new Set(plan.remove.map((c) => c.spec))];
  let reason: string | undefined;
  const cuts: Planted[] = [];
  try {
    for (const spec of specs) {
      const cut = plan.remove.filter((c) => c.spec === spec);
      const all = report.repos.flatMap((r) => r.auditedCases).filter((c) => c.spec === spec);
      // A file whose every case was cut has nothing left to run.
      const left = cut.length === all.length ? undefined : cutSpans(texts.get(spec) ?? "", cut);
      cuts.push(plant(abort, snapshot(join(repo.cwd, spec)), left));
    }
    const after = await suiteCoverage(config, repo, runner, "after the cut");
    if ("reason" in after) {
      reason = after.reason.startsWith("the suite failed")
        ? `${after.reason}, so nothing was proposed`
        : `${after.reason}, so the cut could not be proven`;
    } else {
      // A set, not a count: a cut that loses one line and gains another is a lost line.
      const lost = [...before.lines].filter((k) => !after.lines.has(k));
      if (lost.length > 0) reason = `the cut lost ${plural(lost.length, "covered line")} (${lostList(lost)}), so every file was put back`;
    }
    // In one step with letting go of the files: a signal before this put the cut
    // back, and one after it finds a cut the caller is about to journal.
    abort.check();
    if (reason === undefined) for (const cut of cuts) cut.keep();
    else for (const cut of cuts) cut.undo();
  } catch (err) {
    for (const cut of cuts) cut.undo();
    throw err;
  }
  return reason === undefined ? { status: "proven", plan, specs } : { status: "reverted", reason, plan, specs };
}

/**
 * Plan the cut, make it, prove it changed no coverage, write the journal, and
 * open the draft PR from that journal. Every outcome that cut anything writes
 * a journal first, so a push that fails leaves one `pr --from` can finish, and
 * the PR is built the same way `pr --from` builds it.
 */
export async function runRemoval(args: RemovalArgs): Promise<RemovalOutcome> {
  return watched(args.abort, (watch) => removeAndOpen(args, watch));
}

async function removeAndOpen(args: RemovalArgs, abort: AbortWatch): Promise<RemovalOutcome> {
  const { config, repo, log, report } = args;
  const exec = args.exec ?? runCmd;
  const runner = args.runner ?? getRunner(repo.runner);
  const refusal = await coverageRefusal(runner, repo);
  if (refusal !== undefined) throw new Error(refusal);
  const openPr = args.openPr ?? openDraftPrs;
  const texts = await specTexts(repo, report);
  const proposed = planRemovals(report, texts, repo, args.minSavingsMs);
  const none = (plan: RemovalPlan, reason: string): RemovalOutcome => ({ status: "none", reason, removed: plan.remove, repair: plan.repair, kept: plan.kept ?? [], urls: [] });
  if (proposed.remove.length === 0) return none(proposed, "no case both catches nothing and covers nothing the rest of the suite reaches");

  // Named paths are committed, so an edit already sitting on one of these files
  // would be committed with the cut. That is the one thing a PR path may not do.
  const dirty = await dirtySpecs(repo, [...new Set(proposed.remove.map((c) => c.spec))], exec);
  if (dirty.length > 0) return none(proposed, `uncommitted changes on ${dirty.join(", ")}: commit or stash them and run the audit again`);

  const proof = await proveRemoval({ config, repo, log, runner, report, plan: proposed, texts, abort });
  const plan = proof.plan;
  if (proof.status === "none") return none(plan, proof.reason ?? "nothing was cut");

  const empty = { removed: plan.remove, repair: plan.repair, kept: plan.kept ?? [], urls: [] };
  const journal: RunJournal = {
    ...newJournal(repo.name, journalId(args.now), args.now),
    kind: "audit",
    lead: auditLead(report),
    removed: plan.remove.map(removalEntryOf),
    kept: (plan.kept ?? []).map(keptEntryOf),
    repair: plan.repair.map(repairEntryOf),
  };
  const path = journalPath(stateDirFor(config, repo), journal.id);

  if (proof.status === "reverted") {
    const reason = proof.reason ?? "the cut was put back";
    await writeJournal(path, { ...journal, status: "reverted", reason });
    log.warn({ repo: repo.name, reason }, "removal reverted");
    return { ...empty, status: "reverted", reason, journal: path };
  }

  const head = await exec("git", ["rev-parse", "HEAD"], repo.root);
  if (head.exitCode === 0) journal.baseSha = head.stdout.trim();
  journal.removed = (journal.removed ?? []).map((e) => ({ ...e, coverage: "superset" as const }));
  const specHashes: Record<string, string | null> = {};
  for (const spec of proof.specs) specHashes[spec] = (await specFileHash(repo.cwd, spec)) ?? null;
  journal.specHashes = specHashes;
  journal.status = "finished";
  await writeJournal(path, journal);

  const urls = await openPrFromJournal({ config, repo, journal, log, now: args.now, abort, openPr: (a) => openPr({ ...a, exec }) });
  log.info({ repo: repo.name, urls, removed: plan.remove.length }, "removal PR opened");
  return { ...empty, status: "opened", urls, journal: path };
}
