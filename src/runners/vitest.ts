/**
 * Vitest runner. lcov via @vitest/coverage-v8 flags on the command line;
 * COVERGEN_SOURCE narrows coverage.include to the file under test so the
 * delta stays attributable to it.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { RepoConfig, RunOptions, RunResult, Runner, TestCase } from "../types.js";
import { casesIn, jsCases } from "./cases.js";
import { coverageOutDir, resolveLcov, runCommand, withPrefix, type ExecFn } from "./exec.js";
import { escapeGlob } from "./glob.js";

const PROVIDERS = ["@vitest/coverage-v8", "@vitest/coverage-istanbul"] as const;
const DOM_ENVIRONMENTS = ["jsdom", "happy-dom"] as const;
const CONFIG_NAMES = ["vitest.config", "vite.config"] as const;
const CONFIG_EXTENSIONS = ["ts", "mts", "cts", "js", "mjs", "cjs"] as const;
/** Extensions that mean component files in every mainstream setup. */
const COMPONENT_EXTENSIONS = [".tsx", ".jsx"] as const;

function moduleBases(repo: RepoConfig): string[] {
  return [...new Set([repo.cwd, repo.root])];
}

function providerPaths(repo: RepoConfig): string[] {
  const out: string[] = [];
  for (const base of moduleBases(repo)) {
    for (const p of PROVIDERS) out.push(join(base, "node_modules", p));
  }
  return out;
}

/** Vitest releases from 1.1.0 up to, not including, 4.0.0. */
const WORKER_PER_CORE = /^(?:1\.[1-9]\d*|[23]\.\d+)\.\d+$/;

/**
 * The version of the vitest that `npx vitest` starts from `cwd`. npx takes the
 * nearest node_modules/.bin/vitest going up, and the package it links to sits
 * beside it. Undefined when there is none on the way up, or when its version
 * cannot be read.
 */
function npxVitestVersion(cwd: string): string | undefined {
  for (let dir = cwd; ; dir = dirname(dir)) {
    const modules = join(dir, "node_modules");
    if (existsSync(join(modules, ".bin", "vitest"))) {
      try {
        const { version } = JSON.parse(readFileSync(join(modules, "vitest", "package.json"), "utf8")) as { version?: unknown };
        return String(version);
      } catch {
        return undefined;
      }
    }
    if (dirname(dir) === dir) return undefined;
  }
}

/**
 * Whether exactly one file under `cwd` has `filter` in its path. Vitest reads a
 * file argument as a filter and runs every test file whose path contains it,
 * whatever the case, so `src/a.test.ts` also selects `src/a.test.tsx` and
 * `lib/src/a.test.ts`. node_modules and .git are the two folders vitest never
 * looks in. A tree that cannot be read counts as not one file.
 */
function namesOneFile(cwd: string, filter: string): boolean {
  const wanted = filter.toLocaleLowerCase();
  let matches = 0;
  const walk = (dir: string, rel: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (matches > 1) return;
      if (!entry.isDirectory()) {
        if (`${rel}${entry.name}`.toLocaleLowerCase().includes(wanted)) matches++;
      } else if (entry.name !== "node_modules" && entry.name !== ".git") {
        walk(join(dir, entry.name), `${rel}${entry.name}/`);
      }
    }
  };
  try {
    walk(cwd, "");
  } catch {
    return false;
  }
  return matches === 1;
}

/**
 * Whether this run can be given one worker without changing its result. From
 * 1.1.0 until 4.0.0 vitest starts a worker per core however few files it runs,
 * and --no-file-parallelism is the one flag all of those releases accept that
 * also holds when the repo's config sizes its own pool. One worker costs a
 * single file nothing. It does change a run of several files: they stop
 * running side by side, and with isolation off they share one module state. So
 * the answer is yes only for one argument that names one file, on a vitest
 * known to take the flag and to need it. Older releases reject the flag, newer
 * ones start workers as files need them, and a commandPrefix runs somewhere
 * this process cannot look.
 */
function oneWorkerIsEnough(repo: RepoConfig, files: string[]): boolean {
  const [file, ...others] = files;
  if (file === undefined || others.length > 0) return false;
  if (repo.commandPrefix?.length) return false;
  if (!WORKER_PER_CORE.test(npxVitestVersion(repo.cwd) ?? "")) return false;
  return namesOneFile(repo.cwd, file);
}

/** The first vitest or vite config in cwd, as text. */
function readVitestConfig(repo: RepoConfig): string | undefined {
  for (const name of CONFIG_NAMES) {
    for (const ext of CONFIG_EXTENSIONS) {
      const path = join(repo.cwd, `${name}.${ext}`);
      if (!existsSync(path)) continue;
      try {
        return readFileSync(path, "utf8");
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

/**
 * The configured test environment, or "node" when nothing sets one, which is
 * vitest's own default. Text matching rather than evaluation: loading a target
 * repo's config would run that repo's code inside covergen.
 */
export function configuredEnvironment(configText: string | undefined): string {
  if (configText === undefined) return "node";
  const match = /environment\s*:\s*["'`]([\w-]+)["'`]/.exec(configText);
  return match?.[1] ?? "node";
}

/**
 * A package with no DOM environment whose source globs still match component
 * files. Nothing detected this before, and component targets picked in that
 * state cannot pass however good the generated test is: they spend a full
 * generate plus every repair round and are rejected at the end.
 */
export function componentEnvironmentWarning(repo: RepoConfig): string | undefined {
  const globs = repo.sources.filter((pattern) => COMPONENT_EXTENSIONS.some((ext) => pattern.includes(ext)));
  if (globs.length === 0) return undefined;
  if (configuredEnvironment(readVitestConfig(repo)) !== "node") return undefined;
  const installed = DOM_ENVIRONMENTS.some((dom) => moduleBases(repo).some((base) => existsSync(join(base, "node_modules", dom))));
  if (installed) return undefined;
  return (
    `${repo.name}: vitest runs with environment "node" here and neither ${DOM_ENVIRONMENTS.join(" nor ")} is installed, ` +
    `so component targets matched by ${globs.join(", ")} cannot pass however good the generated test is. ` +
    `Install a DOM environment, or drop them with exclude: [${globs.map((g) => `"${g}"`).join(", ")}].`
  );
}

export function createVitestRunner(exec: ExecFn = runCommand): Runner {
  return {
    name: "vitest",

    async preflight(repo: RepoConfig): Promise<void> {
      const candidates = providerPaths(repo);
      if (candidates.some((p) => existsSync(p))) return;
      throw new Error(
        [
          `vitest preflight failed: no coverage provider installed for ${repo.name}.`,
          `Looked for ${PROVIDERS.join(" or ")} under ${moduleBases(repo)
            .map((base) => `${base}/node_modules`)
            .join(" and ")}.`,
          `Install one with:  npm i -D @vitest/coverage-v8`,
        ].join("\n"),
      );
    },

    async warnings(repo: RepoConfig): Promise<string[]> {
      const component = componentEnvironmentWarning(repo);
      return component ? [component] : [];
    },

    async listCases(repo: RepoConfig, specPath: string): Promise<TestCase[]> {
      return casesIn(repo, specPath, jsCases);
    },

    async run(repo: RepoConfig, opts: RunOptions): Promise<RunResult> {
      const args = ["npx", "vitest", "run", ...opts.files];
      // -t matches against the full name, so the `it` name alone selects the case
      // whatever describe blocks it sits in.
      if (opts.caseFilter) args.push("-t", opts.caseFilter);
      // A gate or audit run measures one spec file, repeatedly. Whole-project
      // baselines keep the default pool.
      if (oneWorkerIsEnough(repo, opts.files)) args.push("--no-file-parallelism");

      let lcovTarget: string | undefined;
      if (opts.coverage) {
        const dir = coverageOutDir(repo);
        lcovTarget = join(dir, "lcov.info");
        args.push(
          "--coverage",
          "--coverage.reporter=lcov",
          `--coverage.reportsDirectory=${dir}`,
          // The gate compares two runs of the same file, so instrumenting the whole project just
          // makes the lcov huge and the diff noisy: report only files the run actually touched.
          // A whole-project baseline needs the opposite, because a file with no test at all never
          // gets loaded and would otherwise be missing from the map instead of showing 0%.
          opts.wholeProject ? "--coverage.all=true" : "--coverage.all=false",
        );
        // COVERGEN_SOURCE is set by the gate to the source file under test, relative to cwd.
        // Narrowing coverage.include to it keeps the delta attributable to that one file even when
        // a candidate spec happens to exercise unrelated modules. The value is a glob, so a path
        // with a dynamic route segment in it has to be escaped or it matches nothing.
        const source = opts.env?.COVERGEN_SOURCE;
        if (source) args.push(`--coverage.include=${escapeGlob(source)}`);
      }

      const res = await exec(withPrefix(repo.commandPrefix, args), {
        cwd: repo.cwd,
        timeoutMs: opts.timeoutMs,
        env: opts.env,
      });

      let lcovPath: string | undefined;
      let stderr = res.stderr;
      if (lcovTarget) {
        const resolved = resolveLcov(lcovTarget);
        lcovPath = resolved.lcovPath;
        if (resolved.note) stderr += resolved.note;
      }

      return {
        ok: res.exitCode === 0,
        exitCode: res.exitCode,
        stdout: res.stdout,
        stderr,
        durationMs: res.durationMs,
        timedOut: res.timedOut,
        lcovPath,
      };
    },

    specPathFor(repo: RepoConfig, relSource: string): string {
      return repo.specPath(relSource);
    },
  };
}

export const vitestRunner: Runner = createVitestRunner();
