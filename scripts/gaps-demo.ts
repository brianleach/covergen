/**
 * The gaps demo: a suite that covers every line and still lets one planted bug
 * through, found by `covergen audit --gaps` and closed by `--gaps --fix`. No
 * model: the one reply is replayed from the fixture.
 *
 *   npm run demo:gaps
 *
 * Copies fixtures/audit-gaps to a temp directory (the checkout is never
 * written), links this checkout's node_modules into it, and commits it there
 * with a fixed synthetic identity so the dirty-spec refusal works as it does
 * in a real checkout. Then it lists the missed bugs with the real vitest, adds
 * a test for the one there is through the replay generator, and lists again.
 * Prints all three and exits 1 when any expected outcome is missing.
 */

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { cp, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { replayGenerator } from "../fixtures/audit-gaps/replay.js";
import { findRepo, loadConfig } from "../src/config.js";
import { gapsMarkdown, runGaps, type GapsReport } from "../src/gaps.js";
import { gapsFixLines, runGapsFix, type GapsFixArgs, type GapsFixSummary } from "../src/gaps-fix.js";
import { createLimits } from "../src/limits.js";
import { createLogger } from "../src/logger.js";
import type { RepoConfig } from "../src/types.js";

const CHECKOUT = resolve(import.meta.dirname, "..");
export const FIXTURE = join(CHECKOUT, "fixtures", "audit-gaps");
export const SOURCES = ["src/parking.ts", "src/receipt.ts"];
export const SPEC = "src/parking.test.ts";
/** The one bug nothing catches: it takes a fee of exactly 21 to see it. */
export const MISSED = "src/parking.ts#m5-numeric";
/** The case the replayed reply adds. */
export const ADDED = "stops a fee of exactly 21 at the daily limit";

export interface DemoRun {
  /** The suite as the fixture has it. */
  report: GapsReport;
  fix: GapsFixSummary;
  /** The suite with the added test. */
  after: GapsReport;
  /** How many times the generator was asked. */
  calls: number;
  /** Each source in the copy after everything ran. */
  sources: Record<string, string>;
  /** The spec in the copy after everything ran. */
  spec: string;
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

/** Canned replies that focus the file on the new case, each of which has to be refused. */
export const FOCUSED_REPLIES = {
  "it.only": join(FIXTURE, "replies-focused"),
  "describe.only": join(FIXTURE, "replies-focused-group"),
} as const;

/**
 * Canned replies whose focused case an existing case's name filter also runs,
 * and which covers everything the existing cases cover: by its own name, and by
 * the name of a block around it, which the case lister does not see.
 */
export const OVERLAP_REPLIES = {
  name: join(FIXTURE, "replies-overlap"),
  block: join(FIXTURE, "replies-overlap-group"),
} as const;

export interface DemoOptions {
  /** A directory of canned replies to use instead of the fixture's good one. */
  replies?: string;
  /** A gaps report of the untouched fixture, to skip finding it again. */
  report?: GapsReport;
}

/** Run the demo on a temp copy, then remove it. The second listing is skipped when nothing was added. */
export async function runDemo(opts: DemoOptions = {}): Promise<DemoRun> {
  const config = loadConfig(join(CHECKOUT, "fixtures", "covergen.fixtures.yaml"));
  const root = await mkdtemp(join(tmpdir(), "covergen-gaps-demo-"));
  try {
    await cp(FIXTURE, root, { recursive: true, filter: (src) => !/[\\/](\.covergen|node_modules)$/.test(src) });
    await symlink(join(CHECKOUT, "node_modules"), join(root, "node_modules"), "dir");
    await git(["init", "--quiet", "--initial-branch=main"], root);
    await git(["add", "--", "package.json", "vitest.config.ts", "src"], root);
    await git(["-c", "commit.gpgsign=false", "commit", "--quiet", "--no-verify", "-m", "fixture"], root);

    const repo: RepoConfig = { ...findRepo(config, "audit-gaps"), root, cwd: root };
    const log = createLogger({ level: "silent" });
    const gaps = (): Promise<GapsReport> => runGaps({ config, repo, log, limit: 0, limits: createLimits({}) });
    const report = opts.report ?? (await gaps());
    const replay = replayGenerator(opts.replies);
    const fix = await runGapsFix({
      config,
      repo,
      log,
      report,
      limits: createLimits({}),
      maxFixes: 10,
      generators: { generator: replay, repairer: replay } as unknown as GapsFixArgs["generators"],
    });
    const after = fix.written.length > 0 ? await gaps() : report;
    return {
      report,
      fix,
      after,
      calls: replay.calls.length,
      sources: Object.fromEntries(SOURCES.map((path) => [path, readFileSync(join(root, path), "utf8")])),
      spec: readFileSync(join(root, SPEC), "utf8"),
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** Expected outcomes the run did not produce, one line each. */
export function missingOutcomes({ report, fix, after, calls, sources, spec }: DemoRun): string[] {
  const missing: string[] = [];
  const want = (ok: boolean, what: string): void => {
    if (!ok) missing.push(what);
  };
  want(report.coverage.total > 0 && report.coverage.covered === report.coverage.total, "every source line covered");
  want(report.gaps.map((g) => g.id).join() === MISSED, `one bug missed: ${MISSED}`);
  want(report.caught > 0 && report.caught === report.planted - 1, "every other bug caught");
  want(fix.outcomes.length === 1 && fix.outcomes[0]?.status === "added" && fix.outcomes[0].case === ADDED, `one test added: ${ADDED}`);
  want(calls === 1, "one replayed reply, and no other generator call");
  const before = readFileSync(join(FIXTURE, SPEC), "utf8");
  want(spec.startsWith(before.trimEnd()) && spec.length > before.length && spec.includes(`it("${ADDED}"`), `${SPEC} kept as it was, with the new case after it`);
  want(after.planted === report.planted && after.gaps.length === 0 && after.caught === after.planted, "no bug missed with the added test");
  want(after.coverage.covered === report.coverage.covered && after.coverage.total === report.coverage.total, "coverage unchanged");
  for (const path of SOURCES) want(sources[path] === readFileSync(join(FIXTURE, path), "utf8"), `${path} put back`);
  return missing;
}

async function main(): Promise<void> {
  const run = await runDemo();
  console.log(gapsMarkdown(run.report));
  console.log("covergen audit --gaps --fix, with the reply replayed:\n");
  console.log(gapsFixLines(run.fix));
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
