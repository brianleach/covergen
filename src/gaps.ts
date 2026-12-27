/**
 * covergen audit --gaps: the planted bugs no test in the suite catches.
 *
 * `audit` runs a planted bug against one case, which says whether that case
 * checks anything. It cannot say what the suite lets through, because another
 * case may catch the same bug. Here every bug that can be planted on a covered
 * source line is judged by the whole suite, and the ones it passes with are
 * listed. Line coverage cannot show them: each sits on a line some test runs.
 *
 * A source's own spec runs first because it is the cheapest run likely to fail,
 * and only a bug it misses costs a run of the whole suite. Nothing is listed on
 * the word of one spec.
 *
 * There is no cap on bugs per file: bugs are planted in line order, so a cap
 * would only ever look at the top of a file. The wall-clock ceiling is the
 * bound, and the report counts what it left out.
 *
 * A catch is a failing run, and a run can fail for reasons of its own. So after
 * each file the commands that failed on a bug are run again with nothing
 * planted, and a failure there throws that file's results out and ends the run:
 * a suite that broke halfway would otherwise read as one that catches everything.
 */

import { accessSync, constants, existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { holds, plant, watched, type AbortWatch } from "./abort.js";
import { stateDirFor, type Config } from "./config.js";
import { mutantCompiled, tailOf } from "./gate.js";
import { matchesSources } from "./git.js";
import { discardCoverageDir, readLcov } from "./lcov.js";
import { ceilingHit, type LimitKind, type RunLimits } from "./limits.js";
import { warnAlways, type Logger } from "./logger.js";
import { generateMutants } from "./mutate.js";
import { lineFingerprint, qualifiedMutantId } from "./replant.js";
import { getRunner } from "./runners/index.js";
import { scopeCoverage, summaryText } from "./scope.js";
import type { CoverageMap, CoverageSummary, RepoConfig, RunnerName, Runner, RunResult } from "./types.js";
import { rankByValue } from "./value.js";

/** One planted bug the whole suite passed with. */
export interface Gap {
  /** `path#<mutant id>`, the form `mutantsById` plants again. */
  id: string;
  path: string;
  line: number;
  /** What was changed, e.g. `relational: >= to <`. */
  description: string;
  /** The unmutated line, trimmed. */
  text: string;
  /** `lineFingerprint` of the unmutated line, so a later replant can tell it moved. */
  fingerprint: string;
}

export interface GapsReport {
  startedAt: string;
  endedAt: string;
  durationMs: number;
  repo: string;
  runner: RunnerName;
  /** Line coverage of the repo's sources, before anything was planted. */
  coverage: CoverageSummary;
  /** Source files with a covered line, and how many of them `--limit` left out. */
  files: number;
  filesSkipped: number;
  /** Bugs that compiled and were judged. */
  planted: number;
  caught: number;
  /** Bugs the compiler or parser rejected, which say nothing about the tests. */
  notCompiled: number;
  /** Bugs left without a result to trust, whatever stopped the run. */
  untried: number;
  ceilingHit?: LimitKind;
  aborted?: string;
  /** Sources nothing was planted in because they could not be read or written. */
  unusable: { path: string; reason: "unreadable" | "read-only" }[];
  /** A command that failed on a planted bug and then failed with nothing planted. The run stopped there. */
  unreliable?: { path: string; command: string; output: string };
  /** A source someone changed during the run. It was left as it is, and the run stopped there. */
  edited?: { path: string; planted?: string };
  /** Runner warnings in force for this run, when there were any. */
  warnings?: string[];
  /** What a reader has to know before trusting the lists above. */
  notes: string[];
  /** By path, then line. */
  gaps: Gap[];
}

export interface GapsArgs {
  config: Config;
  repo: RepoConfig;
  log: Logger;
  /** Source files to plant bugs in at most, highest value first. 0 takes every one. */
  limit: number;
  limits: RunLimits;
  /** Injected in tests so no toolchain is needed. */
  runner?: Runner;
  /** Injected in tests so no real signal is sent. */
  abort?: AbortWatch;
}

const NOTES = [
  "Some planted bugs change nothing a test could see, so an entry here is a place to look, not a failure.",
  "A bug counts as caught when a run fails without timing out. A timed-out run is left untried. A test that fails now and then can hide a missed bug, so with flaky tests this list can be too short. One that fails while nothing is planted ends the run as unreliable.",
];

/** Each source file's covered lines, the most valuable file first. */
async function coveredFiles(repo: RepoConfig, suite: CoverageMap): Promise<{ path: string; lines: number[] }[]> {
  const covered = new Map<string, number[]>();
  // The ranking scores lines with no hits. Here the covered lines are the ones
  // to score, so it is handed the map with hit and missed swapped.
  const swapped: CoverageMap = new Map();
  for (const file of suite.values()) {
    if (!matchesSources(repo, file.path)) continue;
    const lines = [...file.lines].filter(([, hits]) => hits > 0).map(([line]) => line);
    if (lines.length === 0) continue;
    covered.set(file.path, lines);
    swapped.set(file.path, { path: file.path, lines: new Map([...file.lines].map(([line, hits]) => [line, hits > 0 ? 0 : 1])) });
  }
  const ranked = await rankByValue({ repo, baseline: swapped, targets: [...covered.keys()] });
  return ranked.map(({ path }) => ({ path, lines: covered.get(path) ?? [] }));
}

const writable = (abs: string): boolean => {
  try {
    accessSync(abs, constants.W_OK);
    return true;
  } catch {
    return false;
  }
};

export async function runGaps(args: GapsArgs): Promise<GapsReport> {
  return watched(args.abort, (watch) => findGaps(args, watch));
}

async function findGaps(args: GapsArgs, watch: AbortWatch): Promise<GapsReport> {
  const { config, repo, log, limits } = args;
  const started = Date.now();
  const runner = args.runner ?? getRunner(repo.runner);
  await runner.preflight(repo);
  const warnings = (await runner.warnings?.(repo)) ?? [];
  for (const warning of warnings) warnAlways(log, { repo: repo.name }, warning);

  const run = (files: string[], coverage: boolean, timeoutMs: number): Promise<RunResult> => runner.run(repo, { files, coverage, timeoutMs });
  const report: GapsReport = {
    startedAt: new Date(started).toISOString(),
    endedAt: "",
    durationMs: 0,
    repo: repo.name,
    runner: repo.runner,
    coverage: { covered: 0, total: 0, pct: 0, files: 0 },
    files: 0,
    filesSkipped: 0,
    planted: 0,
    caught: 0,
    notCompiled: 0,
    untried: 0,
    unusable: [],
    notes: NOTES,
    ...(warnings.length > 0 ? { warnings } : {}),
    gaps: [],
  };
  const finish = (): GapsReport => {
    if (watch.aborted()) report.aborted = watch.signal();
    const ended = Date.now();
    return { ...report, endedAt: new Date(ended).toISOString(), durationMs: ended - started };
  };

  // A suite that already fails would look as if it caught every bug. This is the
  // command each bug is judged with: no coverage, so a repo's own coverage
  // threshold cannot fail it.
  const clean = await run([], false, config.gate.baseline_timeout_ms);
  if (watch.aborted()) return finish();
  if (!clean.ok) throw new Error(`audit --gaps needs a passing suite, and ${repo.name}'s fails with no bug planted:\n${tailOf(clean) ?? `exit ${clean.exitCode}`}`);
  const measured = await run([], true, config.gate.baseline_timeout_ms);
  if (!measured.lcovPath) throw new Error(`audit --gaps needs a suite coverage run for ${repo.name}, and the runner produced no lcov (exit ${measured.exitCode}).`);
  const suite = await readLcov(measured.lcovPath, { cwd: repo.cwd });
  await discardCoverageDir(measured.lcovPath);
  report.coverage = scopeCoverage(repo, suite).sources;

  // A timed-out run is left untried, so a run slower than the bug timeout even
  // with nothing planted has to be given longer.
  const patience = (unbroken: RunResult): number => Math.max(config.mutation.timeout_ms, 2 * unbroken.durationMs);
  const suitePatience = patience(clean);

  const all = await coveredFiles(repo, suite);
  const files = args.limit > 0 ? all.slice(0, args.limit) : all;
  report.files = all.length;
  report.filesSkipped = all.length - files.length;
  const stopped = (): boolean => {
    report.ceilingHit ??= ceilingHit(limits);
    return watch.aborted() || report.ceilingHit !== undefined || report.edited !== undefined || report.unreliable !== undefined;
  };

  for (const { path, lines } of files) {
    const abs = join(repo.cwd, path);
    const bytes = await readFile(abs).catch(() => undefined);
    if (bytes === undefined) {
      report.unusable.push({ path, reason: "unreadable" });
      continue;
    }
    // Any bytes survive a round trip through latin1, so a source that is not
    // UTF-8 is planted with nothing changed but the bug.
    const utf8 = bytes.toString("utf8");
    const encoding = Buffer.from(utf8).equals(bytes) ? "utf8" : "latin1";
    const original = bytes.toString(encoding);
    const bugs = generateMutants({ path, language: repo.language, source: original, lines, max: Number.MAX_SAFE_INTEGER });
    if (bugs.length === 0) continue;
    if (!writable(abs)) {
      report.unusable.push({ path, reason: "read-only" });
      continue;
    }
    if (stopped()) {
      report.untried += bugs.length;
      continue;
    }

    const spec = repo.specPath(path);
    const alone = existsSync(join(repo.cwd, spec)) ? await run([spec], false, config.gate.timeout_ms) : undefined;
    // A spec that fails on its own with nothing planted cannot be said to catch anything.
    const ownPatience = alone?.ok ? patience(alone) : undefined;
    log.info({ repo: repo.name, path, bugs: bugs.length }, "planting bugs");

    const originalLines = original.split("\n");
    // `mutantsById` fingerprints the line as UTF-8, whatever the file is in.
    const printLines = utf8.split("\n");
    let caught = 0;
    let notCompiled = 0;
    const failed = { own: false, suite: false };
    for (const bug of bugs) {
      if (stopped()) {
        report.untried += 1;
        continue;
      }
      if (!holds(abs, bytes)) {
        report.edited = { path };
        report.untried += 1;
        continue;
      }
      const planted = Buffer.from(bug.source, encoding);
      let verdict: RunResult | undefined;
      let own = false;
      const change = plant(watch, { path: abs, original: bytes, planted }, planted);
      try {
        if (ownPatience !== undefined) {
          verdict = await run([spec], false, ownPatience);
          own = !verdict.ok;
        }
        if (!own && !watch.aborted()) verdict = await run([], false, suitePatience);
      } finally {
        change.undo();
        if (!holds(abs, bytes)) {
          report.edited = { path, planted: `line ${bug.line}, ${bug.description}` };
          log.error({ path, bug: report.edited.planted }, "the source was edited while a bug was planted in it, so it was left as it is");
        }
      }
      // A signal or an edit changed the source while the tests ran, so their result is about neither version.
      if (verdict === undefined || watch.aborted() || report.edited) {
        report.untried += 1;
        continue;
      }
      // A timeout says nothing about the bug: leave it untried rather than caught.
      if (verdict.timedOut) {
        report.untried += 1;
        continue;
      }
      if (!verdict.ok) {
        // A suite that no longer parses reads as a bug that does not, so both are checked.
        failed[own ? "own" : "suite"] = true;
        if (mutantCompiled(verdict)) caught += 1;
        else notCompiled += 1;
        continue;
      }
      report.planted += 1;
      report.gaps.push({ id: qualifiedMutantId(path, bug.id), path, line: bug.line, description: bug.description, text: (originalLines[bug.line - 1] ?? "").trim(), fingerprint: lineFingerprint(printLines[bug.line - 1] ?? "") });
    }

    const checks: { command: string; files: string[]; timeoutMs: number }[] = [];
    if (failed.own && ownPatience !== undefined) checks.push({ command: spec, files: [spec], timeoutMs: ownPatience });
    if (failed.suite) checks.push({ command: "the whole suite", files: [], timeoutMs: suitePatience });
    for (const { command, files: only, timeoutMs } of checks) {
      if (watch.aborted() || report.edited || report.unreliable) break;
      const again = await run(only, false, timeoutMs);
      if (!again.ok && !watch.aborted()) report.unreliable = { path, command, output: tailOf(again) ?? `exit ${again.exitCode}` };
    }
    if (watch.aborted() || report.edited || report.unreliable) {
      report.untried += caught + notCompiled;
    } else {
      report.notCompiled += notCompiled;
      report.planted += caught;
      report.caught += caught;
    }
  }

  report.gaps.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);
  return finish();
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The report, led by whatever makes it wrong to trust, then by how many planted bugs nothing caught. */
export function gapsMarkdown(report: GapsReport): string {
  const { gaps, planted, unreliable, edited } = report;
  const out = ["# Planted bugs no test catches", ""];
  for (const warning of report.warnings ?? []) out.push(`WARNING: ${warning}`, "");
  const left = `${plural(report.untried, "bug")} not judged`;
  if (unreliable) {
    out.push(
      `UNRELIABLE. After the bugs in ${unreliable.path} were taken out again, ${unreliable.command} still failed, so a failing run stopped meaning anything about a bug. The bugs that failed there are not counted, and the run stopped there: ${left}. Make the tests pass again and run this once more.`,
      "",
      ...unreliable.output.split("\n").map((line) => `    ${line}`),
      "",
    );
  }
  if (edited) {
    const bug = edited.planted ? ` It may still hold the bug planted there: ${edited.planted}. Check that line.` : "";
    out.push(`STOPPED. ${edited.path} was changed by something else during the run, so it was left as it is.${bug} ${left}.`, "");
  }
  out.push(
    planted === 0
      ? "No planted bug was judged."
      : gaps.length === 0
        ? `The whole suite caught every one of ${plural(planted, "planted bug")}.`
        : `The whole suite missed ${gaps.length} of ${plural(planted, "planted bug")}, each on a line it already covers.`,
    "",
    `${report.repo} (${report.runner}). Source coverage: ${summaryText(report.coverage)}. ${edited ? "Every other source file was" : "Every source file was"} put back, and no test was changed.`,
    "",
  );
  if (report.aborted) out.push(`Stopped early by ${report.aborted}: ${left}.`, "");
  else if (report.ceilingHit) out.push(`Stopped early at the wall-clock ceiling: ${left}.`, "");
  else if (report.untried > 0 && !unreliable && !edited) out.push(`${left}.`, "");
  if (report.filesSkipped > 0) out.push(`${plural(report.filesSkipped, "source file")} of ${report.files} left out by --limit.`, "");
  if (report.unusable.length > 0) out.push(`Skipped, nothing planted: ${report.unusable.map((u) => `${u.path} (${u.reason})`).join(", ")}.`, "");
  if (report.notCompiled > 0) out.push(`${plural(report.notCompiled, "more bug")} did not compile and ${report.notCompiled === 1 ? "is" : "are"} not counted.`, "");
  // A list, not a table: a planted `||` would split a table cell.
  if (gaps.length > 0) out.push(...gaps.map((g) => `- ${g.path}:${g.line} ${g.description}, in: ${g.text}`), "");
  for (const note of report.notes) out.push(note, "");
  return out.join("\n");
}

/** Write `gaps.md` in the repo's state directory, and the JSON where asked. Returns the markdown's path. */
export async function writeGaps(config: Config, repo: RepoConfig, report: GapsReport, jsonPath: string | undefined): Promise<string> {
  const path = join(stateDirFor(config, repo), "gaps.md");
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, gapsMarkdown(report), "utf8");
  if (jsonPath !== undefined) {
    const abs = resolve(jsonPath);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  }
  return path;
}
