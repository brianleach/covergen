/**
 * bun test runner. lcov via --coverage-reporter=lcov into a per-run directory.
 * No extra dependency is needed in the target repo. bun has no coverage include
 * flag, so COVERGEN_SOURCE narrows the lcov after the run instead.
 *
 * bun reports only the files a test loaded, so a whole-project run adds the source
 * files it left out, at 0%, and every record is cut down to the lines that hold code,
 * both as on node:test (`measured-lines.ts`).
 */

import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { globToRegExp } from "../git.js";
import { normalizePath } from "../lcov.js";
import type { RepoConfig, RunOptions, RunResult, Runner, TestCase } from "../types.js";
import { casesIn, escapeRegExp, jsCases } from "./cases.js";
import { coverageOutDir, resolveLcov, runCommand, withPrefix, type ExecFn } from "./exec.js";
import { addUnloadedFiles, correctLines } from "./measured-lines.js";

/**
 * Keep only the lcov record for `source`, relative to cwd. bun reports every file the spec
 * loaded, so without this a candidate that imports a second module gets that module's lines
 * counted toward the target's delta. vitest and jest narrow with a coverage include glob;
 * bun offers no such flag (bunfig.toml can only ignore paths), so the record is matched on
 * its normalized path instead, which needs no glob escaping.
 */
function narrowLcov(lcovPath: string, source: string, cwd: string): void {
  const target = normalizePath(source, { cwd });
  const records = readFileSync(lcovPath, "utf8").split(/^end_of_record\r?$/m);
  const kept = records.filter((record) => {
    const sf = /^SF:(.*)$/m.exec(record)?.[1];
    return sf !== undefined && normalizePath(sf, { cwd }) === target;
  });
  writeFileSync(lcovPath, kept.map((record) => `${record.replace(/^\r?\n/, "")}end_of_record\n`).join(""));
}

/**
 * The oldest bun this runner's line coverage is proven on. bun 1.3.7 marks a
 * line of a function the run never called as covered, and the audit then spends
 * its planted bugs there instead of on the lines the case runs.
 */
const PROVEN_BUN = "1.4.5";

/** What to tell someone whose `bun --version` printed `version`, or undefined from PROVEN_BUN on. */
export function unprovenBun(version: string): string | undefined {
  // The version can sit anywhere in the output: wrappers print a banner first,
  // and some print a v prefix. No version at all leaves nothing to warn about.
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!m) return undefined;
  const rank = Number(m[1]) * 1e6 + Number(m[2]) * 1e3 + Number(m[3]);
  const proven = PROVEN_BUN.split(".").map(Number);
  const provenRank = proven[0]! * 1e6 + proven[1]! * 1e3 + proven[2]!;
  if (rank >= provenRank) return undefined;
  return (
    `bun ${m[0]} is older than ${PROVEN_BUN}, the oldest bun whose line coverage is proven here. ` +
    "bun 1.3.7 reports lines a test never ran as covered, which can change an audit verdict. Upgrade bun."
  );
}

/** `coveragePathIgnorePatterns = "..."` or a list of them, comments between entries allowed. */
const IGNORE_SETTING = /^[^\S\n]*coveragePathIgnorePatterns\s*=\s*(\[(?:\s|,|#.*|"[^"\n]*"|'[^'\n]*')*\]|"[^"\n]*"|'[^'\n]*')/m;

/**
 * Whether the repo's bunfig.toml keeps a file out of coverage. bun leaves such a file
 * out even when a test loads it, so at 0% it would be a target no test can improve.
 */
function ignoredByBunfig(cwd: string): (path: string) => boolean {
  let text: string;
  try {
    text = readFileSync(join(cwd, "bunfig.toml"), "utf8");
  } catch {
    return () => false;
  }
  const setting = IGNORE_SETTING.exec(text)?.[1] ?? "";
  const patterns = [...setting.matchAll(/#.*|"([^"\n]*)"|'([^'\n]*)'/g)].flatMap((m) => m[1] ?? m[2] ?? []).map(globToRegExp);
  return (path) => patterns.some((re) => re.test(path));
}

/** The other two test file names bun runs. The rest are never sources for any runner (`isTestFile`). */
const UNDERSCORE_TEST = /_(?:test|spec)\.[cm]?[jt]sx?$/;

/** True when `path` goes through a link. bun reports the real path only, so the link would stay at 0%. */
function isLinked(cwd: string, path: string): boolean {
  try {
    return normalizePath(relative(realpathSync(cwd), realpathSync(join(cwd, path)))) !== path;
  } catch {
    return false;
  }
}

/** The files bun never reports even when a test loads them, which no test could raise. */
function neverReported(repo: RepoConfig): (path: string) => boolean {
  const ignored = ignoredByBunfig(repo.cwd);
  return (path) => UNDERSCORE_TEST.test(path) || ignored(path) || isLinked(repo.cwd, path);
}

/**
 * bun's own words for a run that was given no file name and found no test file in its
 * folder. It has two wordings for the one case: the first for a person, the second when
 * its environment says a coding agent started it (`AGENT` or `CLAUDECODE` set).
 */
const NO_TEST_FILES = /^(?:No tests found!$|error: 0 test files matching )/m;

export function createBunRunner(exec: ExecFn = runCommand): Runner {
  return {
    name: "bun",

    async preflight(repo: RepoConfig): Promise<void> {
      const res = await exec(withPrefix(repo.commandPrefix, ["bun", "--version"]), {
        cwd: repo.cwd,
        timeoutMs: 60_000,
      });
      if (res.exitCode !== 0) {
        throw new Error(
          [
            `bun preflight failed in ${repo.cwd}: \`bun --version\` exited ${res.exitCode}.`,
            res.stderr.trim() || res.stdout.trim(),
            "Install bun (https://bun.sh) or set command_prefix if the suite runs inside a container.",
          ]
            .filter(Boolean)
            .join("\n"),
        );
      }
    },

    async warnings(repo: RepoConfig): Promise<string[]> {
      const res = await exec(withPrefix(repo.commandPrefix, ["bun", "--version"]), { cwd: repo.cwd, timeoutMs: 60_000 });
      const old = unprovenBun(res.stdout);
      return old ? [old] : [];
    },

    async unprovenCoverage(repo: RepoConfig): Promise<string | undefined> {
      const res = await exec(withPrefix(repo.commandPrefix, ["bun", "--version"]), { cwd: repo.cwd, timeoutMs: 60_000 });
      return unprovenBun(res.stdout);
    },

    async listCases(repo: RepoConfig, specPath: string): Promise<TestCase[]> {
      return casesIn(repo, specPath, jsCases);
    },

    async run(repo: RepoConfig, opts: RunOptions): Promise<RunResult> {
      const args = ["bun", "test", ...opts.files];
      // -t takes a regex matched against the full name, describe blocks included,
      // so the escaped `it` name is left unanchored to select the case wherever it sits.
      if (opts.caseFilter) args.push("-t", escapeRegExp(opts.caseFilter));

      let lcovTarget: string | undefined;
      if (opts.coverage) {
        const dir = coverageOutDir(repo);
        // bun writes lcov.info inside --coverage-dir.
        lcovTarget = join(dir, "lcov.info");
        args.push("--coverage", "--coverage-reporter=lcov", `--coverage-dir=${dir}`);
      }

      const res = await exec(withPrefix(repo.commandPrefix, args), {
        cwd: repo.cwd,
        timeoutMs: opts.timeoutMs,
        env: opts.env,
      });

      let lcovPath: string | undefined;
      let stderr = res.stderr;
      let noTests = false;
      if (lcovTarget) {
        // A passing suite that loads no source file makes bun write no lcov at all. Behind
        // a command prefix a missing file can also be one the container kept, so it stays missing.
        const measurable = opts.wholeProject === true && !repo.commandPrefix?.length && !existsSync(lcovTarget);
        // A folder with no test file at all exits 1 and writes none either. That is a package
        // waiting for its first test, not a broken suite, and bun's message is the only thing
        // that tells it from a preload that threw or a bunfig.toml bun could not read.
        noTests = measurable && opts.files.length === 0 && res.exitCode !== 0 && !res.timedOut && NO_TEST_FILES.test(res.stderr);
        if (measurable && (res.exitCode === 0 || noTests)) writeFileSync(lcovTarget, "");
        const resolved = resolveLcov(lcovTarget);
        lcovPath = resolved.lcovPath;
        if (resolved.note) stderr += resolved.note;
        const source = opts.env?.COVERGEN_SOURCE;
        if (lcovPath && source) narrowLcov(lcovPath, source, repo.cwd);
        if (lcovPath) {
          correctLines(lcovPath, repo.cwd);
          if (opts.wholeProject) await addUnloadedFiles(lcovPath, repo, neverReported(repo));
        }
      }

      return {
        // Nothing failed when there was nothing to run: a false here reads as a failing suite.
        ok: res.exitCode === 0 || noTests,
        exitCode: res.exitCode,
        stdout: res.stdout,
        stderr,
        durationMs: res.durationMs,
        timedOut: res.timedOut,
        lcovPath,
        ...(noTests
          ? { notice: `bun found no test file in ${repo.cwd}, so every source file there is listed at 0%. Tests kept in another folder are not counted for this entry.` }
          : {}),
      };
    },

    specPathFor(repo: RepoConfig, relSource: string): string {
      return repo.specPath(relSource);
    },
  };
}

export const bunRunner: Runner = createBunRunner();
