/**
 * The untested file demo: two source files no test loads, from 0% in the baseline to
 * a first accepted spec each, on node:test and then on bun, with no model.
 *
 *   npm run demo:untested
 *
 * Copies fixtures/untested-node, then fixtures/untested-bun, to a temp directory (the
 * checkout is never written), links this checkout's node_modules into it, and commits it there with a
 * fixed synthetic identity, since a sweep reads git. Then it takes the baseline,
 * orders the targets as `sweep --order gap` does, runs the pipeline on the files
 * that have a canned reply in `replies/`, and takes the baseline again. The gate is
 * the real one: the suite's own runner three times over, coverage, and planted bugs.
 * Prints all of it and exits 1 when any expected outcome is missing. Without bun on
 * PATH the bun part is skipped with a line saying so.
 *
 * `src/rates.ts` and the repo total are printed and never checked: Node versions
 * disagree on some figures for a file the suite loads.
 *
 * Last comes fixtures/untested-bun-workspace: two packages with a covergen.yaml entry
 * each, one of them with no test file at all, swept by the loop `sweep --all` runs.
 */

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { cp, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import pino from "pino";
import { baselineSummaryText } from "../src/cli.js";
import { findRepo, loadConfig } from "../src/config.js";
import { extractCode, hashCode, type Generator } from "../src/generate.js";
import { discardCoverageDir, readLcov } from "../src/lcov.js";
import { createLimits } from "../src/limits.js";
import { createLogger } from "../src/logger.js";
import { runPipeline } from "../src/pipeline.js";
import { getRunner } from "../src/runners/index.js";
import { scopeCoverage } from "../src/scope.js";
import { reportLines, sweepAll, sweepTargets, type SweepReport } from "../src/sweep.js";
import type { CoverageMap, RepoConfig, RunSummary } from "../src/types.js";
import { rankByValue, valueTable } from "../src/value.js";

const CHECKOUT = resolve(import.meta.dirname, "..");
export const TESTED = "src/rates.ts";

/** Per suite, each file with no test: its lines that hold code before and after its reply, and the ones the reply leaves uncovered. */
export const UNTESTED = {
  "untested-node": {
    "src/shipping.ts": { before: 8, after: 8, left: [] },
    "src/ledger.ts": { before: 11, after: 11, left: [4, 5, 7] },
  },
  // bun has no entry for the return type line of `quote`, so one line leaves the total.
  // Unlike Node it leaves the opening line of an uncalled function at 0.
  "untested-bun": {
    "src/shipping.ts": { before: 10, after: 9, left: [] },
    "src/ledger.ts": { before: 11, after: 11, left: [3, 4, 5, 7] },
  },
} satisfies Record<string, Record<string, { before: number; after: number; left: number[] }>>;

export type Suite = keyof typeof UNTESTED;
export const SUITES = Object.keys(UNTESTED) as Suite[];

/** Why a suite cannot run here, or undefined when it can. */
export function skipReason(suite: Suite): string | undefined {
  if (suite !== "untested-bun" || spawnSync("bun", ["--version"], { stdio: "ignore" }).status === 0) return undefined;
  return "`bun --version` failed: bun is not on PATH";
}

const fixtureDir = (suite: string): string => join(CHECKOUT, "fixtures", suite);
const replyPath = (suite: string, source: string): string => join(fixtureDir(suite), "replies", `${basename(source, ".ts")}.md`);

/** Answers each segment with the canned reply for its file. A repair round means the gate turned that reply down. */
function replayGenerator(suite: string): Generator {
  return {
    async generate(_blocks, segment, specPath, wholeFile) {
      const code = extractCode(readFileSync(replyPath(suite, segment.path), "utf8"));
      const hash = hashCode(code);
      return { id: hash.slice(0, 8), hash, segment, specPath, code, wholeFile, status: "generated", attempts: 1, history: [] };
    },
    continueChat: async () => {
      throw new Error("replay: no canned repair");
    },
    usage: () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
  };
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

function mustGit(args: string[], cwd: string): void {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...GIT_ENV } });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${(res.stderr || res.stdout || "").trim()}`);
}

/** Lines that hold code, and which of them no test ran, per source file. */
type FileLines = Record<string, { total: number; uncovered: number[] }>;

export interface Baseline {
  files: FileLines;
  /** What `covergen baseline` prints. */
  table: string;
  /** The line the runner had for the person, when it had one. */
  notice?: string;
}

async function takeBaseline(repo: RepoConfig, timeoutMs: number): Promise<Baseline> {
  const result = await getRunner(repo.runner).run(repo, { files: [], coverage: true, timeoutMs, wholeProject: true });
  if (!result.ok || !result.lcovPath) throw new Error(`the baseline run failed:\n${result.stderr}\n${result.stdout}`);
  const map: CoverageMap = await readLcov(result.lcovPath, { cwd: repo.cwd });
  await discardCoverageDir(result.lcovPath);
  const files: FileLines = {};
  for (const [path, { lines }] of map) {
    files[path] = { total: lines.size, uncovered: [...lines].filter(([, hits]) => hits === 0).map(([line]) => line) };
  }
  const rows = await rankByValue({ repo, baseline: map, targets: [...map.keys()] });
  return { files, table: `${baselineSummaryText(repo.name, scopeCoverage(repo, map), "sources")}${valueTable(rows)}`, notice: result.notice };
}

export interface DemoRun {
  suite: Suite;
  before: Baseline;
  /** The sweep's targets under `--order gap`. */
  order: string[];
  summary: RunSummary;
  after: Baseline;
}

/** Run one suite of the demo on a temp copy, then remove it. */
export async function runDemo(suite: Suite): Promise<DemoRun> {
  const loaded = loadConfig(join(CHECKOUT, "fixtures", "covergen.fixtures.yaml"));
  // One model for both jobs, so the replay also answers repairs and nothing reaches the network.
  const config = { ...loaded, anthropic: { ...loaded.anthropic, repair_model: loaded.anthropic.generator_model } };
  const root = await mkdtemp(join(tmpdir(), "covergen-untested-demo-"));
  try {
    await cp(fixtureDir(suite), root, { recursive: true, filter: (src) => !/[\\/](\.covergen|node_modules|replies)$/.test(src) });
    await symlink(join(CHECKOUT, "node_modules"), join(root, "node_modules"), "dir");
    await writeFile(join(root, ".gitignore"), "node_modules\n.covergen/\n", "utf8");
    mustGit(["init", "--quiet", "--initial-branch=main"], root);
    mustGit(["add", "-A"], root);
    mustGit(["-c", "commit.gpgsign=false", "commit", "--quiet", "--no-verify", "-m", "fixture"], root);

    const repo: RepoConfig = { ...findRepo(config, suite), root, cwd: root };
    const log = createLogger({ level: "silent" });
    const timeoutMs = config.gate.baseline_timeout_ms;

    const before = await takeBaseline(repo, timeoutMs);
    const order = await sweepTargets({ config, repo, log, order: "gap", limit: 10 });
    const summary = await runPipeline({
      config,
      repo,
      targets: order.filter((path) => existsSync(replyPath(suite, path))),
      dryRun: false,
      log,
      backend: "api",
      apiKey: "not-a-key",
      wrapGenerator: () => replayGenerator(suite),
    });
    return { suite, before, order, summary, after: await takeBaseline(repo, timeoutMs) };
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
  for (const [path, { before: atFirst, after: atLast, left }] of Object.entries(UNTESTED[run.suite])) {
    const before = run.before.files[path];
    const after = run.after.files[path];
    const rank = run.order.indexOf(path);
    want(before?.total === atFirst && before.uncovered.length === atFirst, `${path}: 0 of ${atFirst} lines at first`);
    want(rank !== -1 && rank < run.order.indexOf(TESTED), `${path}: ranked above ${TESTED}`);
    want(run.summary.accepted.some((c) => c.segment.path === path), `${path}: a spec accepted`);
    want(
      after?.total === atLast && after.uncovered.join() === left.join(),
      `${path}: ${atLast - left.length} of ${atLast} lines at the end, uncovered: ${left.join(", ") || "none"}`,
    );
  }
  return missing;
}

/** What `main` prints. */
export function demoOutput(run: DemoRun): string {
  return [
    `## ${run.suite}, before: covergen baseline (the real runner)`,
    "",
    run.before.table,
    "## Targets, most uncovered lines first",
    "",
    ...run.order.map((path, i) => `${i + 1}. ${path}`),
    "",
    "## Generated specs (replayed generator), one line per verdict",
    "",
    ...run.summary.candidates.map((c) => {
      const lines = c.delta?.newlyCovered.length ?? 0;
      const bugs = `${c.mutation?.killed ?? 0} of ${c.mutation?.tried ?? 0} planted bugs caught`;
      return `${c.status} ${c.specPath}: ${lines} lines newly covered, ${bugs}${c.lastError ? ` (${c.lastError})` : ""}`;
    }),
    "",
    "## After: covergen baseline",
    "",
    run.after.table,
    ...Object.keys(UNTESTED[run.suite]).map((path) => {
      const { total, uncovered } = run.after.files[path] ?? { total: 0, uncovered: [] };
      return `${path}: ${total - uncovered.length} of ${total} lines covered, uncovered: ${uncovered.join(", ") || "none"}`;
    }),
    "",
  ].join("\n");
}

/** The workspace fixture, the entry of its package with no test file, and the entry of the package that imports it. */
export const WORKSPACE = "untested-bun-workspace";
export const NO_TESTS = "untested-bun-pricing";
export const HAS_TESTS = "untested-bun-orders";
/** The lines that hold code in each file of the package with no test file. A canned reply covers all of them. */
export const WORKSPACE_UNTESTED: Record<string, number> = { "src/discount.ts": 4, "src/tax.ts": 5 };

export interface WorkspaceRun {
  /** The folder of the package with no test file, inside the temp copy. */
  folder: string;
  before: Baseline;
  /** Every warning the sweep logged. */
  said: string[];
  report: SweepReport;
  after: Baseline;
}

/** Sweep both packages of the workspace on a temp copy, as `sweep --all` does, then remove it. */
export async function runWorkspaceDemo(): Promise<WorkspaceRun> {
  const loaded = loadConfig(join(CHECKOUT, "fixtures", "covergen.fixtures.yaml"));
  // The realpath, since bun prints the folder it ran in with links resolved.
  const root = await realpath(await mkdtemp(join(tmpdir(), "covergen-untested-workspace-")));
  try {
    await cp(fixtureDir(WORKSPACE), root, { recursive: true, filter: (src) => !/[\\/](\.covergen|node_modules|replies)$/.test(src) });
    // The link an install puts there, so one package finds the other by name.
    await mkdir(join(root, "node_modules", "@fixture"), { recursive: true });
    await symlink(join(root, "packages", "pricing"), join(root, "node_modules", "@fixture", "pricing"), "dir");
    await writeFile(join(root, ".gitignore"), "node_modules\n.covergen/\n", "utf8");
    mustGit(["init", "--quiet", "--initial-branch=main"], root);
    mustGit(["add", "-A"], root);
    mustGit(["-c", "commit.gpgsign=false", "commit", "--quiet", "--no-verify", "-m", "fixture"], root);

    const entry = (name: string): RepoConfig => {
      const repo = findRepo(loaded, name);
      return { ...repo, root, cwd: join(root, "packages", basename(repo.cwd)), sweep: true };
    };
    const untested = entry(NO_TESTS);
    // The copy has no remote to bring it up to, and one model answers both jobs, as in `runDemo`.
    const config = {
      ...loaded,
      refresh_base: false,
      anthropic: { ...loaded.anthropic, repair_model: loaded.anthropic.generator_model },
      repos: [untested, entry(HAS_TESTS)],
    };
    const timeoutMs = config.gate.baseline_timeout_ms;
    const said: string[] = [];
    const log = pino({ level: "warn" }, { write: (line: string) => void said.push(String((JSON.parse(line) as { msg?: unknown }).msg)) });

    const before = await takeBaseline(untested, timeoutMs);
    const report = await sweepAll({
      config,
      log,
      order: "gap",
      limit: 10,
      dryRun: false,
      pr: false,
      limits: createLimits({}),
      runOne: (args) => runPipeline({ ...args, backend: "api", apiKey: "not-a-key", wrapGenerator: () => replayGenerator(WORKSPACE) }),
    });
    return { folder: untested.cwd, before, said, report, after: await takeBaseline(untested, timeoutMs) };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** Expected outcomes the workspace run did not produce, one line each. */
export function workspaceMissingOutcomes(run: WorkspaceRun): string[] {
  const missing: string[] = [];
  const want = (ok: boolean, what: string): void => {
    if (!ok) missing.push(what);
  };
  const row = (name: string) => run.report.repos.find((r) => r.repo === name);
  const about = (line: string | undefined): boolean => line !== undefined && line.includes("no test file") && line.includes(run.folder);
  const paths = Object.keys(WORKSPACE_UNTESTED);

  want(about(run.before.notice), `${NO_TESTS}: the baseline says the folder has no test file`);
  for (const [path, total] of Object.entries(WORKSPACE_UNTESTED)) {
    const before = run.before.files[path];
    const after = run.after.files[path];
    want(before?.total === total && before.uncovered.length === total, `${path}: 0 of ${total} lines at first`);
    want(after?.total === total && after.uncovered.length === 0, `${path}: ${total} of ${total} lines at the end`);
  }
  want(run.said.filter(about).length === 1, `${NO_TESTS}: the sweep says once that the folder has no test file`);
  want(row(NO_TESTS)?.status === "ran" && row(NO_TESTS)?.accepted === paths.length, `${NO_TESTS}: ${paths.length} first tests accepted`);
  want(row(HAS_TESTS)?.status === "ran", `${HAS_TESTS}: the package after it still ran`);
  want(run.after.notice === undefined, `${NO_TESTS}: no word about a missing test file at the end`);
  return missing;
}

/** What `main` prints for the workspace. The temp folder is shown as `<copy>`, since its name changes every run. */
export function workspaceOutput(run: WorkspaceRun): string {
  const copy = resolve(run.folder, "..", "..");
  const shown = (text: string): string => text.split(copy).join("<copy>");
  // The first line carries the wall time, which no two runs share.
  const [, ...rows] = reportLines(run.report).trimEnd().split("\n");
  return [
    `## ${WORKSPACE}, before: covergen baseline on ${NO_TESTS} (the real runner)`,
    "",
    ...(run.before.notice ? [`WARN ${shown(run.before.notice)}`] : []),
    run.before.table,
    "## Both packages through the loop `sweep --all` runs (replayed generator)",
    "",
    ...run.said.map((line) => `WARN ${shown(line)}`),
    ...rows,
    "",
    `## After: covergen baseline on ${NO_TESTS}`,
    "",
    ...(run.after.notice ? [`WARN ${shown(run.after.notice)}`] : []),
    run.after.table,
  ].join("\n");
}

async function main(): Promise<void> {
  const missing: string[] = [];
  for (const suite of SUITES) {
    const skipped = skipReason(suite);
    if (skipped !== undefined) {
      console.log(`## ${suite}: skipped, ${skipped}\n`);
      continue;
    }
    const run = await runDemo(suite);
    console.log(demoOutput(run));
    missing.push(...missingOutcomes(run).map((outcome) => `${suite} ${outcome}`));
  }
  const skipped = skipReason("untested-bun");
  if (skipped !== undefined) {
    console.log(`## ${WORKSPACE}: skipped, ${skipped}\n`);
  } else {
    const run = await runWorkspaceDemo();
    console.log(workspaceOutput(run));
    missing.push(...workspaceMissingOutcomes(run));
  }
  if (missing.length > 0) {
    console.error(`untested file demo: missing expected outcomes: ${missing.join("; ")}`);
    process.exitCode = 1;
  } else {
    console.log("untested file demo: every expected outcome was produced");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err: unknown) => {
    console.error(`untested file demo failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
