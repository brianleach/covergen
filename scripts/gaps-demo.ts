/**
 * The gaps demo: a suite that covers every line and still lets one planted bug
 * through, found by `covergen audit --gaps`. No model.
 *
 *   npm run demo:gaps
 *
 * Copies fixtures/audit-gaps to a temp directory (the checkout is never
 * written), links this checkout's node_modules into it, and runs the command
 * there with the real vitest. Prints the report and exits 1 when any expected
 * outcome is missing.
 */

import { readFileSync } from "node:fs";
import { cp, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { findRepo, loadConfig } from "../src/config.js";
import { gapsMarkdown, runGaps, type GapsReport } from "../src/gaps.js";
import { createLimits } from "../src/limits.js";
import { createLogger } from "../src/logger.js";
import type { RepoConfig } from "../src/types.js";

const CHECKOUT = resolve(import.meta.dirname, "..");
export const FIXTURE = join(CHECKOUT, "fixtures", "audit-gaps");
export const SOURCES = ["src/parking.ts", "src/receipt.ts"];
/** The one bug nothing catches: it takes a fee of exactly 21 to see it. */
export const MISSED = "src/parking.ts#m5-numeric";

export interface DemoRun {
  report: GapsReport;
  /** Each source in the copy after the run. */
  sources: Record<string, string>;
}

/** Run the demo on a temp copy, then remove it. */
export async function runDemo(): Promise<DemoRun> {
  const config = loadConfig(join(CHECKOUT, "fixtures", "covergen.fixtures.yaml"));
  const root = await mkdtemp(join(tmpdir(), "covergen-gaps-demo-"));
  try {
    await cp(FIXTURE, root, { recursive: true, filter: (src) => !/[\\/](\.covergen|node_modules)$/.test(src) });
    await symlink(join(CHECKOUT, "node_modules"), join(root, "node_modules"), "dir");
    const repo: RepoConfig = { ...findRepo(config, "audit-gaps"), root, cwd: root };
    const report = await runGaps({ config, repo, log: createLogger({ level: "silent" }), limit: 0, limits: createLimits({}) });
    return { report, sources: Object.fromEntries(SOURCES.map((path) => [path, readFileSync(join(root, path), "utf8")])) };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** Expected outcomes the run did not produce, one line each. */
export function missingOutcomes({ report, sources }: DemoRun): string[] {
  const missing: string[] = [];
  const want = (ok: boolean, what: string): void => {
    if (!ok) missing.push(what);
  };
  want(report.coverage.total > 0 && report.coverage.covered === report.coverage.total, "every source line covered");
  want(report.gaps.map((g) => g.id).join() === MISSED, `one bug missed: ${MISSED}`);
  want(report.caught > 0 && report.caught === report.planted - 1, "every other bug caught");
  for (const path of SOURCES) want(sources[path] === readFileSync(join(FIXTURE, path), "utf8"), `${path} put back`);
  return missing;
}

async function main(): Promise<void> {
  const run = await runDemo();
  console.log(gapsMarkdown(run.report));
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
