/**
 * The audit fix demo: audit, rewrite, remove, journal, kill, resume and the PR
 * body, end to end on a real vitest suite, with no model.
 *
 *   npm run demo:audit-fix
 *
 * Copies fixtures/audit-fix to a temp directory (the checkout is never
 * written), links this checkout's node_modules into it, and commits it there
 * with a fixed synthetic identity so the dirty-file refusal and the base commit
 * work as they do in a real checkout. Then it runs the audit with real vitest,
 * `audit --fix` with the replay generator, the audit again (with --deep, so
 * every case has bugs planted against it), the PR body from the journal, and
 * the PR step against a fake command executor that records the git and gh
 * calls without running them. A second copy is fixed again with a signal
 * delivered right after the first decision, then resumed from its journal.
 * Prints all of it and exits 1 when any expected outcome is missing.
 */

import { execFile } from "node:child_process";
import { cp, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import pino from "pino";
import { replayGenerator, type ReplayCall } from "../fixtures/audit-fix/replay.js";
import { watchForAbort, type SignalSource } from "../src/abort.js";
import { runAudit, type AuditedCase, type AuditReport } from "../src/audit.js";
import { auditFixLines, runAuditFix, type AuditFixSummary } from "../src/audit-fix.js";
import { findRepo, loadConfig, type Config } from "../src/config.js";
import type { GitExecResult } from "../src/git.js";
import { auditFixBody, readJournal, type RunJournal } from "../src/journal.js";
import { createLimits } from "../src/limits.js";
import type { Logger } from "../src/logger.js";
import { openDraftPrs, type CmdExec } from "../src/pr.js";
import { openPrFromJournal } from "../src/sweep.js";
import { getRunner } from "../src/runners/index.js";
import type { RepoConfig } from "../src/types.js";

const CHECKOUT = resolve(import.meta.dirname, "..");
export const FIXTURE = join(CHECKOUT, "fixtures", "audit-fix");
export const SPEC = "src/cart.test.ts";

/** The five cases of the fixture, by the name the runner lists them under. */
export const CASES = {
  keeps: "adds up the line items",
  redundant: "keeps the items it was given",
  roundOne: "discounts a large cart",
  roundTwo: "ships a large cart for free",
  frozen: "charges a flat rate on a small cart",
} as const;

/** The gate's verdict on each round of each rewrite the replay drives. */
export const EXPECTED_ROUNDS: Readonly<Record<string, string[]>> = {
  [CASES.roundOne]: ["accepted"],
  [CASES.roundTwo]: ["weak_assertions", "accepted"],
  [CASES.frozen]: ["weak_assertions", "weak_assertions"],
};

/** How the repair message for a weak_assertions verdict opens, so the trail can name the verdict. */
const WEAK_REPAIR = "That rewrite runs the same lines, but it still passed";

/**
 * The gate's verdict on each round of one case: the verdict each repair round
 * answered, read from the replay's record of the messages, then the verdict on
 * the last round.
 */
export function roundTrail(fix: AuditFixSummary, calls: readonly ReplayCall[], name: string): string[] {
  const entry = fix.rewritten.find((e) => e.case === name);
  if (!entry) return [];
  const answered = calls.filter((c) => c.case === name && c.repair !== undefined).map((c) => (c.repair?.startsWith(WEAK_REPAIR) ? "weak_assertions" : (c.repair ?? "")));
  return [...answered, entry.status === "accepted" ? "accepted" : (entry.reason ?? entry.status)];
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

function git(args: string[], cwd: string): Promise<GitExecResult> {
  return new Promise((done) => {
    execFile("git", args, { cwd, env: { ...process.env, ...GIT_ENV } }, (err, stdout, stderr) => {
      const code = (err as { code?: unknown } | null)?.code;
      done({ stdout: stdout ?? "", stderr: stderr ?? "", exitCode: typeof code === "number" ? code : err ? 1 : 0 });
    });
  });
}

async function mustGit(args: string[], cwd: string): Promise<string> {
  const res = await git(args, cwd);
  if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${(res.stderr || res.stdout).trim()}`);
  return res.stdout;
}

/** The fixture copied to `<root>/<name>`, its runner linked from this checkout, and committed. */
async function prepareCopy(root: string, name: string): Promise<string> {
  const copy = join(root, name);
  await cp(FIXTURE, copy, { recursive: true });
  await symlink(join(CHECKOUT, "node_modules"), join(copy, "node_modules"), "dir");
  await mustGit(["init", "--quiet", "--initial-branch=main"], copy);
  await mustGit(["add", "--", "package.json", "vitest.config.ts", ".gitignore", "src"], copy);
  await mustGit(["-c", "commit.gpgsign=false", "commit", "--quiet", "--no-verify", "-m", "fixture"], copy);
  return copy;
}

/** One recorded call of the fake executor. */
export interface RecordedCall {
  command: string;
  args: string[];
}

/**
 * Stands in for git and gh on the PR step. Nothing is run: the answers are the
 * ones a checkout with no remote and a working gh would give.
 */
export function fakeExec(calls: RecordedCall[]): CmdExec {
  let on = "main";
  return async (command, args) => {
    calls.push({ command, args: [...args] });
    if (args[0] === "checkout") on = args[1] === "-b" ? (args[2] ?? "") : (args[1] ?? "");
    const ok = (stdout = ""): GitExecResult => ({ stdout, stderr: "", exitCode: 0 });
    if (command === "gh") return ok("https://example.invalid/demo/cart/pull/1\n");
    if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return ok(`${on}\n`);
    if (args[0] === "rev-parse" && args.includes("--verify")) return { stdout: "", stderr: "", exitCode: 1 };
    if (args[0] === "symbolic-ref") return { stdout: "", stderr: "not a symbolic ref", exitCode: 1 };
    if (args[0] === "rev-list") return ok("0\n");
    return ok();
  };
}

/** The spec paths the PR step would have committed, read from its `git add --` calls. */
export function committedFiles(calls: readonly RecordedCall[]): string[] {
  return calls
    .filter((c) => c.command === "git" && c.args[0] === "add")
    .flatMap((c) => c.args.slice(c.args.indexOf("--") + 1));
}

/** A signal source that delivers SIGTERM when asked, never through the real process. */
function fakeSignals(): { source: SignalSource; fire: (signal: NodeJS.Signals) => void } {
  const handlers = new Map<NodeJS.Signals, (signal: NodeJS.Signals) => void>();
  return {
    source: {
      on: (signal, handler) => handlers.set(signal, handler),
      off: (signal) => handlers.delete(signal),
    },
    fire: (signal) => handlers.get(signal)?.(signal),
  };
}

/** A logger that keeps its lines and calls `onLine` with each parsed one. */
function captureLogger(lines: string[], onLine?: (line: { msg?: string }) => void): Logger {
  return pino({ level: "debug" }, { write: (line: string) => {
    lines.push(line);
    onLine?.(JSON.parse(line) as { msg?: string });
  } });
}

export interface KillResume {
  /** The run a signal stopped after its first decision. */
  killed: AuditFixSummary;
  /** The spec as the killed run left it. */
  killedText: string;
  resumed: AuditFixSummary;
  resumedText: string;
  resumedJournal: RunJournal;
  calls: ReplayCall[];
}

export interface DemoRun {
  before: AuditReport;
  fix: AuditFixSummary;
  after: AuditReport;
  journal: RunJournal;
  body: string;
  /** The spec as it was before the fix run, and as the fix run left it. */
  specBefore: string;
  specAfter: string;
  /** The whole suite passed on the fixed copy. */
  suitePassed: boolean;
  calls: ReplayCall[];
  /** Every git and gh call the PR step made, none of them run. */
  prCalls: RecordedCall[];
  prUrls: string[];
  /** covergen branches that exist for real in the copy after the PR step. */
  realBranches: string;
  logs: string[];
  killResume: KillResume;
}

const silentAbort = () => watchForAbort(fakeSignals().source);

export const caseOf = (report: AuditReport, name: string): AuditedCase | undefined => report.repos[0]?.auditedCases.find((c) => c.case === name);

/** Every source line any case of the report covers. Each audit here measured every case of the one spec. */
export const suiteCovered = (report: AuditReport): Set<string> => new Set(report.repos.flatMap((r) => r.auditedCases.flatMap((c) => c.covered ?? [])));

/** The fixture's text of one case, from its comment down to its closing line. */
export function caseBlock(text: string, name: string): string {
  const lines = text.split("\n");
  let start = lines.findIndex((l) => l.includes(`it("${name}"`));
  if (start === -1) return "";
  let end = start;
  while (end < lines.length && lines[end] !== "  });") end += 1;
  while (start > 0 && lines[start - 1]?.trim().startsWith("//")) start -= 1;
  return lines.slice(start, end + 1).join("\n");
}

/** Run the demo on temp copies, hand the result to `inspect`, then remove everything. */
export async function runDemo<T>(inspect: (run: DemoRun) => Promise<T>): Promise<T> {
  const config: Config = loadConfig(join(CHECKOUT, "fixtures", "covergen.fixtures.yaml"));
  const fixture = findRepo(config, "audit-fix");
  const root = await mkdtemp(join(tmpdir(), "covergen-audit-fix-demo-"));
  try {
    const copy = await prepareCopy(root, "whole");
    const repo: RepoConfig = { ...fixture, root: copy, cwd: copy };
    const logs: string[] = [];
    const log = captureLogger(logs);
    const specBefore = await readFile(join(copy, SPEC), "utf8");

    const before = await runAudit({ config, repo, log, deep: false, limit: 0 });
    const generator = replayGenerator();
    const gens = { generator: generator as never, repairer: generator as never };
    const fix = await runAuditFix({ config, repo, log, report: before, limits: createLimits({}), maxFixes: 10, generators: gens, abort: silentAbort() });
    const specAfter = await readFile(join(copy, SPEC), "utf8");
    const after = await runAudit({ config, repo, log, deep: true, limit: 0 });
    const suite = await getRunner(repo.runner).run(repo, { files: [], coverage: false, timeoutMs: config.gate.timeout_ms });

    const journal = await readJournal(fix.journal);
    const body = auditFixBody(journal, new Set());
    const prCalls: RecordedCall[] = [];
    const exec = fakeExec(prCalls);
    const prUrls = await openPrFromJournal({ config, repo, journal, log, openPr: (a) => openDraftPrs({ ...a, exec }) });
    const realBranches = (await mustGit(["branch", "--list", "covergen/*"], copy)).trim();

    // The same fix on a second copy, stopped by a signal right after the first
    // decision is logged, then finished from its journal.
    const killedCopy = await prepareCopy(root, "killed");
    const killedRepo: RepoConfig = { ...fixture, root: killedCopy, cwd: killedCopy };
    const signals = fakeSignals();
    let fired = false;
    const killLog = captureLogger(logs, (line) => {
      if (!fired && line.msg === "rewrite decided") {
        fired = true;
        signals.fire("SIGTERM");
      }
    });
    const replay = replayGenerator();
    const replayGens = { generator: replay as never, repairer: replay as never };
    const killed = await runAuditFix({ config, repo: killedRepo, log: killLog, report: before, limits: createLimits({}), maxFixes: 10, generators: replayGens, abort: watchForAbort(signals.source) });
    const killedText = await readFile(join(killedCopy, SPEC), "utf8");
    const resumed = await runAuditFix({ config, repo: killedRepo, log, resume: killed.journal, limits: createLimits({}), maxFixes: 10, generators: replayGens, abort: silentAbort() });
    const resumedText = await readFile(join(killedCopy, SPEC), "utf8");
    const resumedJournal = await readJournal(resumed.journal);

    return await inspect({
      before,
      fix,
      after,
      journal,
      body,
      specBefore,
      specAfter,
      suitePassed: suite.ok,
      calls: generator.calls,
      prCalls,
      prUrls,
      realBranches,
      logs,
      killResume: { killed, killedText, resumed, resumedText, resumedJournal, calls: replay.calls },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** The rounds each case was asked for, in order, from the replay's own record. */
export const roundsAsked = (calls: readonly ReplayCall[], name: string): number[] => calls.filter((c) => c.case === name).map((c) => c.round);

/** The journal entries a resumed run has to match, without what differs by run (paths, times, ids). */
export const entriesOf = (j: RunJournal) => ({ rewritten: j.rewritten ?? [], removed: j.removed ?? [], kept: j.kept ?? [], status: j.status });

/** Expected outcomes the run did not produce, one line each. */
export function missingOutcomes(run: DemoRun): string[] {
  const missing: string[] = [];
  const want = (ok: boolean, what: string): void => {
    if (!ok) missing.push(what);
  };
  const rewrite = (name: string) => run.fix.rewritten.find((e) => e.case === name);
  for (const name of [CASES.roundOne, CASES.roundTwo]) {
    const e = rewrite(name);
    const was = caseOf(run.before, name);
    const now = caseOf(run.after, name);
    want(e?.status === "accepted", `${name}: rewrite accepted`);
    want(now?.verdict === "keeps", `${name}: keeps on the second audit`);
    want(was !== undefined && now !== undefined && now.caught > was.caught, `${name}: catches more planted bugs than before`);
  }
  for (const [name, trail] of Object.entries(EXPECTED_ROUNDS)) {
    want(JSON.stringify(roundTrail(run.fix, run.calls, name)) === JSON.stringify(trail), `${name}: rounds ${trail.join(", ")}`);
  }
  want(rewrite(CASES.frozen)?.status === "frozen", `${CASES.frozen}: frozen`);
  want(caseBlock(run.specAfter, CASES.frozen) === caseBlock(run.specBefore, CASES.frozen), `${CASES.frozen}: text byte-identical`);
  want(caseBlock(run.specAfter, CASES.keeps) === caseBlock(run.specBefore, CASES.keeps), `${CASES.keeps}: untouched`);
  want(run.fix.removed.length === 1 && run.fix.removed[0]?.case === CASES.redundant, `${CASES.redundant}: removed by the proof`);
  want(!run.specAfter.includes(CASES.redundant), `${CASES.redundant}: gone from the spec`);
  want(run.suitePassed, "the whole suite passes after the fix");
  const lost = [...suiteCovered(run.before)].filter((k) => !suiteCovered(run.after).has(k));
  want(lost.length === 0, `no covered line lost (${lost.join(", ")})`);
  want(run.journal.status === "finished", "journal finished");
  want(JSON.stringify(committedFiles(run.prCalls)) === JSON.stringify([SPEC]), `the PR commits exactly ${SPEC}`);
  want(run.realBranches === "", "no branch created for real");
  const k = run.killResume;
  want(k.killed.status === "aborted" && k.killed.rewritten.length === 1, "the killed run ends aborted after one decision");
  want(k.killedText.includes("expect(discountFor(150)).toBe(10);"), "the killed run left its one rewrite on disk");
  want(k.resumedText === run.specAfter, "the resumed run reaches the same spec text");
  want(JSON.stringify(entriesOf(k.resumedJournal)) === JSON.stringify(entriesOf(run.journal)), "the resumed run reaches the same journal entries");
  return missing;
}

/** One row per case: verdict, caught over planted, unique over covered lines. */
export function caseTable(report: AuditReport): string {
  const out = ["| verdict | case | caught/planted | unique/covered lines |", "| --- | --- | --- | --- |"];
  for (const c of report.repos[0]?.auditedCases ?? []) out.push(`| ${c.flags.join(", ") || "keeps"} | ${c.case} | ${c.caught}/${c.planted} | ${c.uniqueLines}/${c.coveredLines} |`);
  return out.join("\n");
}

/** What `main` prints, with the temp directory taken out so the output reads the same on every machine. */
export function demoOutput(run: DemoRun, temp: (text: string) => string = (t) => t): string {
  const k = run.killResume;
  const out = [
    "## Before: covergen audit (real vitest)",
    "",
    caseTable(run.before),
    "",
    "## covergen audit --fix (replayed generator), one line per decision",
    "",
    temp(auditFixLines(run.fix)).trimEnd(),
    "",
    "The gate's verdict round by round:",
    ...Object.keys(EXPECTED_ROUNDS).map((name) => `  "${name}": ${roundTrail(run.fix, run.calls, name).join(", ")}`),
    "",
    "## After: covergen audit --deep on the fixed copy",
    "",
    caseTable(run.after),
    "",
    `Whole suite after the fix: ${run.suitePassed ? "passed" : "FAILED"}. Covered lines before ${suiteCovered(run.before).size}, after ${suiteCovered(run.after).size}, none lost: ${[...suiteCovered(run.before)].every((key) => suiteCovered(run.after).has(key))}.`,
    "",
    "## Kill and resume",
    "",
    `killed after the first decision: ${k.killed.status} (${k.killed.reason ?? ""}), ${k.killed.rewritten.length} rewrite on disk`,
    `resumed: ${k.resumed.status}, ${k.resumed.rewritten.length} rewrite decisions, ${k.resumed.removed.length} removal`,
    `same spec text as the uninterrupted run: ${k.resumedText === run.specAfter}`,
    `same journal entries as the uninterrupted run: ${JSON.stringify(entriesOf(k.resumedJournal)) === JSON.stringify(entriesOf(run.journal))}`,
    "",
    "## PR step (fake executor: recorded, not run)",
    "",
    `files the PR would commit: ${committedFiles(run.prCalls).join(", ")}`,
    ...run.prCalls.map((c) => `  ${c.command} ${c.args.map((a) => temp(a)).join(" ")}`),
    `covergen branches created for real: ${run.realBranches || "none"}`,
    "",
    "--- PR body preview ---",
    "",
    temp(run.body),
    "",
  ];
  return out.join("\n");
}

async function main(): Promise<void> {
  const missing = await runDemo(async (run) => {
    const root = resolve(run.fix.journal, "..", "..", "..", "..");
    console.log(demoOutput(run, (t) => t.replaceAll(root, "<tmp>").replace(/\/[^\s]*covergen-pr-\w+/g, "<tmp-pr>")));
    return missingOutcomes(run);
  });
  if (missing.length > 0) {
    console.error(`audit fix demo: missing expected outcomes: ${missing.join("; ")}`);
    process.exitCode = 1;
  } else {
    console.log("audit fix demo: every expected outcome was produced");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err: unknown) => {
    console.error(`audit fix demo failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
