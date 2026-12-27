/**
 * covergen audit --fix: act on the audit in the checkout.
 *
 * The audit names weak and redundant cases; this rewrites the weak ones it can
 * bound and prove better, then removes the redundant ones the removal proof
 * clears, all in the working tree. It never branches, pushes or opens a PR
 * itself: `--pr` on the same command, or `covergen pr --from <journal>` after
 * it, opens one from the journal this writes, and both build the same PR.
 *
 * It borrows every convention of a unit run rather than inventing its own. A
 * journal is rewritten after each decision, so a killed run can be finished
 * with `--resume`. The spec and sources a rewrite is judged against are
 * guarded, so a signal puts them back synchronously, and the rewrites already
 * written stay. The run-wide ceilings are checked between cases, and a hit
 * stops cleanly with the removals skipped. Plans are decided once, in report
 * order, and every span is resolved again by name from the file as it is now,
 * since an earlier rewrite in the same file moves every later line.
 */

import { writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { stoppable, stoppableGenerators, Stopped, watched, type AbortWatch } from "./abort.js";
import { auditLead, writeAuditJson, type AuditedCase, type AuditReport } from "./audit.js";
import { stateDirFor, type Config } from "./config.js";
import { matchesSources } from "./git.js";
import {
  driftedAuditSources,
  driftedAuditSpecs,
  journalId,
  journalPath,
  newJournal,
  readJournal,
  sourceFileHash,
  specFileHash,
  writeJournal,
  type JournalStatus,
  type RemovalEntry,
  type RewriteEntry,
  type RunJournal,
} from "./journal.js";
import { ceilingHit, totalTokens, type LimitKind, type RunLimits } from "./limits.js";
import { warnAlways, type Logger } from "./logger.js";
import { createGenerators, type Generators } from "./pipeline.js";
import { runCmd, type CmdExec } from "./pr.js";
import { dirtySpecs, keptEntryOf, proposable, proveRemoval, removalEntryOf, specTexts, type KeptCase, type RemovalCandidate } from "./removal.js";
import { rewriteCase, tokensOf } from "./rewrite.js";
import { replaceCase } from "./rewrite-gate.js";
import { coveredPaths } from "./rewrite-prompt.js";
import type { runCommand } from "./runners/exec.js";
import { coverageRefusal, getRunner } from "./runners/index.js";
import { blockSpanAt } from "./segments.js";
import type { RepoConfig, Runner } from "./types.js";

/** A weak case the run will try to rewrite, with the span it opens at. */
export interface RewritePlanned extends AuditedCase {
  start: number;
  end: number;
}

export interface FixPlan {
  rewrite: RewritePlanned[];
  remove: RemovalCandidate[];
  untouched: { case: AuditedCase; reason: string }[];
}

/** Thrown before anything is edited when the run must not start. The CLI exits EXIT_ERROR on it. */
export class AuditFixRefused extends Error {}

const hasEvidence = (c: AuditedCase): boolean => c.covered !== undefined && c.plantedIds !== undefined && c.caughtIds !== undefined;
const isWeak = (c: AuditedCase): boolean => c.flags.includes("weak_static") || c.flags.includes("weak_dynamic");
const caseKey = (spec: string, name: string): string => `${spec}\u0000${name}`;

/**
 * What the run does with each case. A redundant case is removed, never
 * rewritten. A weak case that is not removable, the only-coverage cases
 * `audit --pr` lists as "repair these instead" among them, is rewritten when
 * the audit recorded its evidence and its block can be bounded. A case whose
 * spec is one of the repo's sources (a Rust unit test in its own module) is
 * never touched: the rewrite gate writes the sources back and then the spec,
 * the same file twice, and a cut that empties the spec deletes the source. `at`
 * gives the line a case opens at now, when that differs from the report's.
 */
export function planFixes(report: AuditReport, texts: Map<string, string>, repo: RepoConfig, at: (c: AuditedCase) => number = (c) => c.line): FixPlan {
  const plan: FixPlan = { rewrite: [], remove: [], untouched: [] };
  for (const audited of report.repos) {
    for (const c of audited.auditedCases) {
      if (audited.granularity !== "case") {
        plan.untouched.push({ case: c, reason: "spec granularity" });
        continue;
      }
      if (matchesSources(repo, c.spec)) {
        plan.untouched.push({ case: c, reason: "test inside its source file" });
        continue;
      }
      const text = texts.get(c.spec);
      const span = text === undefined ? undefined : blockSpanAt(c.spec, text.split(/\r?\n/), at(c));
      if (proposable(c)) {
        if (span) plan.remove.push({ ...c, ...span });
        else plan.untouched.push({ case: c, reason: "no span" });
        continue;
      }
      if (!isWeak(c)) {
        plan.untouched.push({ case: c, reason: "keeps" });
        continue;
      }
      if (!hasEvidence(c)) plan.untouched.push({ case: c, reason: "no evidence, re-run the audit" });
      else if (!span) plan.untouched.push({ case: c, reason: "no span" });
      else plan.rewrite.push({ ...c, ...span });
    }
  }
  return plan;
}

export interface AuditFixArgs {
  config: Config;
  repo: RepoConfig;
  log: Logger;
  /** The fresh audit. Unset on a resume, which reads the journal's own report. */
  report?: AuditReport;
  /** Where the JSON report goes. Default `<state dir>/runs/<journal id>.audit.json`. */
  reportPath?: string;
  apiKey?: string;
  limits: RunLimits;
  /** Rewrites per run, counted across a resume. */
  maxFixes: number;
  /** Injected in tests so no model is called. */
  generators?: Pick<Generators, "generator" | "repairer">;
  runner?: Runner;
  /** Runs git. */
  exec?: CmdExec;
  /** Runs repo.validate commands inside the rewrite gate. */
  validateExec?: typeof runCommand;
  abort?: AbortWatch;
  /** A journal path to finish instead of starting a new run. */
  resume?: string;
  now?: Date;
}

export interface AuditFixSummary {
  journal: string;
  status: JournalStatus;
  reason?: string;
  /** Every rewrite decision in the journal, a resumed run's earlier ones included. */
  rewritten: RewriteEntry[];
  removed: RemovalEntry[];
  /** Removal candidates the re-check kept. */
  kept: KeptCase[];
  /** Why no removal was made, when the removal step ran and made none. */
  removalNote?: string;
  /** Runner warnings in force for this run, when there were any. */
  warnings?: string[];
  untouched: FixPlan["untouched"];
  aborted?: NodeJS.Signals;
  limit?: LimitKind;
  /** True when --max-fixes left weak cases for the next run. */
  capped: boolean;
  tokens: number;
}

/** The cases this runner lists in a spec now, by name, each with the line it opens at. */
async function caseLines(repo: RepoConfig, runner: Runner, specs: Iterable<string>): Promise<Map<string, number[]>> {
  const out = new Map<string, number[]>();
  if (!runner.listCases) return out;
  for (const spec of specs) {
    const cases = await runner.listCases(repo, spec).catch(() => []);
    for (const c of cases) out.set(caseKey(spec, c.name), [...(out.get(caseKey(spec, c.name)) ?? []), c.line]);
  }
  return out;
}

/** The line a case opens at now, when exactly one case carries its name, else the report's. */
const lineNow = (lines: Map<string, number[]>, c: AuditedCase): number => {
  const found = lines.get(caseKey(c.spec, c.case));
  return found?.length === 1 ? (found[0] as number) : c.line;
};

/**
 * Every source the planned cases cover or had bugs planted in, hashed over its
 * raw bytes as it is now. A spec the run can change is left to `specHashes`; a
 * spec it leaves alone, such as a source holding its own tests, is hashed like
 * any source. A source that cannot be read is left out, since the run cannot
 * have measured it.
 */
async function sourceHashesOf(repo: RepoConfig, cases: readonly AuditedCase[], specs: readonly string[]): Promise<Record<string, string>> {
  const paths = new Set<string>();
  for (const c of cases) {
    for (const path of coveredPaths(c.covered ?? [])) paths.add(path);
    for (const id of c.plantedIds ?? []) paths.add(id.slice(0, id.indexOf("#") === -1 ? id.length : id.indexOf("#")));
  }
  const out: Record<string, string> = {};
  for (const path of [...paths].sort()) {
    if (specs.includes(path)) continue;
    const hash = await sourceFileHash(repo.cwd, path);
    if (hash !== undefined) out[path] = hash;
  }
  return out;
}

async function readReport(path: string): Promise<AuditReport> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as AuditReport;
  } catch {
    throw new AuditFixRefused(`cannot read the audit report ${path} that the journal names, so the run cannot be resumed`);
  }
}

const leadingSpace = (line: string): string => /^[ \t]*/.exec(line)?.[0] ?? "";

function rewriteEntry(c: AuditedCase, line: number, outcome: Awaited<ReturnType<typeof rewriteCase>>, k: number): RewriteEntry {
  const { candidate, result } = outcome;
  const accepted = result.status === "accepted";
  const m = result.mutation;
  return {
    spec: c.spec,
    case: c.case,
    line,
    flagsBefore: [...c.flags],
    ...(c.reason === undefined ? {} : { reasonBefore: c.reason }),
    status: accepted ? "accepted" : candidate.status === "frozen" ? "frozen" : result.status,
    attempts: candidate.attempts,
    caughtBefore: c.caught,
    plantedBefore: c.planted,
    ...(m ? { caughtAfter: m.killed, plantedAfter: m.tried, survivorsAfter: m.survivors.length } : {}),
    ...(m?.notJudged ? { notJudgedAfter: m.notJudged } : {}),
    coveredBefore: c.coveredLines,
    ...(result.covered.length > 0 ? { coveredAfter: result.covered.length } : {}),
    ...(accepted ? { passes: k } : {}),
    ...(accepted ? {} : { reason: candidate.status === "frozen" ? result.status : (result.error ?? candidate.lastError ?? result.status) }),
  };
}

export async function runAuditFix(args: AuditFixArgs): Promise<AuditFixSummary> {
  return watched(args.abort, (watch) => fixCases(args, watch));
}

async function fixCases(args: AuditFixArgs, watch: AbortWatch): Promise<AuditFixSummary> {
  const { config, repo, log, limits } = args;
  const exec = args.exec ?? runCmd;
  const runner = stoppable(args.runner ?? getRunner(repo.runner), watch);
  const refusal = await coverageRefusal(runner, repo);
  if (refusal !== undefined) throw new AuditFixRefused(refusal);
  const warnings = (await runner.warnings?.(repo)) ?? [];
  for (const warning of warnings) warnAlways(log, { repo: repo.name }, warning);
  const stateDir = stateDirFor(config, repo);

  let journal: RunJournal;
  let path: string;
  let report: AuditReport;
  if (args.resume) {
    path = resolve(args.resume);
    try {
      journal = await readJournal(path);
    } catch (err) {
      throw new AuditFixRefused(err instanceof Error ? err.message : String(err));
    }
    if (journal.kind !== "audit") throw new AuditFixRefused(`${path} is not an audit --fix journal, so audit --resume cannot finish it`);
    if (journal.repo !== repo.name) throw new AuditFixRefused(`${path} belongs to repo "${journal.repo}", not "${repo.name}"`);
    if (!journal.auditReport) throw new AuditFixRefused(`${path} names no audit report, so the run cannot be resumed`);
    report = await readReport(journal.auditReport);
    const drift = await driftedAuditSpecs(repo.cwd, journal);
    if (drift.length > 0) throw new AuditFixRefused(`cannot resume ${path}: ${drift.join("; ")}`);
    const sourceDrift = await driftedAuditSources(repo.cwd, journal);
    if (sourceDrift.length > 0) throw new AuditFixRefused(`cannot resume ${path}: ${sourceDrift.join("; ")}`);
    journal = { ...journal, rewritten: journal.rewritten ?? [], specHashes: journal.specHashes ?? {} };
  } else {
    if (!args.report) throw new Error("runAuditFix needs a report or a journal to resume");
    report = args.report;
    journal = { ...newJournal(repo.name, journalId(args.now), args.now), kind: "audit", rewritten: [], specHashes: {} };
    path = journalPath(stateDir, journal.id);
  }
  const rewritten = journal.rewritten as RewriteEntry[];
  const specHashes = journal.specHashes as Record<string, string | null>;

  const specs = [...new Set(report.repos.flatMap((r) => r.auditedCases.map((c) => c.spec)))];
  const lines = await caseLines(repo, runner, specs);
  const plan = planFixes(report, await specTexts(repo, report), repo, (c) => lineNow(lines, c));

  // A spec this run already changed is checked for drift above, not for being
  // dirty: its edits are the run's own.
  const planned = [...new Set([...plan.rewrite, ...plan.remove].map((c) => c.spec))].filter((s) => !(s in specHashes));
  const dirty = await dirtySpecs(repo, planned, exec);
  if (dirty.length > 0) throw new AuditFixRefused(`uncommitted changes on ${dirty.join(", ")}: commit or stash them and run the audit again`);

  if (!args.resume) {
    const head = await exec("git", ["rev-parse", "HEAD"], repo.root);
    if (head.exitCode === 0) journal.baseSha = head.stdout.trim();
    const reportPath = resolve(args.reportPath ?? join(stateDir, "runs", `${journal.id}.audit.json`));
    await writeAuditJson(reportPath, report);
    journal.auditReport = reportPath;
    journal.lead = auditLead(report);
    const changeable = [...new Set([...plan.rewrite, ...plan.remove].map((c) => c.spec))];
    journal.sourceHashes = await sourceHashesOf(repo, [...plan.rewrite, ...plan.remove], changeable);
    journal.sourceHashKind = "raw";
  }

  const priorTokens = journal.tokens;
  let spent = 0;
  let closed = false;
  const note = async (status: JournalStatus = "running", reason?: string): Promise<void> => {
    journal.status = status;
    if (status !== "running") closed = true;
    journal.tokens = priorTokens + spent;
    if (reason !== undefined) journal.reason = reason;
    else if (status === "running") delete journal.reason;
    await writeJournal(path, journal);
  };

  const decided = new Set(rewritten.map((e) => caseKey(e.spec, e.case)));
  let gens: AuditFixArgs["generators"];
  let limit: LimitKind | undefined;
  let capped = false;
  let kept: KeptCase[] = [];
  let removalNote: string | undefined;

  const rewriteCases = async (): Promise<void> => {
    for (const c of plan.rewrite) {
      if (decided.has(caseKey(c.spec, c.case))) continue;
      if (watch.aborted()) break;
      if (rewritten.length >= args.maxFixes) {
        capped = true;
        break;
      }
      limit = ceilingHit(limits, spent);
      if (limit) {
        limits.hit = limit;
        break;
      }
      if (!gens) {
        const made = args.generators ?? (await createGenerators({ config, repo, log, apiKey: args.apiKey }));
        gens = stoppableGenerators(made, watch);
      }

      const abs = join(repo.cwd, c.spec);
      const text = await readFile(abs, "utf8");
      const now = lineNow(await caseLines(repo, runner, [c.spec]), c);
      const span = blockSpanAt(c.spec, text.split(/\r?\n/), now);
      const outcome = await rewriteCase({ config, repo, runner, target: c, generator: gens.generator, repairer: gens.repairer, abort: watch, exec: args.validateExec });
      spent = totalTokens(outcome.tokens);
      // A signal mid-case leaves that case undecided, for a resume to take again.
      if (watch.aborted()) break;

      if (outcome.result.status === "accepted" && span) {
        const lines = text.split(/\r?\n/);
        writeFileSync(abs, replaceCase(text, span, outcome.candidate.code, leadingSpace(lines[span.start - 1] ?? "")));
        specHashes[c.spec] = (await specFileHash(repo.cwd, c.spec)) ?? null;
      }
      const entry = rewriteEntry(c, span?.start ?? now, outcome, config.gate.k);
      rewritten.push(entry);
      decided.add(caseKey(c.spec, c.case));
      log.info({ repo: repo.name, spec: c.spec, case: c.case, status: entry.status }, "rewrite decided");
      await note();
    }
  };

  try {
    await note();
    try {
      await rewriteCases();
      if (!watch.aborted() && !limit && journal.removed === undefined) {
        const removal = await removeCases();
        kept = removal.kept;
        removalNote = removal.note;
      }
    } catch (err) {
      if (!(err instanceof Stopped)) throw err;
      // The case in hand stays undecided, for a resume to take again. What it cost is still counted.
      if (gens) spent = totalTokens(tokensOf(gens.generator, gens.repairer));
    }

    const aborted = watch.signal();
    if (aborted) await note("aborted", `stopped by ${aborted}`);
    else if (limit) {
      await note("finished", `Stopped early: the run-wide ${limit === "tokens" ? "token" : "time"} ceiling was reached, so the remaining weak cases and the removals were skipped.`);
    } else if (capped) {
      await note("finished", `--max-fixes ${args.maxFixes} reached, so the remaining weak cases were left for the next run.`);
    } else await note("finished");
    limits.spent += spent;

    return {
      journal: path,
      status: journal.status,
      ...(journal.reason === undefined ? {} : { reason: journal.reason }),
      rewritten,
      removed: journal.removed ?? [],
      kept,
      ...(removalNote === undefined ? {} : { removalNote }),
      ...(warnings.length > 0 ? { warnings } : {}),
      untouched: plan.untouched,
      ...(aborted ? { aborted } : {}),
      ...(limit ? { limit } : {}),
      capped,
      tokens: journal.tokens,
    };
  } catch (err) {
    // As a unit run does: a crash leaves the written rewrites on disk, and the
    // journal says so instead of reading `running` forever.
    if (!closed) await note("aborted", err instanceof Error ? err.message : String(err)).catch(() => undefined);
    throw err;
  }

  /**
   * Brief 54's removal proof on the tree the rewrites left. Spans are resolved
   * again by name.
   */
  async function removeCases(): Promise<{ kept: KeptCase[]; note?: string }> {
    if (plan.remove.length === 0) {
      journal.removed = [];
      return { kept: [], note: "no case both catches nothing and covers nothing the rest of the suite reaches" };
    }
    const texts = await specTexts(repo, report);
    const now = await caseLines(repo, runner, new Set(plan.remove.map((c) => c.spec)));
    const remove: RemovalCandidate[] = [];
    for (const c of plan.remove) {
      const text = texts.get(c.spec);
      const span = text === undefined ? undefined : blockSpanAt(c.spec, text.split(/\r?\n/), lineNow(now, c));
      if (span) remove.push({ ...c, line: span.start, ...span });
    }
    if (remove.length === 0) {
      journal.removed = [];
      return { kept: [], note: "no removal candidate could be found again by name, so nothing was cut" };
    }
    const proof = await proveRemoval({ config, repo, log, runner, report, plan: { remove, repair: [], savedMs: 0 }, texts, abort: watch });
    const keptCases = proof.plan.kept ?? [];
    journal.kept = keptCases.map(keptEntryOf);
    if (proof.status !== "proven") {
      journal.removed = [];
      return { kept: keptCases, note: proof.reason };
    }
    journal.removed = proof.plan.remove.map((c) => ({ ...removalEntryOf(c), coverage: "superset" as const }));
    for (const spec of proof.specs) specHashes[spec] = (await specFileHash(repo.cwd, spec)) ?? null;
    await note();
    return { kept: keptCases };
  }
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** One line per decision, the journal path and the next step. What the CLI prints after the audit markdown. */
export function auditFixLines(summary: AuditFixSummary): string {
  const out: string[] = [];
  for (const warning of summary.warnings ?? []) out.push(`WARN ${warning}`);
  for (const e of summary.rewritten) {
    const at = `${e.spec}:${e.line} "${e.case}"`;
    if (e.status === "accepted") {
      const skipped = e.notJudgedAfter ? `, ${e.notJudgedAfter} not judged` : "";
      out.push(`rewritten ${at}: caught ${e.caughtBefore} of ${e.plantedBefore} -> ${e.caughtAfter ?? 0} of ${e.plantedAfter ?? 0}${skipped}, passes ${e.passes ?? 0} of ${e.passes ?? 0}`);
    } else if (e.status === "frozen") {
      out.push(`frozen ${at}: ${e.reason ?? "no verdict"} after ${plural(e.attempts, "round")}`);
    } else {
      out.push(`not rewritten ${at}: ${e.status}${e.reason ? `: ${e.reason.split("\n")[0]}` : ""}`);
    }
  }
  for (const r of summary.removed) {
    out.push(`removed ${r.spec}:${r.startLine} "${r.case}": caught 0 of ${r.rechecked ?? 0} on the re-check, no covered line lost`);
  }
  for (const k of summary.kept) {
    out.push(`kept after re-check ${k.candidate.spec}:${k.candidate.line} "${k.candidate.case}": ${k.reason.replace(/^kept: /, "")}`);
  }
  if (summary.removalNote) out.push(`no removal: ${summary.removalNote}`);
  if (summary.reason) out.push(summary.reason);
  out.push(`Journal: ${summary.journal}`);
  out.push(`Open the draft PR for these changes when you are ready: covergen pr --from ${summary.journal}`);
  return `${out.join("\n")}\n`;
}

/** Rewrites written plus cases removed, which decides the exit code. */
export function fixesMade(summary: AuditFixSummary): number {
  return summary.rewritten.filter((e) => e.status === "accepted").length + summary.removed.length;
}
