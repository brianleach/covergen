/**
 * Runner registry. getRunner(name) returns the singleton adapter for rspec,
 * vitest, bun, jest, pytest, go, cargo or node-test.
 */

import type { RepoConfig, Runner, RunnerName } from "../types.js";
import { bunRunner } from "./bun.js";
import { cargoRunner } from "./cargo.js";
import { goRunner } from "./go.js";
import { jestRunner } from "./jest.js";
import { nodeTestRunner } from "./node-test.js";
import { pytestRunner } from "./pytest.js";
import { rspecRunner } from "./rspec.js";
import { vitestRunner } from "./vitest.js";

const runners: Record<RunnerName, Runner> = {
  rspec: rspecRunner,
  vitest: vitestRunner,
  bun: bunRunner,
  jest: jestRunner,
  pytest: pytestRunner,
  go: goRunner,
  cargo: cargoRunner,
  "node-test": nodeTestRunner,
};

export function getRunner(name: RunnerName): Runner {
  const runner = runners[name];
  if (!runner) throw new Error(`Unknown runner "${name}". Known: ${Object.keys(runners).join(", ")}`);
  return runner;
}

/** Explicit escape hatch for editing commands on a runner whose coverage is not proven. */
export const ALLOW_UNPROVEN_COVERAGE_ENV = "COVERGEN_ALLOW_UNPROVEN_COVERAGE";

/**
 * The refusal message for a command that edits tests on a runner whose coverage
 * is not proven, or undefined when the runner is proven or the user opted in.
 */
export async function coverageRefusal(
  runner: Runner,
  repo: RepoConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string | undefined> {
  if (env[ALLOW_UNPROVEN_COVERAGE_ENV] === "1") return undefined;
  const why = await runner.unprovenCoverage?.(repo);
  if (why === undefined) return undefined;
  return `refusing to edit tests in ${repo.name}: ${why} Set ${ALLOW_UNPROVEN_COVERAGE_ENV}=1 to override.`;
}

export { runCommand, withPrefix, coverageOutDir, resolveLcov, OUTPUT_CAP_BYTES } from "./exec.js";
export type { ExecFn, ExecOptions, ExecResult } from "./exec.js";
export { createRspecRunner, RSPEC_SIMPLECOV_SNIPPET } from "./rspec.js";
export { createVitestRunner } from "./vitest.js";
export { createBunRunner } from "./bun.js";
export { createJestRunner } from "./jest.js";
export { atLeast, createNodeTestRunner, filterLcov, nodeTestSettings, parseNodeVersion } from "./node-test.js";
export { createPytestRunner, covTargets, pytestSettings } from "./pytest.js";
export { createGoRunner, goSettings, packagesForFiles, parseGoVersion, parsePackageList, profileToLcov, resolveProfilePath } from "./go.js";
export { cargoSettings, cfgTestRanges, createCargoRunner, packageForFile, parsePackageDirs, stripCfgTests } from "./cargo.js";
