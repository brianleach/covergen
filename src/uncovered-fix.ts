/**
 * The first half of covergen audit --gaps --changed-since --fix: a test for each
 * changed line no test runs.
 *
 * The listing names the lines. Here the unit pipeline is run on those lines and
 * no others, so its own gate judges every reply: it has to build, pass k times,
 * run a changed line nothing ran before, lose none, and fail with a bug planted.
 * What this adds is the refusals that have to come before either half edits a
 * file, and an answer for every line of the list.
 */

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { provenOn } from "./branch-base.js";
import { stoppable, Stopped, watched, type AbortWatch } from "./abort.js";
import type { Config } from "./config.js";
import type { GapsReport, UncoveredLine } from "./gaps.js";
import { GapsFixRefused } from "./gaps-fix.js";
import { readJournal, sourceFileHash, specFileHash, writeJournal } from "./journal.js";
import type { RunLimits } from "./limits.js";
import type { Logger } from "./logger.js";
import { RunFailed, runPipeline, specForTarget, type PipelineArgs } from "./pipeline.js";
import { runCmd, type CmdExec } from "./pr.js";
import { dirtySpecs } from "./removal.js";
import { coverageRefusal, getRunner } from "./runners/index.js";
import type { Candidate, RepoConfig, Runner, RunSummary } from "./types.js";

/** What became of one changed line no test ran. */
export interface UncoveredOutcome {
  line: UncoveredLine;
  /** covered: an added test runs it. refused: a reply was judged and no kept test runs it. */
  status: "covered" | "refused" | "not_tried";
  /** The spec the test is in, for covered. */
  spec?: string;
  /** Why it was refused or not tried. */
  reason?: string;
}

export interface UncoveredFixArgs {
  config: Config;
  repo: RepoConfig;
  log: Logger;
  /** A `--changed-since` report. Its missed bugs are only read for the specs the second half will write. */
  report: GapsReport;
  apiKey?: string;
  limits: RunLimits;
  /** Places the generator is asked about at most. */
  maxFixes: number;
  abort?: AbortWatch;
  /** Backend for this run, over the config. Set by the demo, whose replies are replayed. */
  backend?: PipelineArgs["backend"];
  /** Injected in tests so no model is called. */
  wrapGenerator?: PipelineArgs["wrapGenerator"];
  /** Injected in tests so no toolchain is needed. */
  pipeline?: typeof runPipeline;
  runner?: Runner;
  /** Runs git, for the dirty check. */
  exec?: CmdExec;
}

export interface UncoveredFixSummary {
  /** One per listed line, in report order. */
  outcomes: UncoveredOutcome[];
  /** Specs a test was added to. */
  written: string[];
  /** Tests kept. */
  tests: number;
  /** Set when the kept tests passed alone and failed together, so every one was taken out again. */
  reverted?: string;
  /** The run journal. Absent when no line was listed, and nothing ran, or when it could not be written. */
  journal?: string;
}

const firstLine = (text: string): string => text.split("\n")[0] ?? "";

/** What the run's own candidates and notes say about one line. */
function outcomeOf(line: UncoveredLine, summary: RunSummary, reverted: boolean): UncoveredOutcome {
  const runs = (c: Candidate): boolean => c.segment.path === line.path && (c.delta?.newlyCovered.includes(line.line) ?? false);
  const kept = summary.accepted.find(runs);
  if (kept && reverted) return { line, status: "refused", reason: "its test passed alone and not together with the others, so it was taken out again" };
  if (kept) return { line, status: "covered", spec: kept.specPath };
  // The last reply judged for the place is the one that says where it stands.
  const judged = summary.candidates.filter((c) => c.segment.path === line.path && c.segment.uncoveredLines.includes(line.line)).at(-1);
  if (judged) {
    const reason = judged.status === "accepted" ? `the test kept for lines ${judged.segment.startLine}-${judged.segment.endLine} does not run it` : firstLine(judged.lastError ?? judged.status);
    return { line, status: "refused", reason };
  }
  const left = summary.left?.find((l) => l.path === line.path && l.lines.includes(line.line));
  const stopped = summary.aborted
    ? `stopped by ${summary.aborted}`
    : summary.limitHit
      ? `the run-wide ${summary.limitHit === "tokens" ? "token" : "time"} ceiling was reached`
      : "no reply was judged for it";
  return { line, status: "not_tried", reason: left?.reason ?? stopped };
}

/**
 * What only this half knows, written into the pipeline's journal, so that a pull
 * request can be built from a journal alone: what became of every line, the
 * branch, and how many missed bugs come next. The specs are hashed over raw
 * bytes, as the second half does, and one edited since its test was kept gets no hash.
 */
async function complete(repo: RepoConfig, path: string, branch: string | undefined, outcomes: UncoveredOutcome[], gapsListed: number): Promise<void> {
  const journal = await readJournal(path);
  const specHashes: Record<string, string | null> = {};
  for (const { spec, specHash } of journal.accepted) {
    const kept = specHash === (await specFileHash(repo.cwd, spec));
    specHashes[spec] = kept ? ((await sourceFileHash(repo.cwd, spec)) ?? null) : null;
  }
  await writeJournal(path, {
    ...journal,
    ...(branch === undefined ? {} : { branch }),
    lineOutcomes: outcomes.map(({ line, status, reason }) => ({ path: line.path, line: line.line, status, ...(reason === undefined ? {} : { reason }) })),
    gapsListed,
    specHashes,
    specHashKind: "raw",
  });
}

export async function runUncoveredFix(args: UncoveredFixArgs): Promise<UncoveredFixSummary> {
  return watched(args.abort, async (watch) => {
    const { config, repo, log, report, limits } = args;
    const listed = report.uncovered ?? [];
    const exec = args.exec ?? runCmd;
    const refusal = await coverageRefusal(stoppable(args.runner ?? getRunner(repo.runner), watch), repo);
    if (refusal !== undefined) throw new GapsFixRefused(refusal);

    const wanted = new Map<string, number[]>();
    for (const { path, line } of listed) wanted.set(path, [...(wanted.get(path) ?? []), line]);
    const specs = new Set(report.gaps.map((gap) => repo.specPath(gap.path)));
    for (const path of wanted.keys()) specs.add((await specForTarget(repo, path, (rel) => existsSync(resolve(repo.cwd, rel)))).spec);
    // Both halves' specs, before either writes: after the first half every edit looks the same.
    const dirty = await dirtySpecs(repo, [...specs], exec);
    if (dirty.length > 0) throw new GapsFixRefused(`uncommitted changes on ${dirty.join(", ")}: commit or stash them and run the audit again`);
    if (listed.length === 0) return { outcomes: [], written: [], tests: 0 };

    const { branch, baseSha } = await provenOn(repo.root, exec);
    let summary: RunSummary;
    let reverted: string | undefined;
    try {
      summary = await (args.pipeline ?? runPipeline)({
        config,
        repo,
        targets: [...wanted.keys()],
        dryRun: false,
        log,
        apiKey: args.apiKey,
        ...(baseSha === undefined ? {} : { baseSha }),
        limits,
        abort: watch,
        ...(args.backend ? { backend: args.backend } : {}),
        ...(args.wrapGenerator ? { wrapGenerator: args.wrapGenerator } : {}),
        changed: { since: report.changedSince ?? "", lines: wanted, maxSegments: args.maxFixes },
      });
    } catch (err) {
      if (err instanceof Stopped) throw err;
      if (!(err instanceof RunFailed)) {
        // These specs were clean when the run began, so an edit on one is a test it kept before it broke.
        const kept = await dirtySpecs(repo, [...specs], exec).catch(() => []);
        if (kept.length === 0) throw err;
        const why = err instanceof Error ? err.message : String(err);
        throw new Error(`${why}\nThe tests kept before that are in the checkout, in ${kept.join(", ")}. Commit them, then run the same command again for the rest.`, { cause: err });
      }
      summary = err.summary;
      reverted = err.message;
    }
    const kept = reverted === undefined ? summary.accepted : [];
    const outcomes = listed.map((line) => outcomeOf(line, summary, reverted !== undefined));
    let journal = summary.journal;
    if (journal !== undefined) {
      try {
        await complete(repo, journal, branch, outcomes, report.gaps.length);
      } catch (err) {
        // The tests are in the checkout all the same. Only a pull request needs the journal.
        log.warn({ journal, err: String(err) }, "could not write the line outcomes into the run journal, so no pull request can be opened from it");
        journal = undefined;
      }
    }
    return {
      outcomes,
      written: [...new Set(kept.map((c) => c.specPath))],
      tests: kept.length,
      ...(reverted === undefined ? {} : { reverted }),
      ...(journal === undefined ? {} : { journal }),
    };
  });
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** One line per changed line and a closing count. Empty when none was listed. */
export function uncoveredFixLines(summary: UncoveredFixSummary): string {
  if (summary.outcomes.length === 0) return "";
  const out = ["Changed lines no test ran:"];
  for (const { line, status, spec, reason } of summary.outcomes) {
    const at = `${line.path}:${line.line}`;
    if (status === "covered") out.push(`now run ${at}: by a new test in ${spec}`);
    else out.push(`${status === "refused" ? "still not run" : "not tried"} ${at}: ${reason}`);
  }
  const count = (status: UncoveredOutcome["status"]): number => summary.outcomes.filter((o) => o.status === status).length;
  out.push(`${plural(summary.tests, "test")} added. ${count("covered")} of ${plural(summary.outcomes.length, "line")} now run, ${count("refused")} still not run, ${count("not_tried")} not tried.`);
  if (summary.reverted !== undefined) {
    out.push("The new tests passed alone and failed together, so every one was taken out and the missed bugs were not asked about:", ...summary.reverted.split("\n").map((text) => `    ${text}`));
  }
  if (summary.written.length > 0) out.push(`Changed in the checkout, nothing committed: ${summary.written.join(", ")}`);
  if (summary.journal !== undefined) out.push(`Journal: ${summary.journal}`);
  return `${out.join("\n")}\n\n`;
}
