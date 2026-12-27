/**
 * The rewrite gate: decide whether a replacement for one weak existing case is
 * strictly better than the case it replaces.
 *
 * The unit gate cannot judge this. It appends a block rather than replacing one,
 * it rejects anything that covers no new line, and it plants bugs only on the
 * lines a candidate newly covered. A rewrite covers lines the suite already
 * covers, so under that gate every rewrite would stop at no_coverage_gain. What
 * a rewrite has to prove is different, and this gate checks exactly that,
 * stopping at the first failure:
 *
 *  - it breaks no rule in the registry
 *  - it is the same case: one case, at the replaced span, under the same name,
 *    because the name is the filter every later run selects it by
 *  - it passes k times alone, and the rest of its spec file still passes
 *  - it covers every line the original covered
 *  - the repo's validate commands still pass with it in place
 *  - it still catches every planted bug the original caught, replanted by the
 *    id the audit recorded, and catches strictly more bugs overall while
 *    clearing the same thresholds a generated test clears
 *
 * The span of the original case is resolved again by name from the spec file
 * at call time, never taken from the report, since the file may have changed.
 * The spec file and every source file are restored byte for byte, sources before
 * the spec, whatever the outcome, a thrown runner error and a signal included.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { plant, snapshot, type AbortWatch } from "./abort.js";
import { sortedKeys, sourceLines, type AuditedCase } from "./audit.js";
import { classifyFailure, MUTANT_ATTEMPT_FACTOR, mutantCompiled, mutationShortfall, tailOf } from "./gate.js";
import { discardCoverageDir, readLcov } from "./lcov.js";
import { generateMutants } from "./mutate.js";
import { mutantsById, qualifiedMutantId, type ReplantedMutant } from "./replant.js";
import { ruleViolations, verdictFor, type RuleStatus } from "./rules.js";
import { runCommand } from "./runners/exec.js";
import { blockSpanAt } from "./segments.js";
import type { GateOptions, MutationSummary, RepoConfig, RunResult, Runner } from "./types.js";

/** Where one rewrite stands. Kept apart from GateResult so the unit gate's types do not change. */
export type RewriteStatus =
  | "accepted"
  | RuleStatus
  | "build_failed"
  | "test_failed"
  | "flaky"
  | "case_renamed"
  | "spec_broken"
  | "coverage_lost"
  | "kills_lost"
  | "weak_assertions"
  | "not_judged"
  | "source_moved";

export interface RewriteMutation extends MutationSummary {
  /** Bugs the audit planted, found again by id and run against the rewrite. */
  replanted: number;
  /** Every bug the rewrite failed on, replanted and fresh, as `path#<mutant id>`. */
  caughtIds: string[];
  /** Every bug that compiled and that the rewrite still passed with. */
  survivorIds: string[];
}

export interface RewriteGateResult {
  status: RewriteStatus;
  runs: RunResult[];
  /** Source lines the rewritten case covers, as sorted `path:line` keys. Empty until measured. */
  covered: string[];
  mutation?: RewriteMutation;
  error?: string;
}

/** The spot-check bounds, the same settings the unit gate reads from `mutation:`. */
export interface RewriteMutationOptions {
  /** Fresh bugs that may compile beyond the replanted set. */
  maxMutants: number;
  minKilled: number;
  minKilledRatio: number;
  timeoutMs: number;
}

export interface RewriteArgs {
  repo: RepoConfig;
  runner: Runner;
  /** The audited case to replace, with the evidence the audit recorded for it. */
  target: AuditedCase;
  /** The replacement case, the whole `it(...)` or `func TestX` block. */
  code: string;
  opts: GateOptions;
  mutation: RewriteMutationOptions;
  /** Puts the spec and the sources back on a signal, and ends the gate with `Stopped`. */
  abort: AbortWatch;
  /** Injected in tests. Runs repo.validate commands. */
  exec?: typeof runCommand;
}

const leadingSpace = (line: string): string => /^[ \t]*/.exec(line)?.[0] ?? "";

/** The replacement's lines with its own common indent removed and blank lines trimmed at both ends. */
function dedent(code: string): string[] {
  const lines = code.split(/\r?\n/).map((l) => l.replace(/\s+$/, ""));
  while (lines.length > 0 && lines[0] === "") lines.shift();
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const indents = lines.filter((l) => l.length > 0).map((l) => leadingSpace(l).length);
  const cut = indents.length === 0 ? 0 : Math.min(...indents);
  return lines.map((l) => l.slice(cut));
}

/**
 * The text with lines `span.start` to `span.end` (1-based, inclusive) replaced by
 * `code`, re-indented to `indent`. The file's line ending is kept, CRLF included,
 * and nothing outside the span changes.
 */
export function replaceCase(text: string, span: { start: number; end: number }, code: string, indent: string): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const body = dedent(code).map((l) => (l.length === 0 ? l : `${indent}${l}`));
  return [...lines.slice(0, span.start - 1), ...body, ...lines.slice(span.end)].join(eol);
}

/** How many lines `replaceCase` puts in place of the span. */
const replacedLineCount = (code: string): number => dedent(code).length;

/** Covered keys grouped by file, lines ascending. */
function linesByFile(keys: Iterable<string>): Map<string, number[]> {
  const out = new Map<string, number[]>();
  for (const key of keys) {
    const at = key.lastIndexOf(":");
    const path = key.slice(0, at);
    out.set(path, [...(out.get(path) ?? []), Number(key.slice(at + 1))]);
  }
  for (const lines of out.values()) lines.sort((a, b) => a - b);
  return new Map([...out].sort(([a], [b]) => a.localeCompare(b)));
}

export async function evaluateRewrite(args: RewriteArgs): Promise<RewriteGateResult> {
  const { repo, runner, target, code, opts, mutation, abort } = args;
  const exec = args.exec ?? runCommand;
  const runs: RunResult[] = [];
  let covered: string[] = [];

  // 1. Rules, the same two calls the pipeline makes before every gate call.
  const violations = ruleViolations(code, repo.runner, repo.disableRules);
  const verdict = verdictFor(violations);
  if (verdict) return { status: verdict, runs, covered, error: violations.map((v) => `${v.id}: ${v.message}`).join("; ") };

  if (!runner.listCases) {
    throw new Error(`the ${runner.name} runner cannot name a single case, so no case of it can be rewritten`);
  }

  // 2. Find the original case again by name, in the file as it is now.
  const absSpec = join(repo.cwd, target.spec);
  const spec = snapshot(absSpec);
  if (spec.original === undefined) throw new Error(`${target.spec} is gone, so no case of it can be rewritten`);
  const text = spec.original.toString("utf8");
  const lines = text.split(/\r?\n/);
  const named = (await runner.listCases(repo, target.spec)).filter((c) => c.name === target.case);
  if (named.length !== 1) {
    return {
      status: "source_moved",
      runs,
      covered,
      error: `${target.spec} has ${named.length} cases named "${target.case}", not one; re-run the audit`,
    };
  }
  const opening = named[0]?.line ?? 0;
  const span = blockSpanAt(target.spec, lines, opening);
  if (!span) throw new Error(`cannot bound the case "${target.case}" at ${target.spec}:${opening}, so it cannot be rewritten`);

  const replaced = plant(abort, spec, replaceCase(text, span, code, leadingSpace(lines[span.start - 1] ?? "")));
  try {
    // 3. Shape: one case at the replaced span, under the original's name.
    const newEnd = span.start + replacedLineCount(code) - 1;
    const inSpan = (await runner.listCases(repo, target.spec)).filter((c) => c.line >= span.start && c.line <= newEnd);
    if (inSpan.length !== 1 || inSpan[0]?.name !== target.case) {
      const found = inSpan.map((c) => `"${c.name}"`).join(", ") || "no case";
      return {
        status: "case_renamed",
        runs,
        covered,
        error: `the replacement must be one case named "${target.case}", found ${found}`,
      };
    }

    // 4. The runner's own check on the written file (gofmt for Go).
    const specIssue = await runner.checkSpec?.(repo, target.spec);
    if (specIssue) return { status: "build_failed", runs, covered, error: specIssue };

    // 5. k runs of the case alone, the first with coverage.
    const caseRun = (coverage: boolean, timeoutMs: number) =>
      runner.run(repo, { files: [target.spec], coverage, timeoutMs, gate: true, caseFilter: target.case });
    const first = await caseRun(true, opts.timeoutMs);
    runs.push(first);
    if (!first.ok) return { status: classifyFailure(`${first.stderr}\n${first.stdout}`), runs, covered, error: tailOf(first) };
    let caseKeys = new Set<string>();
    if (first.lcovPath) {
      const map = await readLcov(first.lcovPath, { cwd: repo.cwd });
      await discardCoverageDir(first.lcovPath);
      caseKeys = sourceLines(repo, map);
    }
    covered = sortedKeys(caseKeys);
    for (let i = 1; i < opts.k; i += 1) {
      const repeat = await caseRun(false, opts.timeoutMs);
      runs.push(repeat);
      if (!repeat.ok) {
        return { status: "flaky", runs, covered, error: tailOf(repeat) ?? `passed once then failed on run ${i + 1} of ${opts.k}` };
      }
    }

    // 6. The whole spec file, no filter: a replacement that breaks a sibling is not a fix.
    const whole = await runner.run(repo, { files: [target.spec], coverage: false, timeoutMs: opts.timeoutMs, gate: true });
    runs.push(whole);
    if (!whole.ok) {
      return { status: "spec_broken", runs, covered, error: tailOf(whole) ?? `${target.spec} failed with the rewrite in place` };
    }

    // 7. Every line the original covered.
    const missing = sortedKeys((target.covered ?? []).filter((k) => !caseKeys.has(k)));
    if (missing.length > 0) {
      const why = first.lcovPath ? "" : " (the runner produced no lcov file)";
      return { status: "coverage_lost", runs, covered, error: `no longer covers ${missing.join(", ")}${why}` };
    }

    // 8. Repo validation with the rewrite in place.
    for (const cmd of repo.validate ?? []) {
      const full = [...(repo.commandPrefix ?? []), ...cmd];
      const res = await exec(full, { cwd: repo.cwd, timeoutMs: opts.timeoutMs });
      const asRun: RunResult = { ok: res.exitCode === 0, ...res };
      runs.push(asRun);
      if (res.exitCode !== 0) {
        return {
          status: "build_failed",
          runs,
          covered,
          error: `validation command failed (${cmd.join(" ")}):\n${tailOf(asRun) ?? "no output"}`,
        };
      }
    }

    // 9. Replant what the audit planted. An id that no longer reproduces, or
    // whose line no longer fingerprints the same, means the evidence is stale:
    // the case is skipped and the audit should run again.
    const replanted = await mutantsById(repo, target.plantedIds ?? [], target.plantedLines);
    if (replanted.moved.length > 0) {
      return {
        status: "source_moved",
        runs,
        covered,
        error: `planted bugs no longer reproduce: ${replanted.moved.join(", ")}; re-run the audit`,
      };
    }

    // Top up with fresh bugs on the lines the rewrite reaches beyond the original.
    const known = new Set(replanted.mutants.map((m) => m.id));
    const before = new Set(target.covered ?? []);
    const fresh: ReplantedMutant[] = [];
    for (const [path, extra] of linesByFile([...caseKeys].filter((k) => !before.has(k)))) {
      if (fresh.length >= mutation.maxMutants * MUTANT_ATTEMPT_FACTOR) break;
      const source = await readFile(join(repo.cwd, path), "utf8").catch(() => undefined);
      if (source === undefined) continue;
      const max = mutation.maxMutants * MUTANT_ATTEMPT_FACTOR - fresh.length;
      for (const mutant of generateMutants({ path, language: repo.language, source, lines: extra, max })) {
        const id = qualifiedMutantId(path, mutant.id);
        if (!known.has(id)) fresh.push({ id, path, mutant });
      }
    }

    let tried = 0;
    let freshTried = 0;
    let notJudged = 0;
    const notJudgedIds = new Set<string>();
    const caughtIds: string[] = [];
    const survivors: MutationSummary["survivors"] = [];
    const compiles = async (bug: ReplantedMutant): Promise<boolean> => {
      const planted = plant(abort, snapshot(join(repo.cwd, bug.path)), bug.mutant.source);
      try {
        const run = await caseRun(false, mutation.timeoutMs);
        runs.push(run);
        // A timeout says nothing about the test; it is neither a catch nor a survivor.
        if (run.timedOut) {
          notJudged += 1;
          notJudgedIds.add(bug.id);
          return false;
        }
        if (!mutantCompiled(run)) return false;
        tried += 1;
        if (run.ok) survivors.push({ id: bug.id, line: bug.mutant.line, description: bug.mutant.description });
        else caughtIds.push(bug.id);
        return true;
      } finally {
        planted.undo();
      }
    };
    for (const bug of replanted.mutants) await compiles(bug);
    for (const bug of fresh) {
      if (freshTried >= mutation.maxMutants) break;
      if (await compiles(bug)) freshTried += 1;
    }

    // 10. Judge the whole set.
    const summary: RewriteMutation = {
      tried,
      killed: caughtIds.length,
      survivors,
      ...(notJudged > 0 ? { notJudged } : {}),
      replanted: replanted.mutants.length,
      caughtIds,
      survivorIds: survivors.map((s) => s.id),
    };
    const lost = (target.caughtIds ?? []).filter((id) => !caughtIds.includes(id) && !notJudgedIds.has(id));
    if (lost.length > 0) {
      return { status: "kills_lost", runs, covered, mutation: summary, error: `no longer catches ${lost.join(", ")}` };
    }
    // A replanted bug the original caught, or every bug in the set, timed out:
    // the rewrite was not judged, so the original stays and nothing is repaired.
    const timedOutReplanted = (target.caughtIds ?? []).some((id) => notJudgedIds.has(id));
    if (notJudged > 0 && (tried === 0 || timedOutReplanted)) {
      return {
        status: "not_judged",
        runs,
        covered,
        mutation: summary,
        error: `${notJudged} planted ${notJudged === 1 ? "run" : "runs"} timed out and ${notJudged === 1 ? "was" : "were"} not judged`,
      };
    }
    const list = survivors.map((s) => `${s.id} line ${s.line}: ${s.description}`).join("\n");
    const skipped = notJudged > 0 ? `\n${notJudged} planted ${notJudged === 1 ? "run" : "runs"} timed out and ${notJudged === 1 ? "was" : "were"} not judged.` : "";
    const shortfall = mutationShortfall(summary, mutation.minKilled, mutation.minKilledRatio, repo.allowNoMutants);
    if (shortfall) {
      const tail = tried === 0 ? "" : `. The rewrite still passed with these bugs planted:\n${list}`;
      return { status: "weak_assertions", runs, covered, mutation: summary, error: `${shortfall}${tail}${skipped}` };
    }
    if (summary.killed <= target.caught) {
      return {
        status: "weak_assertions",
        runs,
        covered,
        mutation: summary,
        error:
          `caught ${summary.killed} planted bugs, the original caught ${target.caught}; a rewrite has to catch more` +
          (list ? `. The rewrite still passed with these bugs planted:\n${list}` : "") +
          skipped,
      };
    }
    return { status: "accepted", runs, covered, mutation: summary };
  } finally {
    replaced.undo();
  }
}
