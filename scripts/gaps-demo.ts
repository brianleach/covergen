/**
 * The gaps demo: a suite that covers every line and still lets two planted bugs
 * through, found by `covergen audit --gaps` and closed by `--gaps --fix`. No
 * model: every reply is replayed from the fixture.
 *
 *   npm run demo:gaps
 *
 * Copies fixtures/audit-gaps to a temp directory (the checkout is never
 * written), links this checkout's node_modules into it, and commits it there
 * with a fixed synthetic identity so the dirty-spec refusal works as it does
 * in a real checkout. Then it lists the missed bugs with the real vitest and
 * adds a test for each through the replay generator: the first bug's reply is
 * kept, and the second bug's first reply passes without catching it, so it goes
 * back with the reason and the second reply is kept. The same run on a second
 * copy is stopped by a signal after its first decision and finished from its
 * journal, and has to end with the same spec files and journal entries. Then
 * the pull request for the added tests is built from the whole run's journal,
 * the way `--pr` and `covergen pr --from` build it, and printed: the step that
 * would branch, push and call gh is a stand-in that records what it was handed,
 * so no pull request is opened anywhere. Then the gaps are listed again. Exits
 * 1 when any expected outcome is missing.
 */

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import pino from "pino";
import { replayGenerator } from "../fixtures/audit-gaps/replay.js";
import { watchForAbort, type SignalSource } from "../src/abort.js";
import { findRepo, loadConfig } from "../src/config.js";
import { gapsMarkdown, runGaps, type GapsReport } from "../src/gaps.js";
import { gapsFixLines, runGapsFix, type GapsFixArgs, type GapsFixSummary } from "../src/gaps-fix.js";
import { readJournal, type AddedEntry } from "../src/journal.js";
import { openPrFromJournal } from "../src/sweep.js";
import { createLimits } from "../src/limits.js";
import { createLogger, type Logger } from "../src/logger.js";
import type { RepoConfig } from "../src/types.js";

const CHECKOUT = resolve(import.meta.dirname, "..");
export const FIXTURE = join(CHECKOUT, "fixtures", "audit-gaps");
export const SOURCES = ["src/parking.ts", "src/permit.ts", "src/receipt.ts"];
export const SPEC = "src/parking.test.ts";
export const PERMIT_SPEC = "src/permit.test.ts";
export const SPECS = [SPEC, PERMIT_SPEC];
/** A bug nothing catches: it takes a fee of exactly 21 to see it. */
export const MISSED = "src/parking.ts#m5-numeric";
/** The other one: it takes a permit of exactly 31 days. */
export const MISSED_PERMIT = "src/permit.ts#m3-numeric";
/** The case the first bug's replayed reply adds. */
export const ADDED = "stops a fee of exactly 21 at the daily limit";
/** The case the second bug's first reply offers, which passes with the bug planted too. */
export const MISSES = "expires a permit after two months";
/** The case its second reply adds. */
export const ADDED_PERMIT = "expires a permit on day 31";

/** One fix run on one copy: what it said, what it journaled and what it left. */
export interface FixRun {
  fix: GapsFixSummary;
  /** The journal's entries once the run ended. */
  added: AddedEntry[];
  /** The journal's status once the run ended. */
  status: string;
  /** The bug each generator call asked about, in order. */
  calls: string[];
  /** Each spec in the copy once the run ended. */
  specs: Record<string, string>;
  /** Each source in the copy once the run ended. */
  sources: Record<string, string>;
}

/** What the PR step is handed: the files to commit, and the title and body to open with. */
export interface PullRequest {
  files: string[];
  title: string;
  body: string;
  /** How many times the PR step was reached. */
  opened: number;
}

export interface DemoRun {
  /** The suite as the fixture has it. */
  report: GapsReport;
  /** The run nothing stopped. */
  whole: FixRun;
  /** The same run on a second copy, stopped by a signal after its first decision. */
  killed: FixRun;
  /** That copy, finished from the killed run's journal. Its calls are the resume's alone. */
  resumed: FixRun;
  /** The pull request built from the whole run's journal, as the PR step was handed it. Nothing was opened. */
  pr: PullRequest;
  /** The suite with the added tests. */
  after: GapsReport;
}

/** The synthetic identity the temp copy is committed with. */
const GIT_ENV = {
  GIT_AUTHOR_NAME: "covergen demo",
  GIT_AUTHOR_EMAIL: "demo@example.invalid",
  GIT_COMMITTER_NAME: "covergen demo",
  GIT_COMMITTER_EMAIL: "demo@example.invalid",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
};

function git(args: string[], cwd: string): Promise<void> {
  return new Promise((done, fail) => {
    execFile("git", args, { cwd, env: { ...process.env, ...GIT_ENV } }, (err, _stdout, stderr) => {
      if (err) fail(new Error(`git ${args.join(" ")} failed: ${stderr.trim()}`));
      else done();
    });
  });
}

/** Canned replies that focus the file on the new case, each refused on its spelling before any run. */
export const FOCUSED_REPLIES = {
  "it.only": join(FIXTURE, "replies-focused"),
  "describe.only": join(FIXTURE, "replies-focused-group"),
  "describe.only around overlapping names": join(FIXTURE, "replies-overlap-group"),
} as const;

/** A canned reply whose focused case an existing case's name filter also runs, refused on the names. */
export const OVERLAP_REPLY = join(FIXTURE, "replies-overlap");

/** A canned reply that calls the code under test at the top of the file, outside its one case. */
export const OUTSIDE_REPLY = join(FIXTURE, "replies-outside");

/** A signal source that delivers a signal when asked, never through the real process. */
function fakeSignals(): { source: SignalSource; fire: (signal: NodeJS.Signals) => void } {
  const handlers = new Map<NodeJS.Signals, (signal: NodeJS.Signals) => void>();
  return {
    source: { on: (signal, handler) => handlers.set(signal, handler), off: (signal) => handlers.delete(signal) },
    fire: (signal) => handlers.get(signal)?.(signal),
  };
}

/** A logger that prints nothing and calls `onLine` with each parsed line. */
function watchingLogger(onLine: (line: { msg?: string }) => void): Logger {
  return pino({ level: "info" }, { write: (line: string) => onLine(JSON.parse(line) as { msg?: string }) });
}

const config = loadConfig(join(CHECKOUT, "fixtures", "covergen.fixtures.yaml"));
const silent = createLogger({ level: "silent" });

/** A committed copy of the fixture under `root`. */
async function prepareCopy(root: string, name: string): Promise<RepoConfig> {
  const dir = join(root, name);
  await mkdir(dir);
  await cp(FIXTURE, dir, { recursive: true, filter: (src) => !/[\\/](\.covergen|node_modules)$/.test(src) });
  await symlink(join(CHECKOUT, "node_modules"), join(dir, "node_modules"), "dir");
  await git(["init", "--quiet", "--initial-branch=main"], dir);
  await git(["add", "--", "package.json", "vitest.config.ts", "src"], dir);
  await git(["-c", "commit.gpgsign=false", "commit", "--quiet", "--no-verify", "-m", "fixture"], dir);
  return { ...findRepo(config, "audit-gaps"), root: dir, cwd: dir };
}

const gapsOf = (repo: RepoConfig): Promise<GapsReport> => runGaps({ config, repo, log: silent, limit: 0, limits: createLimits({}) });

interface FixOptions {
  /** The report to act on, or the journal to finish. */
  from: { report: GapsReport } | { resume: string };
  /** A directory of canned replies to use instead of the fixture's good ones. */
  replies?: string;
  /** Repair rounds, when not the config's. */
  repairRounds?: number;
  /** Deliver SIGTERM, through a fake source, as soon as the first decision is logged. */
  killAfterFirstDecision?: boolean;
}

async function fixIn(repo: RepoConfig, opts: FixOptions): Promise<FixRun> {
  const replay = replayGenerator(opts.replies);
  const signals = fakeSignals();
  let fired = false;
  const log = opts.killAfterFirstDecision
    ? watchingLogger((line) => {
        if (!fired && line.msg === "gap decided") {
          fired = true;
          signals.fire("SIGTERM");
        }
      })
    : silent;
  const fix = await runGapsFix({
    config: opts.repairRounds === undefined ? config : { ...config, gate: { ...config.gate, max_repair_rounds: opts.repairRounds } },
    repo,
    log,
    ...opts.from,
    limits: createLimits({}),
    maxFixes: 10,
    generators: { generator: replay, repairer: replay } as unknown as GapsFixArgs["generators"],
    abort: watchForAbort(signals.source),
  });
  const journal = await readJournal(fix.journal);
  const read = (paths: string[]): Record<string, string> => Object.fromEntries(paths.map((path) => [path, readFileSync(join(repo.cwd, path), "utf8")]));
  return { fix, added: journal.added ?? [], status: journal.status, calls: replay.calls, specs: read(SPECS), sources: read(SOURCES) };
}

/** The pull request `covergen pr --from <journal>` would open, with the step that pushes and calls gh replaced by one that records. */
async function pullRequestOf(repo: RepoConfig, path: string): Promise<PullRequest> {
  const pr: PullRequest = { files: [], title: "", body: "", opened: 0 };
  await openPrFromJournal({
    config,
    repo,
    journal: await readJournal(path),
    path,
    log: silent,
    openPr: async (asked) => {
      pr.files = asked.files;
      pr.title = asked.title;
      pr.body = asked.body;
      pr.opened += 1;
      return ["not opened: the demo opens no pull request"];
    },
  });
  return pr;
}

/** Run the demo on temp copies, then remove them. */
export async function runDemo(): Promise<DemoRun> {
  const root = await mkdtemp(join(tmpdir(), "covergen-gaps-demo-"));
  try {
    const repo = await prepareCopy(root, "whole");
    const report = await gapsOf(repo);
    const whole = await fixIn(repo, { from: { report } });
    const pr = await pullRequestOf(repo, whole.fix.journal);
    const second = await prepareCopy(root, "killed");
    const killed = await fixIn(second, { from: { report }, killAfterFirstDecision: true });
    const resumed = await fixIn(second, { from: { resume: killed.fix.journal } });
    const after = whole.fix.written.length > 0 ? await gapsOf(repo) : report;
    return { report, whole, killed, resumed, pr, after };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** One canned reply for the first missed bug, with no repair round, on a fresh copy: what the gate makes of that reply alone. */
export async function tryReply(replies: string, report: GapsReport): Promise<FixRun> {
  const root = await mkdtemp(join(tmpdir(), "covergen-gaps-demo-"));
  try {
    const repo = await prepareCopy(root, "reply");
    return await fixIn(repo, { from: { report: { ...report, gaps: report.gaps.slice(0, 1) } }, replies, repairRounds: 0 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const fixtureText = (path: string): string => readFileSync(join(FIXTURE, path), "utf8");

/** Expected outcomes the run did not produce, one line each. */
export function missingOutcomes({ report, whole, killed, resumed, pr, after }: DemoRun): string[] {
  const missing: string[] = [];
  const want = (ok: boolean, what: string): void => {
    if (!ok) missing.push(what);
  };
  const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
  want(report.coverage.total > 0 && report.coverage.covered === report.coverage.total, "every source line covered");
  want(report.gaps.map((g) => g.id).join() === `${MISSED},${MISSED_PERMIT}`, `two bugs missed: ${MISSED}, ${MISSED_PERMIT}`);
  want(report.caught > 0 && report.caught === report.planted - 2, "every other bug caught");

  const [first, second] = whole.fix.outcomes;
  want(whole.fix.outcomes.length === 2 && first?.status === "added" && first.case === ADDED && first.attempts === undefined, `the first bug caught on the first reply: ${ADDED}`);
  want(second?.status === "added" && second.case === ADDED_PERMIT && second.attempts === 2, `the second bug caught on the second reply: ${ADDED_PERMIT}`);
  want(whole.calls.length === 3 && whole.fix.calls === 3, "three replayed replies, and no other generator call");
  const spec = whole.specs[SPEC] ?? "";
  want(spec.startsWith(fixtureText(SPEC).trimEnd()) && spec.includes(`it("${ADDED}"`), `${SPEC} kept as it was, with the new case after it`);
  const permit = whole.specs[PERMIT_SPEC] ?? "";
  want(
    permit.startsWith(fixtureText(PERMIT_SPEC).trimEnd()) && permit.includes(`it("${ADDED_PERMIT}"`) && !permit.includes(MISSES),
    `${PERMIT_SPEC} kept as it was, with the second reply's case after it and not the first's`,
  );
  want(whole.status === "finished" && whole.added.map((e) => `${e.status} ${e.attempts}`).join() === "added 1,added 2", "the journal holds both decisions and how many replies each took");

  want(killed.fix.aborted === "SIGTERM" && killed.status === "aborted", "the killed run ends aborted");
  want(killed.added.length === 1 && killed.fix.undecided === 1 && killed.fix.outcomes[1]?.status === "not_tried", "the killed run made one decision and left one bug");
  want(killed.specs[SPEC] === whole.specs[SPEC] && killed.specs[PERMIT_SPEC] === fixtureText(PERMIT_SPEC), "the killed run left its one added test on disk and the other spec alone");
  want(same(resumed.calls, whole.calls.slice(1)), "the resume asked only about the bug that had no decision");
  want(resumed.status === "finished" && resumed.fix.undecided === 0, "the resumed run finished");
  want(same(resumed.specs, whole.specs), "the resumed run ends with the same spec files as the whole one");
  want(same(resumed.added, whole.added), "the resumed run ends with the same journal entries as the whole one");
  want(same(resumed.fix.outcomes, whole.fix.outcomes) && resumed.fix.calls === whole.fix.calls, "the resumed run reports what the whole one reports");

  want(pr.opened === 1 && same(pr.files, SPECS), "one pull request built, holding the two changed specs and nothing else");
  want(pr.title === "covergen audit: 2 tests added for bugs the suite missed in audit-gaps", "the pull request titled by the tests it adds");
  want(pr.body.includes("The whole suite passed with 2 planted bugs") && pr.body.includes("it fails on 2 of them"), "the body says how many bugs were missed and how many are caught now");
  want(
    pr.body.includes(`| ${SPEC} | ${ADDED} | src/parking.ts:5 | numeric: 20 to 21 | 3 of 3 |`) && pr.body.includes(`| ${PERMIT_SPEC} | ${ADDED_PERMIT} | src/permit.ts:3 | numeric: 30 to 31 | 3 of 3 |`),
    "the body has one line per added test: spec, name, source line, edit and passes",
  );
  want(pr.body.includes("Line coverage is unchanged"), "the body says line coverage is unchanged");
  want(pr.body.includes("None. Every bug the suite missed is caught now.") && pr.body.includes("Some planted bugs change nothing a test could see"), "the body says no bug is still missed, and that some planted bugs cannot be seen");

  want(after.planted === report.planted && after.gaps.length === 0 && after.caught === after.planted, "no bug missed with the added tests");
  want(after.coverage.covered === report.coverage.covered && after.coverage.total === report.coverage.total, "coverage unchanged");
  for (const run of [whole, resumed]) for (const path of SOURCES) want(run.sources[path] === fixtureText(path), `${path} put back`);
  return [...new Set(missing)];
}

/** The lines a fix run prints, with the temp directory out of the journal path. */
const linesOf = (run: FixRun): string => gapsFixLines(run.fix).replace(/^Journal: .*[\\/]\.covergen[\\/]/m, "Journal: .covergen/");

async function main(): Promise<void> {
  const run = await runDemo();
  console.log(gapsMarkdown(run.report));
  console.log("covergen audit --gaps --fix, with the replies replayed:\n");
  console.log(linesOf(run.whole));
  console.log("The same on a second copy, stopped by SIGTERM after its first decision:\n");
  console.log(linesOf(run.killed));
  console.log("covergen audit --resume <that journal>:\n");
  console.log(linesOf(run.resumed));
  const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
  console.log(`spec files the same as the whole run's: ${same(run.resumed.specs, run.whole.specs) ? "yes" : "NO"}`);
  console.log(`journal entries the same as the whole run's: ${same(run.resumed.added, run.whole.added) ? "yes" : "NO"}`);
  console.log(`generator calls: ${run.whole.calls.length} in the whole run, ${run.killed.calls.length} before the kill and ${run.resumed.calls.length} in the resume\n`);
  console.log("The pull request covergen audit --gaps --fix --pr, or covergen pr --from <journal>, opens for the whole run. Not opened here:\n");
  console.log(`title: ${run.pr.title}`);
  console.log(`files: ${run.pr.files.join(", ")}\n`);
  console.log(`${run.pr.body}\n`);
  console.log("covergen audit --gaps again:\n");
  console.log(gapsMarkdown(run.after));
  const missing = missingOutcomes(run);
  if (missing.length > 0) {
    console.error(`gaps demo: missing expected outcomes: ${missing.join("; ")}`);
    process.exitCode = 1;
  } else {
    console.log("gaps demo: every expected outcome was produced");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err: unknown) => {
    console.error(`gaps demo failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
