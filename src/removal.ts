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

import { readFile, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { stateDirFor, type Config } from "./config.js";
import { MUTANT_ATTEMPT_FACTOR } from "./gate.js";
import { journalId, journalPath, newJournal, writeJournal, type RemovalEntry } from "./journal.js";
import { discardCoverageDir, readLcov } from "./lcov.js";
import type { Logger } from "./logger.js";
import { dirtyPaths, openDraftPrs, runCmd, type CmdExec } from "./pr.js";
import { blockSpanAt } from "./segments.js";
import { auditLead, plantBugs, sortedKeys, sourceLines, type AuditedCase, type AuditReport } from "./audit.js";
import { getRunner } from "./runners/index.js";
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
 * bound is left alone: a cut at a guessed line is worse than no proposal.
 */
export function planRemovals(report: AuditReport, texts: Map<string, string>, minSavingsMs = 0): RemovalPlan {
  const remove: RemovalCandidate[] = [];
  const repair: AuditedCase[] = [];
  for (const repo of report.repos) {
    // A runner that cannot name a case audited the file whole, so there is no
    // case to cut and the file itself is not a removal proposal.
    if (repo.granularity !== "case") continue;
    for (const c of repo.auditedCases) {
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
export async function recheckPlan(config: Config, repo: RepoConfig, runner: Runner, plan: RemovalPlan): Promise<RemovalPlan> {
  const remove: RemovalCandidate[] = [];
  const kept: KeptCase[] = [];
  const max = config.mutation.max_mutants * MUTANT_ATTEMPT_FACTOR;
  for (const c of plan.remove) {
    const covered = c.covered ?? (await remeasure(config, repo, runner, c));
    if (covered === undefined) {
      kept.push({ candidate: c, caught: 0, rechecked: 0, reason: "kept: its coverage could not be measured again, so it was not cut on a guess" });
      continue;
    }
    // Every compiled bug counts here, so attempts are bounded only by what the operators can produce.
    const bugs = await plantBugs(repo, runner, c.spec, c.case, covered, { max, attempts: Number.MAX_SAFE_INTEGER }, config.mutation.timeout_ms);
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
}

/**
 * The re-check, the cut and the suite comparison, shared by `audit --pr` and
 * `audit --fix` so the two cannot judge a removal differently. A cut that is
 * not proven is put back to `texts` in a finally.
 */
export async function proveRemoval(args: ProveRemovalArgs): Promise<RemovalProof> {
  const { config, repo, log, runner, report, texts } = args;
  const plan = await recheckPlan(config, repo, runner, args.plan);
  for (const k of plan.kept ?? []) log.info({ repo: repo.name, spec: k.candidate.spec, case: k.candidate.case, reason: k.reason }, "removal candidate kept");
  if (plan.remove.length === 0) return { status: "none", reason: "every proposed case was kept by the re-check, so nothing was cut", plan, specs: [] };

  // The before set is measured now, on this checkout, not read from the report:
  // a checkout that moved since the audit is compared against itself.
  const before = await suiteCoverage(config, repo, runner, "before the cut");
  if ("reason" in before) return { status: "none", reason: `${before.reason}, so nothing was cut`, plan, specs: [] };

  const specs = [...new Set(plan.remove.map((c) => c.spec))];
  let reason: string | undefined;
  let keep = false;
  try {
    for (const spec of specs) {
      const cut = plan.remove.filter((c) => c.spec === spec);
      const all = report.repos.flatMap((r) => r.auditedCases).filter((c) => c.spec === spec);
      const abs = join(repo.cwd, spec);
      // A file whose every case was cut has nothing left to run.
      if (cut.length === all.length) await rm(abs, { force: true });
      else await writeFile(abs, cutSpans(texts.get(spec) ?? "", cut), "utf8");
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
    keep = reason === undefined;
  } finally {
    if (!keep) for (const spec of specs) await writeFile(join(repo.cwd, spec), texts.get(spec) ?? "", "utf8");
  }
  return reason === undefined ? { status: "proven", plan, specs } : { status: "reverted", reason, plan, specs };
}

/**
 * Plan the cut, make it, prove it changed no coverage, and open the draft PR.
 * Every outcome writes a journal, so a rebuild has the same list of cases the
 * PR was built from whether the gate accepted the cut or reverted it.
 */
export async function runRemoval(args: RemovalArgs): Promise<RemovalOutcome> {
  const { config, repo, log, report } = args;
  const exec = args.exec ?? runCmd;
  const runner = args.runner ?? getRunner(repo.runner);
  const openPr = args.openPr ?? openDraftPrs;
  const texts = await specTexts(repo, report);
  const proposed = planRemovals(report, texts, args.minSavingsMs);
  const none = (plan: RemovalPlan, reason: string): RemovalOutcome => ({ status: "none", reason, removed: plan.remove, repair: plan.repair, kept: plan.kept ?? [], urls: [] });
  if (proposed.remove.length === 0) return none(proposed, "no case both catches nothing and covers nothing the rest of the suite reaches");

  // Named paths are committed, so an edit already sitting on one of these files
  // would be committed with the cut. That is the one thing a PR path may not do.
  const dirty = await dirtySpecs(repo, [...new Set(proposed.remove.map((c) => c.spec))], exec);
  if (dirty.length > 0) return none(proposed, `uncommitted changes on ${dirty.join(", ")}: commit or stash them and run the audit again`);

  const proof = await proveRemoval({ config, repo, log, runner, report, plan: proposed, texts });
  const plan = proof.plan;
  if (proof.status === "none") return none(plan, proof.reason ?? "nothing was cut");

  const specs = proof.specs;
  const empty = { removed: plan.remove, repair: plan.repair, kept: plan.kept ?? [], urls: [] };
  const journal = { ...newJournal(repo.name, journalId(args.now), args.now), removed: plan.remove.map(removalEntryOf) };
  const path = journalPath(stateDirFor(config, repo), journal.id);

  if (proof.status === "reverted") {
    const reason = proof.reason ?? "the cut was put back";
    await writeJournal(path, { ...journal, status: "reverted", reason });
    log.warn({ repo: repo.name, reason }, "removal reverted");
    return { ...empty, status: "reverted", reason, journal: path };
  }

  const head = await exec("git", ["rev-parse", "HEAD"], repo.root);
  const urls = await openPr({
    repo,
    files: specs,
    title: removalTitle(repo.name, plan),
    body: removalBody(repo.name, report, plan),
    maxLines: config.sweep.pr_max_lines,
    // Line counts of the cut, not of the files: what a reviewer reads here is
    // the removal, and a big file with one case gone is a small diff.
    sizes: specs.map((spec) => ({ path: spec, lines: plan.remove.filter((c) => c.spec === spec).reduce((sum, c) => sum + (c.end - c.start + 1), 0) })),
    baseSha: head.exitCode === 0 ? head.stdout.trim() : undefined,
    now: args.now,
    suffixes: plan.remove.map((_, i) => (i === 0 ? "audit" : `audit-${i + 1}`)),
    exec,
  });
  const proven = journal.removed.map((e) => ({ ...e, coverage: "superset" as const }));
  await writeJournal(path, { ...journal, removed: proven, status: "finished" });
  log.info({ repo: repo.name, urls, removed: plan.remove.length }, "removal PR opened");
  return { ...empty, status: "opened", urls, journal: path };
}

export function removalTitle(name: string, plan: RemovalPlan): string {
  return `covergen audit: ${plural(plan.remove.length, "test")} proposed for removal in ${name}`;
}

/** The PR body: the audit's lead, the evidence per case, and what was held back. */
export function removalBody(name: string, report: AuditReport, plan: RemovalPlan): string {
  const out = [
    auditLead(report),
    "",
    `Proposed for removal in ${name}: ${plural(plan.remove.length, "case")}, worth ${(plan.savedMs / 1000).toFixed(1)} seconds of every full run.`,
    "",
    "| spec | case | why | planted bugs caught | lines only this case covers | seconds saved per run |",
    "| --- | --- | --- | --- | --- | --- |",
  ];
  for (const c of plan.remove) {
    out.push(
      `| ${c.spec}:${c.start} | ${c.case} | ${c.flags.join(", ")} | 0 of ${c.planted} in the audit, 0 of ${c.rechecked ?? 0} on the re-check | 0 of ${c.coveredLines} | ${(c.durationMs / 1000).toFixed(1)} |`,
    );
  }
  out.push("");
  if (plan.repair.length > 0) {
    out.push("### Not proposed: repair these instead", "");
    out.push("Each of these checks nothing either, and each is the only thing covering a line. Deleting one would lose coverage, so it wants a real assertion rather than a delete.", "");
    for (const c of plan.repair) {
      out.push(`- ${c.spec}:${c.line} ${c.case}: ${plural(c.uniqueLines, "line")} nothing else covers${c.reason ? `. ${c.reason}` : ""}`);
    }
    out.push("");
  }
  const kept = plan.kept ?? [];
  if (kept.length > 0) {
    out.push("### Kept after the re-check", "");
    out.push("The audit proposed each of these, and each was taken back out before the cut.", "");
    for (const k of kept) {
      const why = k.caught > 0 ? `caught ${k.caught} of ${k.rechecked} planted bugs when it ran alone again, so it checks something after all` : k.reason.replace(/^kept: /, "");
      out.push(`- ${k.candidate.spec}:${k.candidate.line} ${k.candidate.case}: ${why}`);
    }
    out.push("");
  }
  out.push(
    "Read this like any other code change and keep anything you want kept. No model was involved in it: the cases were chosen by the assertion rules and by planting bugs on the lines each case runs, and no case that caught a bug or was a line's only coverage is here. " +
      "Just before the cut, each case ran alone again against every bug that could be planted on the lines it covers and caught none of them. " +
      "The suite then ran in full with coverage before and after the cut, and after it covered every line it covered before the cut, compared line by line rather than as a count.",
  );
  return out.join("\n");
}
