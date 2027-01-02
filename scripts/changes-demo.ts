/**
 * The changed lines demo: what a branch left untested, found and closed by
 * `covergen audit --gaps --changed-since main --fix`. No model: every reply is
 * replayed from the fixture.
 *
 *   npm run demo:changes
 *
 * Copies fixtures/changed-lines to a temp directory (the checkout is never
 * written), links this checkout's node_modules into it, and makes two commits
 * there with a fixed synthetic identity: src/ on main, then the files in
 * branch/ on a branch. The branch leaves three things behind: a new function no
 * test runs, a new file with no spec, and a daily limit no test pins down. Main
 * already had a line no test runs and a missed bug of its own.
 *
 * Then the command itself runs with the real vitest. The first reply for the
 * new function runs only main's old hole, so it goes back with the reason and
 * the second reply is kept. At the end the same listing is run again, and both
 * of its lists are empty.
 *
 * Last, `pr --from` on the run's journal. The remote is a bare repository beside
 * the copy, and a stand-in takes the place of gh, so git is real and nothing
 * leaves the temp directory. It refuses while the branch is not on the remote,
 * and then opens into that branch with the two specs as its one commit.
 * Exits 1 when any expected outcome is missing.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { replayGenerator } from "../fixtures/audit-gaps/replay.js";
import { auditCommand, type AuditOpts } from "../src/cli.js";
import { findRepo, loadConfig } from "../src/config.js";
import { runGaps, type GapsReport } from "../src/gaps.js";
import { runGapsFix, type GapsFixArgs } from "../src/gaps-fix.js";
import { extractCode, hashCode, type Generator } from "../src/generate.js";
import { readJournal } from "../src/journal.js";
import { createLimits } from "../src/limits.js";
import { createLogger } from "../src/logger.js";
import { runCmd, type CmdExec } from "../src/pr.js";
import { openPrFromJournal } from "../src/sweep.js";
import type { RepoConfig } from "../src/types.js";
import { runUncoveredFix, type UncoveredFixSummary } from "../src/uncovered-fix.js";

const CHECKOUT = resolve(import.meta.dirname, "..");
const FIXTURE = join(CHECKOUT, "fixtures", "changed-lines");
const REPLIES = join(FIXTURE, "replies");
export const SPEC = "src/rental.test.ts";
export const NEW_SPEC = "src/voucher.test.ts";
/** The branch's missed bug: it takes a fee of exactly 21 to see it. */
export const MISSED = "src/rental.ts:4 numeric: 20 to 21";
/** Main's own missed bug, in a file the branch never touches. */
export const OLD_MISSED = "src/deposit.ts:3 numeric: 30 to 31";

const BRANCH = "weekend-fee";

const silent = createLogger({ level: "silent" });
const loaded = loadConfig(join(CHECKOUT, "fixtures", "covergen.fixtures.yaml"));
// One model for both jobs, so the replay also answers repairs. With the key-only backend and no real
// key below, nothing reaches the network and no generator program is looked for on PATH.
const config = { ...loaded, anthropic: { ...loaded.anthropic, repair_model: loaded.anthropic.generator_model } };

/** The synthetic identity the temp copy is committed with. */
const GIT_ENV = {
  GIT_AUTHOR_NAME: "covergen demo",
  GIT_AUTHOR_EMAIL: "demo@example.invalid",
  GIT_COMMITTER_NAME: "covergen demo",
  GIT_COMMITTER_EMAIL: "demo@example.invalid",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
};

function git(cwd: string, ...args: string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...GIT_ENV } });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${(res.stderr || res.stdout || "").trim()}`);
  return res.stdout;
}

/** A copy of the fixture as a branch off main: src/ committed on main, branch/ on top of it. */
async function prepareBranch(dir: string): Promise<RepoConfig> {
  await mkdir(dir);
  for (const path of ["package.json", "vitest.config.ts", "src"]) await cp(join(FIXTURE, path), join(dir, path), { recursive: true });
  await symlink(join(CHECKOUT, "node_modules"), join(dir, "node_modules"), "dir");
  const commit = (message: string): void => {
    git(dir, "add", "--", "package.json", "vitest.config.ts", "src");
    git(dir, "-c", "commit.gpgsign=false", "commit", "--quiet", "--no-verify", "-m", message);
  };
  git(dir, "init", "--quiet", "--initial-branch=main");
  commit("main");
  git(dir, "checkout", "--quiet", "-b", BRANCH);
  await cp(join(FIXTURE, "branch", "src"), join(dir, "src"), { recursive: true });
  commit("branch");
  return { ...findRepo(config, "changed-lines"), root: dir, cwd: dir };
}

/** Answers each place from `replies/<file>-<symbol>.md`, and its n-th repair from `<file>-<symbol>.<n>.md`. */
function replayPlaces(calls: string[]): Generator {
  const replyTo = (place: string, n: number): string => {
    calls.push(place);
    const file = join(REPLIES, `${place}${n === 1 ? "" : `.${n}`}.md`);
    if (!existsSync(file)) throw new Error(`replay: no canned reply ${n} for "${place}"`);
    return readFileSync(file, "utf8");
  };
  return {
    async generate(blocks, segment, specPath, wholeFile) {
      const place = `${basename(segment.path, ".ts")}-${segment.symbol ?? segment.startLine}`;
      const reply = replyTo(place, 1);
      const code = extractCode(reply);
      const hash = hashCode(code);
      const history = [
        { role: "user" as const, content: `Place: ${place}\n${blocks.volatile}` },
        { role: "assistant" as const, content: reply },
      ];
      return { id: hash.slice(0, 8), hash, segment, specPath, code, wholeFile, status: "generated", attempts: 1, history };
    },
    async continueChat(history) {
      const place = /^Place: (.+)$/m.exec(history[0]?.content ?? "")?.[1] ?? "";
      return replyTo(place, history.filter((m) => m.role === "assistant").length + 1);
    },
    usage: () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
  };
}

/** What the last step asked of the remote, and what it left behind. */
interface PullRequest {
  /** Why it was refused while the branch was not on the remote, and the branches there then. */
  refused: string;
  remoteThen: string;
  base: string;
  title: string;
  body: string;
  /** The files that differ between the person's branch and the pushed one, and the commits between them. */
  files: string[];
  commits: number;
  /** The branch the checkout is on afterwards, and its `git status --porcelain`. */
  on: string;
  status: string;
}

/** `covergen pr --from <journal>` before and after the branch is pushed, with a bare repository as the remote and a stand-in for gh. */
async function openPullRequest(repo: RepoConfig, path: string, origin: string): Promise<PullRequest> {
  const dir = repo.root;
  git(dir, "init", "--quiet", "--bare", "--initial-branch=main", origin);
  git(dir, "remote", "add", "origin", origin);
  for (const [key, value] of [["user.name", GIT_ENV.GIT_AUTHOR_NAME], ["user.email", GIT_ENV.GIT_AUTHOR_EMAIL], ["commit.gpgsign", "false"]] as const) git(dir, "config", key, value);
  git(dir, "push", "--quiet", "origin", "main");
  const pr: PullRequest = { refused: "", remoteThen: "", base: "", title: "", body: "", files: [], commits: 0, on: "", status: "" };
  const exec: CmdExec = async (command, args, cwd, cut) => {
    if (command !== "gh") return runCmd(command, args, cwd, cut);
    const of = (flag: string): string => args[args.indexOf(flag) + 1] ?? "";
    Object.assign(pr, { base: of("--base"), title: of("--title"), body: await readFile(of("--body-file"), "utf8") });
    return { stdout: "https://example.invalid/not-opened\n", stderr: "", exitCode: 0 };
  };
  const open = async (): Promise<unknown> => openPrFromJournal({ config, repo, journal: await readJournal(path), path, log: silent, exec });
  const branches = (): string[] => git(origin, "for-each-ref", "--format=%(refname:short)").trim().split("\n");
  pr.refused = await open().then(() => "", (e: unknown) => (e instanceof Error ? e.message : String(e)));
  pr.remoteThen = branches().join();
  git(dir, "push", "--quiet", "origin", BRANCH);
  await open();
  const pushed = branches().find((name) => name.startsWith("covergen/")) ?? BRANCH;
  pr.files = git(origin, "diff", "--name-only", BRANCH, pushed).trim().split("\n");
  pr.commits = Number(git(origin, "rev-list", "--count", `${BRANCH}..${pushed}`).trim());
  pr.on = git(dir, "rev-parse", "--abbrev-ref", "HEAD").trim();
  pr.status = git(dir, "status", "--porcelain", "--", "src");
  return pr;
}

export interface DemoRun {
  /** What the command printed, with the temp directory taken out. */
  out: string;
  code: number;
  /** The listing the command started from. */
  report: GapsReport;
  /** What became of each changed line no test ran. */
  lines: UncoveredFixSummary;
  /** Every place and bug a reply was asked for, in order. */
  calls: string[];
  /** The two specs once the command ended. */
  specs: Record<string, string>;
  /** `git status --porcelain` once the command ended, and the commits on the branch. */
  status: string;
  commits: number;
  /** The same listing again, and the whole repo's, with the added tests in place. */
  after: GapsReport;
  whole: GapsReport;
  pr: PullRequest;
}

export async function runDemo(): Promise<DemoRun> {
  const root = await mkdtemp(join(tmpdir(), "covergen-changes-demo-"));
  try {
    const dir = join(root, "repo");
    const repo = await prepareBranch(dir);
    const list = (changedSince?: string): Promise<GapsReport> =>
      runGaps({ config, repo, log: silent, limit: 0, limits: createLimits({}), ...(changedSince === undefined ? {} : { changedSince }) });
    const calls: string[] = [];
    const bugs = replayGenerator(REPLIES);
    let report: GapsReport | undefined;
    let lines: UncoveredFixSummary | undefined;
    let journal: string | undefined;
    let out = "";
    const opts: AuditOpts = { repo: repo.name, limit: "0", deep: false, pr: false, minSavingsMs: "0", gaps: true, changedSince: "main", fix: true };
    const code = await auditCommand({
      config,
      repo,
      log: silent,
      opts,
      gaps: async (args) => (report = await runGaps(args)),
      linesFix: async (args) => (lines = await runUncoveredFix({ ...args, backend: "api", apiKey: "not-a-key", wrapGenerator: () => replayPlaces(calls) })),
      gapsFix: async (args) => {
        const fixed = await runGapsFix({ ...args, generators: { generator: bugs, repairer: bugs } as unknown as GapsFixArgs["generators"] });
        journal = fixed.journal;
        return fixed;
      },
      out: (text) => (out += text),
      err: (text) => (out += text),
    });
    if (!report || !lines || !journal) throw new Error(`the command stopped before its fix half:\n${out}`);
    const specs = Object.fromEntries([SPEC, NEW_SPEC].map((path) => [path, existsSync(join(dir, path)) ? readFileSync(join(dir, path), "utf8") : ""]));
    const status = git(dir, "status", "--porcelain", "--", "src");
    const commits = git(dir, "rev-list", "HEAD").trim().split("\n").length;
    const after = await list("main");
    const whole = await list();
    const pr = await openPullRequest(repo, journal, join(root, "origin.git"));
    return { out: out.replaceAll(`${dir}/`, ""), code, report, lines, calls: [...calls, ...bugs.calls], specs, status, commits, after, whole, pr };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** Expected outcomes the run did not produce, one line each. */
export function missingOutcomes(run: DemoRun): string[] {
  const missing: string[] = [];
  const want = (ok: boolean, what: string): void => {
    if (!ok) missing.push(what);
  };
  const at = (report: GapsReport): string => report.gaps.map((g) => `${g.path}:${g.line} ${g.description}`).join();
  const files = new Set(run.report.uncovered?.map((u) => u.path));
  want(files.size === 2 && files.has("src/rental.ts") && files.has("src/voucher.ts"), "lines no test runs listed in both changed files");
  want(run.report.uncovered?.every((u) => !u.text.includes("1 hour")) === true, "main's old hole left out of the list");
  want(at(run.report) === MISSED, `one missed bug listed on a changed line: ${MISSED}`);
  want(run.calls.join() === "rental-weekendFee,rental-weekendFee,voucher-applyVoucher,line 4 of src/rental.ts, numeric: 20 to 21.", "four replayed replies, one of them a repair, and no other generator call");
  want(run.lines.outcomes.length > 0 && run.lines.outcomes.every((o) => o.status === "covered"), "every listed line run by a new test");
  const spec = run.specs[SPEC] ?? "";
  want(spec.startsWith(readFileSync(join(FIXTURE, "branch", SPEC), "utf8").trimEnd()), `${SPEC} kept as the branch had it, with the new cases after it`);
  want(spec.includes("adds 5 to a long weekend rental") && !spec.includes("names a single hour"), "the reply that ran only the old hole not kept");
  want(spec.includes("charges the daily limit when the hours come to 21"), "a test added for the missed bug");
  want((run.specs[NEW_SPEC] ?? "").includes("leaves a smaller fee alone"), `${NEW_SPEC} written for the new file`);
  want(run.status === ` M ${SPEC}\n?? ${NEW_SPEC}\n` && run.commits === 2, "only the two specs changed, and nothing committed");
  want(run.code === 0, "exit code 0");
  want(run.after.uncovered?.length === 0 && run.after.gaps.length === 0 && run.after.planted > run.report.planted, "both lists empty when the audit runs again");
  want(at(run.whole).split(",").includes(OLD_MISSED), `main's own missed bug still there and never asked about: ${OLD_MISSED}`);
  const { pr } = run;
  want(pr.refused.includes(`git push -u origin ${BRANCH}`) && pr.remoteThen === "main", "the PR refused, and nothing pushed, while the branch is not on the remote");
  want(pr.base === BRANCH, `the PR opened into ${BRANCH}`);
  want(pr.commits === 1 && pr.files.join() === `${SPEC},${NEW_SPEC}`, "one commit past the branch, holding the two specs and no other file");
  want(pr.title === "covergen audit: 3 tests added for changed lines in changed-lines", "the title counting the tests of both halves");
  const lines = run.report.uncovered?.length ?? 0;
  want(pr.body.includes(`No test ran ${lines} changed lines. With the tests here, ${lines} of them now run.`) && [...files].every((path) => pr.body.includes(`\`${path}\``)), "the body counting every line, in both changed files");
  want(pr.body.includes("| `src/rental.ts:4` | `numeric: 20 to 21` |"), "the body naming the bug");
  want(pr.body !== "" && !pr.body.includes("deposit") && !pr.body.includes("1 hour"), "main's own hole and bug left out of the body");
  want(pr.on === BRANCH && pr.status === "", "the checkout back on the branch and clean");
  return missing;
}

async function main(): Promise<void> {
  const run = await runDemo();
  console.log("covergen audit --gaps --changed-since main --fix, with the replies replayed:\n");
  console.log(run.out);
  console.log(`exit code ${run.code}. Replies asked for, in order:\n${run.calls.map((c) => `  ${c}`).join("\n")}\n`);
  console.log(`git status afterwards:\n${run.status}`);
  const { uncovered = [], gaps, planted } = run.after;
  console.log(`The same listing again: ${uncovered.length} changed lines no test runs, ${gaps.length} of ${planted} planted bugs missed.`);
  const { pr } = run;
  console.log(`\ncovergen pr --from the journal, before the branch is pushed:\n  ${pr.refused}`);
  console.log(`\nAnd after it, with a local bare repository as the remote and a stand-in for gh:\n  into: ${pr.base}\n  commits past it: ${pr.commits}\n  files: ${pr.files.join(", ")}\n  title: ${pr.title}\n\n${pr.body}\n`);
  const missing = missingOutcomes(run);
  if (missing.length > 0) {
    console.error(`changes demo: missing expected outcomes: ${missing.join("; ")}`);
    process.exitCode = 1;
  } else {
    console.log("changes demo: every expected outcome was produced");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err: unknown) => {
    console.error(`changes demo failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
