/**
 * The gap gate: decide whether one added test case catches a planted bug that
 * the whole suite let through.
 *
 * Neither other gate can judge this. The unit gate rejects a test that covers
 * no new line, and a missed bug sits on a line some test already runs. The
 * rewrite gate judges a case that exists, found again by name. Here a case is
 * added, and what it has to prove is one thing: it passes on the code as it is
 * and fails with the named bug planted. A new covered line is never asked for.
 * Stopping at the first failure:
 *
 *  - it breaks no rule in the registry
 *  - it adds exactly one case, under a name no other case in the file has, and
 *    every case that was there keeps its name, all by the runner's own lister
 *  - the reply names no focus or skip spelling, read as text, and adds nothing
 *    outside its one case: no import, hook, call at the top of the file or
 *    block around the case. Code outside the case runs under every name
 *    filter, so the coverage check further down would count it for each
 *    existing case and could not see them silenced
 *  - the runner's check on the written file and the repo's validate commands pass
 *  - the new case passes k times alone
 *  - the new case fails with the bug planted, and not because nothing compiled
 *  - no name filter mixes the new case up with an old one: its name neither
 *    contains nor is contained in an existing name, as text or as a pattern,
 *    and with the bug planted each existing name still selects a passing run
 *  - every case the file already had still covers, run alone by name, what it
 *    covered without the new case, and still passes. This is what refuses a
 *    reply that focuses the file on itself under a spelling the list above
 *    does not know. It proves nothing about a case that covers no source line
 *    when run alone
 *  - the whole suite passes with the case in place, and covers every source
 *    line it covered before
 *
 * The spec file and the source are restored byte for byte, the source before
 * the spec, whatever the outcome, a thrown runner error and a signal included.
 * Writing an accepted case is the caller's job.
 */

import { join } from "node:path";
import { holds, plant, snapshot, type AbortWatch } from "./abort.js";
import { sortedKeys, sourceLines } from "./audit.js";
import { classifyFailure, mutantCompiled, spliceBlock, tailOf } from "./gate.js";
import { discardCoverageDir, readLcov } from "./lcov.js";
import type { ReplantedMutant } from "./replant.js";
import { isRuby, ruleViolations, verdictFor, type RuleStatus } from "./rules.js";
import { runCommand } from "./runners/exec.js";
import { blockSpanAt } from "./segments.js";
import type { GateOptions, RepoConfig, RunResult, Runner, RunnerName, TestCase } from "./types.js";

/** Where one added case stands. */
export type GapGateStatus =
  | "accepted"
  | RuleStatus
  | "not_one_case"
  | "focused_or_skipped"
  | "outside_case"
  | "build_failed"
  | "test_failed"
  | "flaky"
  | "bug_missed"
  | "bug_not_compiled"
  | "not_judged"
  /** Set by the run, not by the gate: the bug could not be planted again for this reply. */
  | "source_moved"
  | "cases_silenced"
  | "suite_broken"
  | "coverage_lost";

export interface GapGateResult {
  status: GapGateStatus;
  runs: RunResult[];
  /** The added case's name, once the lister has found it. */
  caseName?: string;
  /** Every source line the suite covers with the case in place, as `path:line` keys. Set when accepted. */
  suiteLines?: Set<string>;
  error?: string;
}

export interface GapGateArgs {
  repo: RepoConfig;
  runner: Runner;
  /** The spec file the case is added to, relative to repo.cwd. It has to exist. */
  spec: string;
  /** The block to append: one test case. */
  code: string;
  /** The bug the case has to catch, planted again from the source as it is now. */
  bug: ReplantedMutant;
  /** Every source line the suite covers without the case, as `path:line` keys. */
  suiteBefore: ReadonlySet<string>;
  opts: GateOptions;
  /** How long the case may run with the bug planted. */
  bugTimeoutMs: number;
  /** How long the whole suite may run. */
  suiteTimeoutMs: number;
  /** Puts the spec and the source back on a signal, and ends the gate with `Stopped`. */
  abort: AbortWatch;
  /** Takes what a person saved in the spec with the case in it, when the case cannot be taken out of it. */
  aside: (saved: Buffer) => void;
  /** Injected in tests. Runs repo.validate commands. */
  exec?: typeof runCommand;
}

/** How many cases carry each name. */
function nameCounts(cases: readonly TestCase[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const c of cases) out.set(c.name, (out.get(c.name) ?? 0) + 1);
  return out;
}

/** True when a runner asked for `filter` would also run a case named `name`: filters match part of a name, and some read the filter as a pattern. */
function selects(filter: string, name: string): boolean {
  if (name.includes(filter)) return true;
  try {
    return new RegExp(filter).test(name);
  } catch {
    return false;
  }
}

/**
 * The one case the file gained, or why it is not one: a count that did not go
 * up by exactly one, an existing case that lost its name, or a new name the
 * name filter could not tell apart from an existing one, because one of the
 * two is the other, contains it, or matches it as a pattern.
 */
export function addedCase(before: readonly TestCase[], after: readonly TestCase[]): { name: string } | { error: string } {
  if (after.length !== before.length + 1) {
    const n = after.length - before.length;
    return { error: `the reply has to add exactly one test case, and the file gained ${n}` };
  }
  const had = nameCounts(before);
  const has = nameCounts(after);
  const renamed = [...had].filter(([name, count]) => (has.get(name) ?? 0) < count).map(([name]) => `"${name}"`);
  if (renamed.length > 0) return { error: `an existing case no longer has its name: ${renamed.join(", ")}` };
  const gained = [...has].filter(([name, count]) => count > (had.get(name) ?? 0)).map(([name]) => name);
  const name = gained[0] as string;
  if ((has.get(name) ?? 0) > 1) return { error: `the added case is named "${name}", which another case in the file already is` };
  const clash = before.find((c) => selects(c.name, name) || selects(name, c.name));
  if (clash) {
    return { error: `the added case is named "${name}", which a name filter cannot tell apart from the existing case "${clash.name}": one name contains or matches the other` };
  }
  return { name };
}

/**
 * Spellings that decide which tests run, each anchored on the thing it is
 * spelled on so a field named `skip` or `only` in the code under test is not
 * one. The rules registry refuses most skips already, unless a repo turned
 * that rule off; nothing there refuses a focus. A list cannot be complete,
 * which is why the measured check on the existing cases stays behind it.
 */
const FOCUS_OR_SKIP: readonly RegExp[] = [
  // it.only, test.skip, describe.concurrent.only, it.skipIf(...), test.todo, test.fails
  /\b(?:it|test|describe|suite|context|specify|bench)\s*(?:\.\s*\w+\s*)*\.\s*(?:only|skip|skipIf|runIf|todo|todoIf|fails|failing)\b/,
  // it["only"]
  /\b(?:it|test|describe|suite|context|specify|bench)\s*(?:\.\s*\w+\s*)*\[\s*["'`](?:only|skip|skipIf|runIf|todo|todoIf|fails|failing)["'`]\s*\]/,
  // fit(, xdescribe(, and the Ruby forms without a bracket
  /\b(?:fit|fdescribe|fcontext|fspecify|ftest|xit|xdescribe|xcontext|xspecify|xtest)\s*[("'`]/,
  // pytest.skip, pytest.mark.skipif, unittest.skip, pytest.importorskip, mark.xfail
  /\b(?:pytest|unittest|mark)\s*\.\s*(?:\w+\s*\.\s*)*(?:skip\w*|xfail|importorskip|expectedFailure)\b/,
  // t.skip( or t.todo( inside a case. Go's t.Skip is left alone: the rules ask for it as a platform guard, and a case that skips itself cannot fail with the bug planted
  /\bt\s*\.\s*(?:skip|todo)\s*\(/,
  // #[ignore]
  /#\[\s*ignore\b/,
];

/** Ruby only, where a bare word is a call and a symbol is metadata: skip, pending, focus: true, :focus. */
const RUBY_FOCUS_OR_SKIP: readonly RegExp[] = [/^\s*(?:skip|pending)\b/m, /(?:\bfocus:\s*true\b|\bskip:|\bpending:|[\s,(]:(?:focus|skip|pending)\b)/];

/** The first focus or skip spelling in a reply, as written, or undefined when it has none. */
export function focusOrSkip(code: string, runner: RunnerName): string | undefined {
  for (const pattern of isRuby(runner) ? [...FOCUS_OR_SKIP, ...RUBY_FOCUS_OR_SKIP] : FOCUS_OR_SKIP) {
    const hit = pattern.exec(code);
    if (hit) return hit[0].trim();
  }
  return undefined;
}

const nonBlank = (text: string): string[] => text.split(/\r?\n/).filter((line) => line.trim().length > 0);

/**
 * Why the spliced file holds more than the original plus the one added case,
 * or undefined when that is all it holds. The case is bounded where the lister
 * found it, and every other line that is not blank has to be a line of the
 * original, in order.
 */
export function outsideCase(spec: string, original: string, withCase: string, line: number): string | undefined {
  const lines = withCase.split(/\r?\n/);
  const span = blockSpanAt(spec, lines, line);
  if (!span) return "the added case could not be bounded as one block, so nothing shows the reply is only that case. Write it as one block that opens on its own line";
  const rest = nonBlank([...lines.slice(0, span.start - 1), ...lines.slice(span.end)].join("\n"));
  const was = nonBlank(original);
  const at = rest.findIndex((text, i) => text !== was[i]);
  // The original is in there whole, so a difference is a line the reply brought.
  if (at === -1) return undefined;
  const extra = rest.length - was.length;
  const shown = at === -1 ? "" : `, the first being \`${(rest[at] ?? "").trim().slice(0, 80)}\``;
  return `${extra === 1 ? "1 line of the reply is" : `${extra > 1 ? `${extra} lines` : "lines"} of the reply are`} not part of the case${shown}`;
}

export async function evaluateAddedCase(args: GapGateArgs): Promise<GapGateResult> {
  const { repo, runner, spec, code, bug, opts, abort } = args;
  const exec = args.exec ?? runCommand;
  const runs: RunResult[] = [];

  // 1. Rules, the same two calls the pipeline makes before every gate call.
  const violations = ruleViolations(code, repo.runner, repo.disableRules);
  const verdict = verdictFor(violations);
  if (verdict) return { status: verdict, runs, error: violations.map((v) => `${v.id}: ${v.message}`).join("; ") };

  if (!runner.listCases) throw new Error(`the ${runner.name} runner cannot name a single case, so no case can be added and judged alone`);
  const found = snapshot(join(repo.cwd, spec));
  if (found.original === undefined) throw new Error(`${spec} does not exist, so no case can be added to it`);

  const before = await runner.listCases(repo, spec);
  const original = found.original;
  const withCase = spliceBlock(original.toString("utf8"), code, repo.runner);
  let saved = false;
  const aside = (content: Buffer): void => {
    args.aside(content);
    saved = true;
  };
  const file = { ...found, spliced: { content: withCase, aside } };
  /** A person saved the spec. Putting the case back in would write over what it holds now. */
  const edited = (): boolean => saved || !holds(file.path, original);
  const stop = (): GapGateResult => ({ status: "not_judged", runs, error: `${spec} was edited while the case was being judged` });
  /** What each case the file already had covers and whether it passes, run alone by name. */
  const existing = [...new Set(before.map((c) => c.name))];
  const measureExisting = async (): Promise<Map<string, { ok: boolean; timedOut: boolean; lines: Set<string>; tail?: string }>> => {
    const out = new Map<string, { ok: boolean; timedOut: boolean; lines: Set<string>; tail?: string }>();
    for (const name of existing) {
      const run = await runner.run(repo, { files: [spec], coverage: true, timeoutMs: opts.timeoutMs, gate: true, caseFilter: name });
      runs.push(run);
      let lines = new Set<string>();
      if (run.lcovPath) {
        lines = sourceLines(repo, await readLcov(run.lcovPath, { cwd: repo.cwd }));
        await discardCoverageDir(run.lcovPath);
      }
      out.set(name, { ok: run.ok, timedOut: run.timedOut === true, lines, tail: tailOf(run) });
    }
    return out;
  };
  if (edited()) return stop();
  let spliced = plant(abort, file, withCase);
  try {
    // 2. Shape: one more case, the others as they were.
    const after = await runner.listCases(repo, spec);
    const shape = addedCase(before, after);
    if ("error" in shape) return { status: "not_one_case", runs, error: shape.error };
    const caseName = shape.name;

    // 2b. Nothing that decides which tests run, and nothing but the case. Both
    // are read from the text, before any run.
    const spelling = focusOrSkip(code, repo.runner);
    if (spelling !== undefined) return { status: "focused_or_skipped", runs, caseName, error: `the reply has \`${spelling}\`, and a reply must not focus or skip any test` };
    const opened = after.find((c) => c.name === caseName)?.line ?? 0;
    const outside = outsideCase(spec, original.toString("utf8"), withCase, opened);
    if (outside !== undefined) return { status: "outside_case", runs, caseName, error: outside };

    // 3. The runner's own check on the written file, then the repo's.
    const specIssue = await runner.checkSpec?.(repo, spec);
    if (specIssue) return { status: "build_failed", runs, caseName, error: specIssue };
    for (const cmd of repo.validate ?? []) {
      const res = await exec([...(repo.commandPrefix ?? []), ...cmd], { cwd: repo.cwd, timeoutMs: opts.timeoutMs });
      const asRun: RunResult = { ok: res.exitCode === 0, ...res };
      runs.push(asRun);
      if (res.exitCode !== 0) {
        return { status: "build_failed", runs, caseName, error: `validation command failed (${cmd.join(" ")}):\n${tailOf(asRun) ?? "no output"}` };
      }
    }

    // 4. k runs of the new case alone, on the code as it is.
    const alone = (timeoutMs: number): Promise<RunResult> => runner.run(repo, { files: [spec], coverage: false, timeoutMs, gate: true, caseFilter: caseName });
    for (let i = 0; i < opts.k; i += 1) {
      const run = await alone(opts.timeoutMs);
      runs.push(run);
      if (run.ok) continue;
      if (i === 0) return { status: classifyFailure(`${run.stderr}\n${run.stdout}`), runs, caseName, error: tailOf(run) };
      return { status: "flaky", runs, caseName, error: tailOf(run) ?? `passed then failed on run ${i + 1} of ${opts.k}` };
    }

    // 5. The same case with the bug planted. A failing run is the point.
    const planted = plant(abort, snapshot(join(repo.cwd, bug.path)), bug.mutant.source);
    let broken: RunResult;
    try {
      broken = await alone(args.bugTimeoutMs);
    } finally {
      planted.undo();
    }
    runs.push(broken);
    const what = `line ${bug.mutant.line}, ${bug.mutant.description}`;
    // A timeout says nothing about the test: it is neither a catch nor a miss.
    if (broken.timedOut) return { status: "not_judged", runs, caseName, error: `the run with the bug planted (${what}) timed out and was not judged` };
    if (broken.ok) return { status: "bug_missed", runs, caseName, error: `the test still passed with the bug planted (${what})` };
    // The suite ran with this bug planted, so it compiles. A build failure here is the test's own, and not a catch.
    if (!mutantCompiled(broken) || classifyFailure(`${broken.stderr}\n${broken.stdout}`) === "build_failed") {
      return { status: "bug_not_compiled", runs, caseName, error: `with the bug planted (${what}) the run failed to build, which is not a catch:\n${tailOf(broken) ?? "no output"}` };
    }

    // 6. Each existing name still selects only what it selected. The lister sees
    // a case's own name, and a runner filters on more than that (the names of
    // the blocks around it), so the names alone cannot settle it. The suite
    // passed with this bug planted, so every existing case passes with it; the
    // new case fails with it. A failing run under an existing name therefore
    // means that name's filter runs the new case too, and the next step would
    // read the new case's coverage as the old one's.
    const again = plant(abort, snapshot(join(repo.cwd, bug.path)), bug.mutant.source);
    try {
      for (const name of existing) {
        const run = await runner.run(repo, { files: [spec], coverage: false, timeoutMs: args.bugTimeoutMs, gate: true, caseFilter: name });
        runs.push(run);
        if (run.timedOut) return { status: "not_judged", runs, caseName, error: `the existing case "${name}" timed out with the bug planted (${what}), so the new case could not be told apart from it` };
        if (!run.ok) {
          return {
            status: "not_one_case",
            runs,
            caseName,
            error: `the name filter for the existing case "${name}" also runs the new case: with the bug planted (${what}) that run fails, and the suite passed with the same bug before. Give the new case, and any block around it, a name that shares nothing with an existing one`,
          };
        }
      }
    } finally {
      again.undo();
    }

    // 7. Every case the file already had still runs. A runner reports no list of
    // the cases it executed, so each is run alone by name without the new case
    // and again with it: one that stops covering what it covered, or stops
    // passing, is no longer being run as it was. The file goes back for the
    // first measurement and the case is planted again for the second.
    spliced.undo();
    const was = await measureExisting();
    if (edited()) return stop();
    spliced = plant(abort, file, withCase);
    const now = await measureExisting();
    for (const [name, then] of was) {
      const after = now.get(name);
      // A timeout says nothing about whether the case still runs.
      if (then.timedOut || after?.timedOut) {
        return { status: "not_judged", runs, caseName, error: `the existing case "${name}" timed out when run alone, so it could not be shown to still run with the new case in place` };
      }
      const gone = sortedKeys([...then.lines].filter((key) => !after?.lines.has(key)));
      if (gone.length > 0) {
        const shown = gone.slice(0, 5).join(", ");
        return {
          status: "cases_silenced",
          runs,
          caseName,
          error: `with the new case in place the existing case "${name}" no longer runs as it did: run alone it stopped covering ${gone.length > 5 ? `${shown}, and ${gone.length - 5} more` : shown}. The reply must not focus or skip other cases`,
        };
      }
      if (then.ok && !after?.ok) {
        return { status: "cases_silenced", runs, caseName, error: `with the new case in place the existing case "${name}" no longer passes when run alone:\n${after?.tail ?? "no output"}` };
      }
    }

    // 8. The whole suite with the case in place: still green, and no source line given up.
    const suite = await runner.run(repo, { files: [], coverage: true, timeoutMs: args.suiteTimeoutMs });
    runs.push(suite);
    if (!suite.ok) {
      if (suite.lcovPath) await discardCoverageDir(suite.lcovPath);
      return { status: "suite_broken", runs, caseName, error: tailOf(suite) ?? `the suite failed with the case in place (exit ${suite.exitCode})` };
    }
    if (!suite.lcovPath) return { status: "coverage_lost", runs, caseName, error: "the suite produced no coverage with the case in place, so nothing shows it kept its lines" };
    const map = await readLcov(suite.lcovPath, { cwd: repo.cwd });
    await discardCoverageDir(suite.lcovPath);
    const suiteLines = sourceLines(repo, map);
    const lost = sortedKeys([...args.suiteBefore].filter((key) => !suiteLines.has(key)));
    if (lost.length > 0) {
      const shown = lost.slice(0, 10).join(", ");
      return { status: "coverage_lost", runs, caseName, error: `the suite no longer covers ${lost.length > 10 ? `${shown}, and ${lost.length - 10} more` : shown}` };
    }
    // A signal put the files back under some of those runs, so they are about neither version.
    abort.check();
    return { status: "accepted", runs, caseName, suiteLines };
  } finally {
    spliced.undo();
  }
}
