/**
 * One run, end to end: preflight, baseline coverage, generate, gate, repair,
 * emit, persist state.
 *
 * Two ordering rules matter and are load-bearing:
 *  - gate evaluations run sequentially, because each one splices a candidate
 *    into the repo working tree and runs the suite. Two at once corrupt each
 *    other's tree and each other's coverage numbers.
 *  - generation for the segments of one file runs concurrently, because it is
 *    pure network latency and touches nothing on disk.
 */

import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { listSources, treeFingerprint } from "./git.js";
import { copyFile, mkdir, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname, extname, join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";
import { putBack, snapshot, stoppable, stoppableGenerators, Stopped, watched, type AbortWatch, type Guarded } from "./abort.js";
import { asidesOf, type Asides } from "./aside.js";
import type { Config } from "./config.js";
import { generatorBackend, priceTable, stateDirFor } from "./config.js";
import { journalId, journalPath, newJournal, rawHash, rawHashNow, specFileHash, writeJournal, type JournalStatus } from "./journal.js";
import { countLines, specFileFull } from "./chunk.js";
import { claudeExec, createClaudeCodeGenerator, preflightClaudeCode } from "./claude-code.js";
import { runCost } from "./cost.js";
import { applyAccepted, prBody } from "./emit.js";
import { createGenerator, dedupeCandidates, type Generator } from "./generate.js";
import { createOpenAICompatibleGenerator, preflightOpenAICompatible } from "./openai-compatible.js";
import { evaluate, tailOf } from "./gate.js";
import { discardCoverageDir, mergeCoverage, readLcov } from "./lcov.js";
import { ceilingHit, totalTokens, type RunLimits } from "./limits.js";
import { warnAlways, type Logger } from "./logger.js";
import { buildPromptBlocks, findNearestSpec, loadIdiomPack } from "./prompt.js";
import { repairLoop } from "./repair.js";
import { ruleViolations, rulesText, verdictFor } from "./rules.js";
import { getRunner } from "./runners/index.js";
import { failingCrates } from "./runners/cargo.js";
import { runCommand } from "./runners/exec.js";
import { scopeCoverage } from "./scope.js";
import { buildSegments } from "./segments.js";
import { rankByValue } from "./value.js";
import { freezableHashes, loadState, recordRun, saveState, skipSet } from "./state.js";
import type {
  Candidate,
  CoverageMap,
  FileCoverage,
  GateResult,
  GeneratorBackend,
  RepoConfig,
  RunResult,
  RunSummary,
  Runner,
  Segment,
} from "./types.js";

/**
 * A run that gated every candidate and then failed anyway, which today means the
 * accepted specs passed alone and not together, so all of them were rolled back.
 *
 * The summary rides along with the error because the gate had already decided
 * every candidate: last-run.md names each rejection and its reason, and a report
 * built from the error alone would say the repo did nothing at all.
 */
export class RunFailed extends Error {
  readonly summary: RunSummary;

  constructor(message: string, summary: RunSummary) {
    super(message);
    this.name = "RunFailed";
    this.summary = summary;
  }
}

export interface PipelineArgs {
  config: Config;
  repo: RepoConfig;
  /** Source paths relative to repo.cwd. */
  targets: string[];
  dryRun: boolean;
  /** Baseline only the target's own spec instead of the whole suite. */
  fast?: boolean;
  log: Logger;
  /** Anthropic key, passed straight to the client so it never enters process.env. */
  apiKey?: string;
  /** Ignore a cached whole-suite baseline and run the suite again. */
  refreshBaseline?: boolean;
  /** HEAD when the sweep started, recorded in the journal so the PR can be cut from it. */
  baseSha?: string;
  /**
   * Run-wide ceilings, shared with every other repo in the same sweep. Checked
   * before each target, so the candidate in flight always finishes.
   */
  limits?: RunLimits;
  /**
   * The command's signal watch, which the command releases. Defaults to one of the
   * run's own, listening on SIGINT, SIGTERM and SIGHUP.
   */
  abort?: AbortWatch;
  /** Backend for this run, over the config and COVERGEN_GENERATOR. Set by `compare`. */
  backend?: GeneratorBackend;
  /** Wraps the generator once it is built, so `compare` can count calls and failures. */
  wrapGenerator?: (generator: Generator) => Generator;
  /**
   * false leaves state.json as the run found it, so one `compare` run's frozen
   * hashes cannot skip the next generator's candidates. Default true.
   */
  saveState?: boolean;
  /** Write tests only for these lines, the ones a change touched and no test runs. */
  changed?: ChangedScope;
}

/** What an `audit --gaps --changed-since --fix` run asks of the pipeline. */
export interface ChangedScope {
  /** The ref as given, for the journal. */
  since: string;
  /** The lines to write tests for, by path relative to repo.cwd. */
  lines: ReadonlyMap<string, readonly number[]>;
  /** Segments the generator is asked about at most, over every target. */
  maxSegments: number;
  /**
   * The raw hash of every spec the run may write, taken when it was found with
   * nothing uncommitted in it, undefined for one that is not there. A spec that
   * holds anything else by the time a test goes in has a person's edit in it.
   */
  specs: ReadonlyMap<string, string | undefined>;
}

/**
 * The coverage a segment is cut from when a run is about some lines only: those
 * lines, at no hits. A file the baseline never reported has no record to hold
 * them, so they are taken as they are.
 */
function onlyLines(path: string, file: FileCoverage | undefined, lines: readonly number[]): FileCoverage {
  return { path, lines: new Map(lines.filter((line) => file === undefined || file.lines.get(line) === 0).map((line) => [line, 0])) };
}

/** The spec an existing test of `target` is in, and the one a new test goes to. */
export async function specForTarget(repo: RepoConfig, target: string, exists: (rel: string) => boolean): Promise<{ nearest?: string; spec: string }> {
  const nearest = await findNearestSpec(repo, target, exists);
  // A template the config states wins; the nearest spec is then only the
  // prompt's style example.
  return { nearest, spec: repo.specTemplateExplicit ? repo.specPath(target) : (nearest ?? repo.specPath(target)) };
}

const emptyTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** Bump when the content of a whole-suite baseline changes, to invalidate cached files. */
const BASELINE_SCHEMA = "v4";

/**
 * Identity of one config entry for baseline caching. Two entries can share a
 * monorepo `root` while pointing at different packages, and a baseline describes
 * the package it ran in, not the root: cwd, runner, command prefix and the
 * source globs all change what a whole-suite run reports. The cache stays under
 * the root state dir and this key namespaces the file name per entry, so
 * sibling packages never read each other's coverage. cwd goes in relative to
 * root so the key survives a checkout at a different absolute path.
 */
export function baselineEntryKey(repo: RepoConfig): string {
  const cwd = (relative(repo.root, repo.cwd).replaceAll("\\", "/") || ".").replace(/\/+$/, "");
  const parts = JSON.stringify([cwd, repo.runner, repo.commandPrefix ?? [], repo.sources, repo.exclude ?? [], repo.nodeTest]);
  return createHash("sha256").update(parts).digest("hex").slice(0, 12);
}

/**
 * Second line of defence behind the cache key: count how many of the entry's own
 * source files the cached map actually mentions. A baseline that knows fewer
 * than half of them is describing something else (a stale layout, or a file
 * written before the key covered an entry's identity), so it is refreshed
 * rather than trusted. An entry whose globs match nothing is not checked.
 */
export async function cachedBaselineFits(
  repo: RepoConfig,
  cached: CoverageMap,
): Promise<{ ok: boolean; matched: number; total: number }> {
  const sources = await listSources(repo).catch(() => [] as string[]);
  if (sources.length === 0) return { ok: true, matched: 0, total: 0 };
  let matched = 0;
  for (const rel of sources) if (cached.has(rel)) matched += 1;
  return { ok: matched * 2 >= sources.length, matched, total: sources.length };
}

/** Tokens a generator reports, zeros when it reports none or the call throws. */
export function readUsage(generator: { usage?: () => unknown }): RunSummary["tokens"] {
  try {
    const raw = generator.usage?.() as Partial<RunSummary["tokens"]> | undefined;
    if (!raw) return { ...emptyTokens };
    return {
      input: raw.input ?? 0,
      output: raw.output ?? 0,
      cacheRead: raw.cacheRead ?? 0,
      cacheWrite: raw.cacheWrite ?? 0,
    };
  } catch {
    return { ...emptyTokens };
  }
}

function sumUsage(a: RunSummary["tokens"], b?: RunSummary["tokens"]): RunSummary["tokens"] {
  if (!b) return a;
  return { input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite };
}

/**
 * Map with at most `limit` calls in flight, results in input order. Limit 0 is no
 * limit, which is what the API backend wants. The subscription backend caps it:
 * headless runs share one usage window with every other session on the account.
 */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  if (limit <= 0 || limit >= items.length) return Promise.all(items.map(fn));
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let i = next; i < items.length; i = next) {
      next = i + 1;
      out[i] = await fn(items[i] as T);
    }
  };
  await Promise.all(Array.from({ length: limit }, worker));
  return out;
}

async function baselineRun(
  repo: RepoConfig,
  runner: Runner,
  files: string[],
  timeoutMs: number,
): Promise<RunResult> {
  // An empty file list is the whole-suite baseline, and it has to see files no test
  // loads: a source file with no spec at all is exactly what generation is for, and a
  // runner that reports only loaded files leaves it out of the map, so segments.ts
  // finds no uncovered lines and the target is skipped. A fast-mode baseline names the
  // target's own spec and stays narrow.
  return runner.run(repo, { files, coverage: true, timeoutMs, wholeProject: files.length === 0 });
}

/**
 * Keep every candidate's final code on disk, accepted or not, named by status and
 * hash. This is what a dry run leaves behind for review, and what a rejected
 * candidate leaves behind for debugging the prompt.
 */
async function writeCandidateFiles(dir: string, candidates: Candidate[]): Promise<void> {
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  for (const c of candidates) {
    const ext = extname(c.specPath) || ".txt";
    const header = [
      `status: ${c.status}`,
      `spec: ${c.specPath}`,
      `source: ${c.segment.path} lines ${c.segment.startLine}-${c.segment.endLine}` +
        (c.segment.symbol ? ` (${c.segment.symbol})` : ""),
      `attempts: ${c.attempts}`,
      c.delta ? `newly covered: ${c.delta.newlyCovered.join(", ")}` : undefined,
      c.lastError ? `last error: ${c.lastError.split("\n")[0]}` : undefined,
    ]
      .filter(Boolean)
      .map((line) => (ext === ".rb" ? `# ${line}` : `// ${line}`))
      .join("\n");
    await writeFile(join(dir, `${c.status}-${c.hash.slice(0, 12)}${ext}`), `${header}\n\n${c.code}\n`, "utf8");
  }
}

/** Lines in a spec file as it stands on disk, 0 when the run has not created it yet. */
async function specFileLines(cwd: string, specPath: string): Promise<number> {
  const abs = resolve(cwd, specPath);
  if (!existsSync(abs)) return 0;
  return countLines(await readFile(abs, "utf8").catch(() => ""));
}

/**
 * Persist an accepted whole-file candidate at its spec path.
 *
 * The gate deletes any spec file it had to create, so without this write the
 * file the run just proved out would not exist, and every later segment of the
 * same target would have to be another whole file. Writing it here lets those
 * segments be regenerated as appendable blocks instead.
 *
 * Returns the directories this call created, shallowest first, so a dry run can
 * take them back out.
 */
function writeCreatedSpec(cwd: string, specPath: string, content: string): string[] {
  const abs = resolve(cwd, specPath);
  const parent = dirname(abs);
  const created: string[] = [];
  for (let dir = parent; !existsSync(dir) && dir !== dirname(dir); dir = dirname(dir)) created.unshift(dir);
  mkdirSync(parent, { recursive: true });
  writeFileSync(abs, content);
  return created;
}

/** Restore touched specs to their pre-run contents. Best effort: a non-empty created dir is left alone. */
async function restoreSpecs(originals: Map<string, Guarded>, touched: Iterable<string>, dirs: string[], log: Logger, written: ReadonlyMap<string, string>, asides?: Asides): Promise<void> {
  for (const spec of touched) {
    const original = originals.get(spec);
    const content = written.get(spec);
    if (original) putBack({ ...original, ...(asides && content !== undefined ? { spliced: { content, aside: asides.keeperOf(spec) } } : {}) });
    log.info({ spec }, "restored spec file after run rollback");
  }
  for (const dir of [...new Set(dirs)].reverse()) await rmdir(dir).catch(() => {});
}

/** Prove the combined emitted specs still pass together and satisfy repo validation. */
async function verifyAcceptedOutput(
  repo: RepoConfig,
  runner: Runner,
  specs: string[],
  opts: { k: number; timeoutMs: number },
  watch: AbortWatch,
): Promise<void> {
  if (specs.length === 0) return;

  for (let i = 0; i < opts.k; i += 1) {
    const result = await runner.run(repo, { files: specs, coverage: false, timeoutMs: opts.timeoutMs });
    if (!result.ok) {
      throw new Error(
        `combined accepted specs failed on run ${i + 1} of ${opts.k}:\n${tailOf(result) ?? `exit ${result.exitCode}`}`,
      );
    }
  }

  for (const cmd of repo.validate ?? []) {
    const full = [...(repo.commandPrefix ?? []), ...cmd];
    const result = await runCommand(full, { cwd: repo.cwd, timeoutMs: opts.timeoutMs });
    watch.check();
    if (result.exitCode !== 0) {
      const output = [result.stderr, result.stdout].filter(Boolean).join("\n").trim().split("\n").slice(-60).join("\n");
      throw new Error(`combined accepted specs failed validation (${cmd.join(" ")}):\n${output || `exit ${result.exitCode}`}`);
    }
  }
}

/**
 * The section appended to last-run.md when the combined verification fails. The
 * body above it lists accepted tests that are no longer on disk, so it has to say
 * why they are gone.
 */
function revertedNote(reason: string): string {
  return [
    "",
    "## Reverted",
    "",
    "Every test listed above passed the gate on its own, and then the accepted specs",
    "failed when run together. Nothing this run wrote was kept: the spec files are back",
    "to their pre-run contents, so the checkout is as clean as it was found.",
    "",
    "```",
    reason,
    "```",
    "",
  ].join("\n");
}

/** Mark lines as hit in place so the next gate sees them as already covered. */
function markCovered(map: CoverageMap, path: string, lines: number[]): void {
  if (lines.length === 0) return;
  const file = map.get(path) ?? { path, lines: new Map<number, number>() };
  for (const line of lines) file.lines.set(line, Math.max(1, file.lines.get(line) ?? 0));
  map.set(path, file);
}

interface BaselineArgs {
  config: Config;
  repo: RepoConfig;
  runner: Runner;
  log: Logger;
  /** Fast mode baselines only the listed specs and is never cached. */
  fast: boolean;
  baselineFiles: string[];
  refresh?: boolean;
  /** Leave the runner's notice unsaid: the run that follows a target ordering says it. */
  quiet?: boolean;
}

/**
 * The baseline coverage map for a run. A whole-suite baseline is slow and
 * depends only on the tree and the entry that ran it, so it is cached under the
 * root state dir keyed by HEAD plus dirty working-tree contents plus the entry
 * key, and sanity checked against the entry's own sources before it is trusted.
 */
async function loadBaseline(args: BaselineArgs): Promise<CoverageMap> {
  const { config, repo, runner, log, fast, baselineFiles } = args;
  const cacheDir = join(stateDirFor(config, repo), "baseline");
  const fingerprint = fast
    ? undefined
    : await treeFingerprint(repo.root, { exclude: [config.state_dir] }).catch(() => undefined);
  // BASELINE_SCHEMA changes whenever what goes into a baseline changes, so a cached
  // file written by an older shape is ignored rather than silently reused. The entry
  // key keeps two entries under one root from sharing a file.
  const cachePath = fingerprint
    ? join(cacheDir, `${fingerprint}-${baselineEntryKey(repo)}-${BASELINE_SCHEMA}.lcov`)
    : undefined;

  if (cachePath && !args.refresh && existsSync(cachePath)) {
    const cached = await readLcov(cachePath, { cwd: repo.cwd });
    const fit = await cachedBaselineFits(repo, cached);
    if (fit.ok) {
      log.info({ repo: repo.name, files: cached.size, cachePath }, "baseline coverage loaded from cache");
      return cached;
    }
    log.warn(
      { repo: repo.name, cachePath, matched: fit.matched, sources: fit.total },
      "cached baseline covers too few of this entry's sources, running the suite again",
    );
  }

  const timeoutMs = fast ? config.gate.timeout_ms : config.gate.baseline_timeout_ms;
  const baselineResult = await baselineRun(repo, runner, baselineFiles, timeoutMs);
  if (!baselineResult.lcovPath) {
    const tail = `${baselineResult.stderr}\n${baselineResult.stdout}`.trim().split("\n").slice(-40).join("\n");
    throw new Error(
      `baseline run produced no lcov for ${repo.name} (exit ${baselineResult.exitCode}). ` +
        `Check that the coverage reporter is wired up. Runner output:\n${tail}`,
    );
  }
  // A baseline that measured everything but had a failing test somewhere is a
  // warning, not a wall. The gate judges each candidate against its own source's
  // lines, so a red test in a crate or package nobody is sweeping changes
  // nothing about that judgement, and dying here strands the whole run.
  if (!baselineResult.ok) {
    const crates = repo.runner === "cargo" ? failingCrates(`${baselineResult.stdout}\n${baselineResult.stderr}`) : [];
    log.warn(
      { repo: repo.name, exitCode: baselineResult.exitCode, crates },
      crates.length > 0
        ? `baseline suite has failing tests in ${crates.join(", ")}; coverage is used as measured. Narrow cargo.packages to the crates covergen sweeps if that crate is not one of them.`
        : "baseline suite has failing tests; coverage is used as measured",
    );
  }
  if (baselineResult.notice && !args.quiet) warnAlways(log, { repo: repo.name }, baselineResult.notice);
  const baseline = await readLcov(baselineResult.lcovPath, { cwd: repo.cwd });
  // A cached baseline is loaded without a word, so one that carries a notice is measured each time.
  if (cachePath && !baselineResult.notice) {
    // A cache write failure must never fail the run.
    try {
      await mkdir(cacheDir, { recursive: true });
      await copyFile(baselineResult.lcovPath, cachePath);
    } catch (err) {
      log.warn({ cachePath, err: String(err) }, "could not cache baseline");
    }
  }
  await discardCoverageDir(baselineResult.lcovPath);
  log.info(
    { repo: repo.name, files: baseline.size, fast, durationMs: baselineResult.durationMs, cached: Boolean(cachePath) },
    "baseline coverage parsed",
  );
  return baseline;
}

/**
 * True when this repo has ever had a whole-suite baseline cached, whatever tree
 * state it described. The file proves a real coverage run worked here once,
 * which is the same thing a runner's smoke run proves and rather more of it.
 */
export function hasBaselineCache(config: Config, repo: RepoConfig): boolean {
  const cacheDir = join(stateDirFor(config, repo), "baseline");
  try {
    return readdirSync(cacheDir).some((name) => name.endsWith(".lcov"));
  } catch {
    return false;
  }
}

/**
 * Preflight before a run: deep the first time covergen touches a repo, cheap
 * once a cached baseline exists. The smoke coverage run costs a build and a
 * coverage pass on every invocation, and after the first baseline it re-proves
 * something already on disk.
 */
export async function preflightRepo(args: { config: Config; repo: RepoConfig; runner: Runner; log: Logger }): Promise<void> {
  const { config, repo, runner, log } = args;
  const deep = !hasBaselineCache(config, repo);
  await runner.preflight(repo, { deep });
  log.debug({ repo: repo.name, runner: repo.runner, deep }, "preflight ok");
}

/** Uncovered lines for one cwd-relative path, or -1 when the baseline has no data for it. */
function uncoveredCount(baseline: CoverageMap, path: string): number {
  const file = baseline.get(path);
  if (!file) return -1;
  let uncovered = 0;
  for (const hits of file.lines.values()) if (hits === 0) uncovered += 1;
  return uncovered;
}

export interface OrderArgs {
  config: Config;
  repo: RepoConfig;
  targets: string[];
  log: Logger;
  refreshBaseline?: boolean;
  /** The command's signal watch. A signal ends the ordering with `Stopped`. */
  abort?: AbortWatch;
}

/**
 * The whole-suite baseline every ordering mode needs. It is the same one the run
 * itself uses and it is cached by tree state, so ordering costs nothing the run
 * was not already paying.
 */
async function orderingBaseline(args: OrderArgs): Promise<CoverageMap> {
  const { config, repo, log } = args;
  return watched(args.abort, async (watch) => {
    const runner = stoppable(getRunner(repo.runner), watch);
    await preflightRepo({ config, repo, runner, log });
    return loadBaseline({ config, repo, runner, log, fast: false, baselineFiles: [], refresh: args.refreshBaseline, quiet: true });
  });
}

/**
 * Order sweep targets by what a test on each would be worth: uncovered lines
 * weighted by the branch density of the uncovered text, by churn, and by how
 * many other files import it. The default, because size alone points at
 * declaration-heavy files where a generated test proves nothing. Formula and
 * weights live in `src/value.ts`.
 */
export async function orderTargetsByValue(args: OrderArgs): Promise<string[]> {
  const { repo, targets, log } = args;
  const baseline = await orderingBaseline(args);
  const rows = await rankByValue({ repo, baseline, targets });
  log.info(
    { repo: repo.name, top: rows.slice(0, 5).map((r) => `${r.path} (score ${r.score}, ${r.uncovered} uncovered)`) },
    "targets ordered by value",
  );
  return rows.map((r) => r.path);
}

/**
 * Order sweep targets by the size of the hole in each, biggest first.
 *
 * Glob order is alphabetical, which is arbitrary with respect to value: a
 * limited sweep spent itself inside one directory while the four largest gaps
 * in the repo were never considered.
 */
export async function orderTargetsByGap(args: OrderArgs): Promise<string[]> {
  const { repo, targets, log } = args;
  const baseline = await orderingBaseline(args);
  const ranked = targets.map((path) => ({ path, uncovered: uncoveredCount(baseline, path) }));
  ranked.sort((a, b) => b.uncovered - a.uncovered || a.path.localeCompare(b.path));
  log.info(
    { repo: repo.name, top: ranked.slice(0, 5).map((r) => `${r.path} (${r.uncovered})`) },
    "targets ordered by uncovered lines",
  );
  return ranked.map((r) => r.path);
}

/** The generator and repairer one run uses, from the config, COVERGEN_GENERATOR or an override. */
export interface Generators {
  backend: GeneratorBackend;
  /** True on the claude-code backend, billed to the subscription. */
  subscription: boolean;
  /** True on the openai-compatible backend, which has no bill. */
  local: boolean;
  /** The openai-compatible model id, empty on the other backends. */
  localModel: string;
  generator: Generator;
  /** Same instance as `generator` unless the api backend repairs on a cheaper model. */
  repairer: Generator;
}

/**
 * Pick and preflight the generator backend, shared by the unit pipeline and
 * explore so both choose, check and bill a backend the same way.
 */
export async function createGenerators(args: {
  config: Config;
  repo: RepoConfig;
  log: Logger;
  apiKey?: string;
  backend?: GeneratorBackend;
  wrapGenerator?: (generator: Generator) => Generator;
}): Promise<Generators> {
  const { config, repo, log } = args;
  const backend = args.backend ?? generatorBackend(config, repo);
  const subscription = backend === "claude-code";
  const local = backend === "openai-compatible";
  // Optional at the type level for configs built by hand, as the tests do.
  const oc: Partial<Config["openai_compatible"]> = config.openai_compatible ?? {};
  const localOpts = {
    baseUrl: oc.base_url ?? "",
    model: oc.model ?? "",
    timeoutMs: oc.timeout_ms,
    maxTokens: oc.max_tokens,
    seed: oc.seed,
  };
  if (local) {
    if (!localOpts.baseUrl || !localOpts.model) {
      throw new Error("generator openai-compatible needs openai_compatible.base_url and openai_compatible.model");
    }
    await preflightOpenAICompatible(localOpts);
    log.info({ repo: repo.name, model: localOpts.model }, "generator openai-compatible, no API cost");
  }
  if (subscription) {
    const who = await preflightClaudeCode(
      claudeExec(config.claude_code.binary, tmpdir(), config.claude_code.timeout_ms),
    );
    log.info({ repo: repo.name, auth: who }, "generator claude-code, billed to the subscription");
  }
  const built = local
    ? createOpenAICompatibleGenerator(localOpts)
    : subscription
    ? createClaudeCodeGenerator({
        binary: config.claude_code.binary,
        model: config.anthropic.generator_model,
        timeoutMs: config.claude_code.timeout_ms,
        maxTokensPerSweep: config.claude_code.max_tokens_per_sweep,
      })
    : createGenerator({
        model: config.anthropic.generator_model,
        maxTokens: config.anthropic.max_tokens,
        apiKey: args.apiKey,
      });
  const generator = args.wrapGenerator ? args.wrapGenerator(built) : built;
  // Repair rounds continue the same chat but may run on a cheaper model. Not on
  // the subscription backend: a repair resumes the generating session and only
  // that instance holds the session id, so one instance does both.
  const repairer =
    subscription || local || config.anthropic.repair_model === config.anthropic.generator_model
      ? generator
      : createGenerator({
          model: config.anthropic.repair_model,
          maxTokens: config.anthropic.max_tokens,
          apiKey: args.apiKey,
        });

  return { backend, subscription, local, localModel: localOpts.model, generator, repairer };
}

/** Everything a run needs before its first target, the whole-suite baseline included. */
async function prepare(args: PipelineArgs, runner: Runner, watch: AbortWatch) {
  const { config, repo, targets, log } = args;
  const fast = args.fast ?? false;
  await preflightRepo({ config, repo, runner, log });
  for (const warning of (await runner.warnings?.(repo)) ?? []) warnAlways(log, { repo: repo.name }, warning);

  const exists = (rel: string): boolean => existsSync(resolve(repo.cwd, rel));

  // Resolve the spec file each target will be written into, once.
  const specFor = new Map<string, string>();
  const nearestFor = new Map<string, string>();
  for (const target of targets) {
    const { nearest, spec } = await specForTarget(repo, target, exists);
    if (nearest) nearestFor.set(target, nearest);
    specFor.set(target, spec);
  }
  const originalSpecs = new Map([...new Set(specFor.values())].map((spec) => [spec, snapshot(resolve(repo.cwd, spec))]));

  const baselineFiles = fast
    ? [...new Set([...specFor.values()].filter((spec) => exists(spec)))]
    : [];
  if (fast && baselineFiles.length === 0) {
    log.warn({ repo: repo.name }, "fast mode requested but no target has an existing spec, running the whole suite");
  }

  const baseline = await loadBaseline({ config, repo, runner, log, fast, baselineFiles, refresh: args.refreshBaseline });
  // Read now, because markCovered writes every accepted candidate's lines back
  // into this same map: by the end of the run it is the "after" picture. A fast
  // run measured one spec rather than the repo, so it has no repo figure to
  // report and says nothing rather than something wrong by two orders.
  const coverageBefore = fast ? undefined : scopeCoverage(repo, baseline);

  const state = await loadState(repo, config.state_dir);

  const idiomPack = await loadIdiomPack(repo.idiomPackPath);
  const rules = rulesText(repo.runner, repo.disableRules);
  const gens = await createGenerators({
    config,
    repo,
    log,
    apiKey: args.apiKey,
    backend: args.backend,
    wrapGenerator: args.wrapGenerator,
  });
  return { exists, specFor, nearestFor, originalSpecs, baseline, coverageBefore, state, skip: skipSet(state), idiomPack, rules, ...stoppableGenerators(gens, watch) };
}

export async function runPipeline(args: PipelineArgs): Promise<RunSummary> {
  return watched(args.abort, (watch) => runTargets(args, watch));
}

async function runTargets(args: PipelineArgs, watch: AbortWatch): Promise<RunSummary> {
  const { config, repo, targets, dryRun, log } = args;
  const fast = args.fast ?? false;
  const started = Date.now();
  const runner = stoppable(getRunner(repo.runner), watch);
  let gens: Pick<Generators, "generator" | "repairer"> | undefined;

  /** Tokens this run has charged so far, across both models it may use. */
  const spentHere = (): number =>
    gens ? totalTokens(readUsage(gens.generator)) + (gens.repairer === gens.generator ? 0 : totalTokens(readUsage(gens.repairer))) : 0;

  // The journal is what survives a kill: it names the specs this run has already
  // written, so what is in the checkout afterwards can be explained without
  // guessing. A dry run writes no spec file and so has nothing to journal.
  const stateDir = stateDirFor(config, repo);
  const journal = newJournal(repo.name, journalId());
  journal.baseSha = args.baseSha;
  if (args.changed) Object.assign(journal, { changedSince: args.changed.since, specHashKind: "raw" });
  const journalFile = dryRun ? undefined : journalPath(stateDir, journal.id);
  /** True once the journal has been given an outcome, so a crash cannot overwrite one. */
  let journalClosed = false;
  const noteJournal = async (status: JournalStatus = "running", reason?: string): Promise<void> => {
    if (!journalFile) return;
    journal.status = status;
    if (status !== "running") journalClosed = true;
    journal.tokens = spentHere();
    if (reason) journal.reason = reason;
    // A journal that cannot be written must not fail a run that is otherwise fine.
    await writeJournal(journalFile, journal).catch((err) =>
      log.warn({ journalFile, err: String(err) }, "could not write the run journal"),
    );
  };
  const prepared = await prepare(args, runner, watch).catch((err: unknown) => {
    if (err instanceof Stopped) return undefined;
    throw err;
  });
  if (!prepared) {
    await noteJournal("aborted");
    log.warn({ repo: repo.name, signal: watch.signal() }, "run aborted before its first target");
    return { repo: repo.name, targets, candidates: [], accepted: [], tokens: { ...emptyTokens }, aborted: watch.signal(), journal: journalFile, durationMs: Date.now() - started };
  }
  const { exists, specFor, nearestFor, originalSpecs, baseline, coverageBefore, state, skip, idiomPack, rules } = prepared;
  const { backend, subscription, local, localModel, generator, repairer } = prepared;
  gens = prepared;

  const candidates: Candidate[] = [];
  /** Wanted lines nobody was asked about. Kept only on a run about some lines. */
  const left: NonNullable<RunSummary["left"]> = [];
  const leave = (path: string, lines: readonly number[], reason: string): void => {
    if (args.changed && lines.length > 0) left.push({ path, lines: [...lines], reason });
  };
  let segmentsAsked = 0;
  /** Each spec as it was when it was found clean, or as this run last wrote it. Kept only on a run about some lines. */
  const ours = args.changed ? new Map(args.changed.specs) : undefined;
  const asides = ours && journalFile ? asidesOf(journalFile, log) : undefined;
  const edited = (spec: string): boolean => ours !== undefined && (asides?.has(spec) || !ours.has(spec) || rawHashNow(repo.cwd, spec) !== ours.get(spec));
  /** The whole text this run last wrote to each, so taking its tests out again leaves what a person added. Kept like `ours`. */
  const written = new Map<string, string>();
  const wrote = (spec: string, content: string): void => {
    const hash = rawHash(content);
    ours?.set(spec, hash);
    written.set(spec, content);
    journal.specHashes = { ...journal.specHashes, [spec]: hash };
  };
  const editedReason = (spec: string): string => `${spec} was edited while the run was going, so no further test was added to it`;
  /** Which run-wide ceiling stopped this run early, if any. */
  let limitHit: RunSummary["limitHit"];
  /** Spec files an accepted whole-file candidate wrote to disk this run. */
  const createdByRun = new Set<string>();
  /** Directories those writes had to create, for dry-run cleanup. */
  const createdDirs: string[] = [];
  /** Spec files that may need restoring if this run does not commit its changes. */
  const touchedSpecs = new Set<string>();
  /** Spec files already holding an accepted test. Cleanup never takes these back. */
  const persistedSpecs = new Set<string>();
  /** A dry run's accepted tests are on disk only until it ends, so a signal takes them back. */
  const dryRunGuards: (() => void)[] = [];
  let keepSpecChanges = false;

  /** last-run.md and the candidate files: the record of what this run did, however it ended. */
  const writeRunReport = async (body: string): Promise<void> => {
    await mkdir(stateDir, { recursive: true });
    await writeFile(join(stateDir, "last-run.md"), body, "utf8");
    await writeCandidateFiles(join(stateDir, "candidates"), candidates);
  };
  /** Take back every spec that never became an accepted test on disk, then stop guarding it. */
  const revertSpecs = async (): Promise<void> => {
    const revert = [...touchedSpecs].filter((spec) => !persistedSpecs.has(spec));
    if (revert.length > 0) await restoreSpecs(originalSpecs, revert, createdDirs, log, written, asides);
    for (const lift of dryRunGuards.splice(0)) lift();
  };

  const gateTargets = async (): Promise<void> => {
    for (const target of targets) {
      if (watch.aborted()) break;
      // Between targets, never mid-candidate: the ceiling stops new work, it does
      // not throw away a candidate that has already been paid for.
      const stop = ceilingHit(args.limits, spentHere());
      if (stop) {
        limitHit = stop;
        if (args.limits) args.limits.hit = stop;
        log.warn({ repo: repo.name, ceiling: stop, remaining: targets.length - targets.indexOf(target) }, "run-wide ceiling reached, skipping the remaining targets");
        break;
      }
      const specPath = specFor.get(target) ?? repo.specPath(target);
      let source: string;
      try {
        source = await readFile(resolve(repo.cwd, target), "utf8");
      } catch (err) {
        log.warn({ target, err: String(err) }, "skipping target, source unreadable");
        leave(target, args.changed?.lines.get(target) ?? [], "the source could not be read");
        continue;
      }

      // segments.max_per_file bounds how many candidates one source file gets,
      // not how many lines they add to its spec. A spec that has already reached
      // the per-file ceiling waits for the next run rather than growing past what
      // a reviewer will read in one sitting.
      const perFileCap = repo.prMaxLinesPerFile ?? config.sweep?.pr_max_lines_per_file ?? 0;
      const specLinesBefore = await specFileLines(repo.cwd, specPath);
      if (specFileFull(specLinesBefore, perFileCap)) {
        log.info({ target, spec: specPath, lines: specLinesBefore, max: perFileCap }, "spec is at the per-file ceiling, leaving it for the next run");
        leave(target, args.changed?.lines.get(target) ?? [], `${specPath} is at the per-file ceiling of ${perFileCap} lines`);
        continue;
      }

      const wanted = args.changed?.lines.get(target);
      if (edited(specPath)) {
        log.warn({ target, spec: specPath }, "the spec was edited while the run was going, so it is left alone");
        leave(target, wanted ?? [], editedReason(specPath));
        continue;
      }
      const coverage = wanted ? onlyLines(target, baseline.get(target), wanted) : baseline.get(target);
      const cut = buildSegments({
        path: target,
        source,
        coverage,
        maxLines: config.segments.max_lines,
        maxPerFile: config.segments.max_per_file,
      });
      const segments = args.changed ? cut.slice(0, Math.max(0, args.changed.maxSegments - segmentsAsked)) : cut;
      segmentsAsked += segments.length;
      leave(target, cut.slice(segments.length).flatMap((s) => s.uncoveredLines), `--max-fixes ${args.changed?.maxSegments} reached`);
      if (wanted) {
        const held = new Set(cut.flatMap((s) => s.uncoveredLines));
        leave(target, wanted.filter((line) => !coverage?.lines.has(line)), "some test ran it when the suite was measured again");
        leave(target, wanted.filter((line) => coverage?.lines.has(line) && !held.has(line)), `segments.max_per_file (${config.segments.max_per_file}) left it out of this run`);
      }
      if (segments.length === 0) {
        log.info({ target }, "no uncovered segments, skipping");
        continue;
      }
      log.info({ target, segments: segments.length, spec: specPath }, "target prepared");

      const nearestSpecPath = nearestFor.get(target);
      const nearestSpecText = nearestSpecPath ? await readFile(resolve(repo.cwd, nearestSpecPath), "utf8") : undefined;
      // No spec on disk means the model has to produce a complete new file.
      const wholeFile = !exists(specPath);

      // Loss is judged against what this spec alone covers, not the whole suite.
      // In fast mode the suite baseline already is the spec-alone run; snapshot it,
      // because markCovered mutates `baseline` as candidates are accepted and lines
      // one accepted candidate adds must not count as lost for the next one.
      let specBaseline: CoverageMap = new Map();
      if (fast) {
        specBaseline = mergeCoverage(baseline, new Map());
      } else if (!wholeFile) {
        const specRun = await runner.run(repo, {
          files: [specPath],
          coverage: true,
          timeoutMs: config.gate.timeout_ms,
          env: { COVERGEN_SOURCE: target },
        });
        if (specRun.lcovPath) {
          specBaseline = await readLcov(specRun.lcovPath, { cwd: repo.cwd });
          await discardCoverageDir(specRun.lcovPath);
        } else {
          log.warn({ target, spec: specPath }, "spec-alone baseline produced no lcov; loss check will use the suite baseline");
          specBaseline = baseline;
        }
      }

      // Generation is pure latency: fan out across the segments of this one file.
      const generateFor = async (
        segs: Segment[],
        asWholeFile: boolean,
        specHintPath?: string,
        specHintText?: string,
      ): Promise<Candidate[]> => {
        const out = await mapLimit(
          segs,
          subscription ? config.claude_code.concurrency : local ? (config.openai_compatible?.concurrency ?? 1) : 0,
          async (segment) => {
            const blocks = buildPromptBlocks({
              idiomPack,
              rulesText: rules,
              sourcePath: target,
              sourceText: source,
              nearestSpecPath: specHintPath,
              nearestSpecText: specHintText,
              segment,
              runner: repo.runner,
              specPath,
              wholeFile: asWholeFile,
            });
            try {
              return await generator.generate(blocks, segment, specPath, asWholeFile);
            } catch (err) {
              log.warn({ target, segment: segment.startLine, err: String(err) }, "generation failed");
              // A signal cuts a call off too, and the summary says that itself.
              if (!watch.aborted()) leave(target, segment.uncoveredLines, `the generator gave no usable reply: ${String(err instanceof Error ? err.message : err).split("\n")[0]}`);
              return undefined;
            }
          },
        );
        return out.filter((c): c is Candidate => Boolean(c));
      };

      const fresh = dedupeCandidates(await generateFor(segments, wholeFile, nearestSpecPath, nearestSpecText));

      // A whole-file candidate that lands rewrites the plan for the segments after
      // it: the spec now exists, so they are regenerated as appendable blocks.
      const queue = [...fresh];
      for (let i = 0; i < queue.length; i += 1) {
        // A signal stops the run between candidates, where nothing is half done:
        // the one in flight was already rolled back by the signal handler.
        if (watch.aborted()) break;
        const candidate = queue[i] as Candidate;
        if (candidate.wholeFile && createdByRun.has(candidate.specPath)) {
          candidate.status = "frozen";
          candidate.lastError = "spec file created by an earlier candidate this run; rerun to extend it with blocks";
          candidates.push(candidate);
          log.info({ spec: candidate.specPath, hash: candidate.hash.slice(0, 12), status: "frozen" }, "candidate skipped");
          continue;
        }
        if (skip.has(candidate.hash)) {
          candidate.status = "frozen";
          candidate.lastError = "hash seen in a previous run (frozen or already accepted)";
          candidates.push(candidate);
          log.info({ spec: candidate.specPath, hash: candidate.hash.slice(0, 12), status: "frozen" }, "candidate skipped");
          continue;
        }
        skip.add(candidate.hash);

        // Sequential: the gate mutates the repo working tree. Rules run here so
        // repaired candidates cannot bypass the same checks as initial output.
        const gate = async (c: Candidate): Promise<GateResult> => {
          const violations = ruleViolations(c.code, repo.runner, repo.disableRules);
          const verdict = verdictFor(violations);
          if (verdict) {
            return { status: verdict, runs: [], error: violations.map((v) => `${v.id}: ${v.message}`).join("; ") };
          }
          return evaluate({
            repo,
            runner,
            candidate: c,
            baseline,
            specBaseline,
            sourceRel: target,
            ...(wanted ? { wanted, aside: asides?.keeperOf(c.specPath) } : {}),
            opts: { k: config.gate.k, timeoutMs: config.gate.timeout_ms },
            abort: watch,
            mutation: {
              enabled: config.mutation.enabled,
              maxMutants: config.mutation.max_mutants,
              minKilled: config.mutation.min_killed,
              minKilledRatio: config.mutation.min_killed_ratio,
              allowNoMutants: repo.allowNoMutants,
              timeoutMs: config.mutation.timeout_ms,
            },
          });
        };

        let result = await gate(candidate);
        let finalCandidate = candidate;

        // After a signal the candidate is dropped below, so a repair would be paid for and thrown away.
        if (!watch.aborted() && !edited(candidate.specPath) && result.status !== "accepted" && result.status !== "rule_violation" && config.gate.max_repair_rounds > 0) {
          const repaired = await repairLoop({
            candidate,
            gateResult: result,
            generator: repairer,
            evaluate: gate,
            maxRounds: config.gate.max_repair_rounds,
          });
          finalCandidate = repaired.candidate;
          result = repaired.result;
        }

        // The signal took the spec away while the gate was still running, and a
        // run without its spec fails, which reads as a planted bug caught. No
        // verdict from here can be trusted, so the candidate is neither kept nor
        // recorded as rejected.
        if (watch.aborted()) {
          log.info({ spec: finalCandidate.specPath, hash: finalCandidate.hash.slice(0, 12), signal: watch.signal() }, "signal during the gate, candidate dropped");
          break;
        }

        // Looked at with nothing between this and the write: a test spliced into a
        // person's own edit would carry that edit into a pull request.
        if (edited(finalCandidate.specPath)) {
          log.warn({ target, spec: finalCandidate.specPath }, "the spec was edited while the run was going, so its test is dropped");
          leave(target, queue.slice(i).flatMap((c) => c.segment.uncoveredLines), editedReason(finalCandidate.specPath));
          break;
        }

        finalCandidate.status = result.status;
        finalCandidate.delta = result.delta;
        finalCandidate.mutation = result.mutation;
        // An accepted candidate carries no error, even if earlier rounds failed.
        finalCandidate.lastError = result.status === "accepted" ? undefined : (result.error ?? finalCandidate.lastError);
        candidates.push(finalCandidate);

        if (result.status === "accepted") {
          // Later candidates must cover something beyond what this one already
          // covers, otherwise two tests for the same lines both look like gains.
          markCovered(baseline, target, result.delta?.newlyCovered ?? []);
          const spec = finalCandidate.specPath;
          // No await between here and the write, so no signal can come before the
          // file is guarded and the write after.
          const original = originalSpecs.get(spec);
          if (dryRun && original && !touchedSpecs.has(spec)) dryRunGuards.push(watch.guard([original]));
          touchedSpecs.add(spec);

          if (finalCandidate.wholeFile) {
            if (!createdByRun.has(spec)) {
              const content = `${finalCandidate.code.replace(/\s+$/, "")}\n`;
              const dirs = writeCreatedSpec(repo.cwd, spec, content);
              if (ours) wrote(spec, content);
              createdByRun.add(spec);
              createdDirs.push(...dirs);
              log.info({ spec }, "spec file created on disk for the remaining segments");

              // Everything still queued for this spec was written as a whole file
              // against a spec that no longer needs one. Those candidates were never
              // gated, so drop them and ask for appendable blocks instead.
              const rest = queue.slice(i + 1);
              const stale = rest.filter((c) => c.wholeFile && c.specPath === spec);
              const keep = rest.filter((c) => !(c.wholeFile && c.specPath === spec));
              const regenerated =
                stale.length > 0 ? await generateFor(stale.map((c) => c.segment), false, spec, finalCandidate.code) : [];
              queue.length = i + 1;
              queue.push(...keep, ...regenerated);
            }
          } else {
            // Written here rather than in one batch at the end of the run: a test
            // that has passed the gate is worth keeping even if the process never
            // reaches the end, and cleanup no longer takes it back.
            const emitted = await applyAccepted(repo, [finalCandidate]);
            if (emitted.skipped.length > 0) {
              throw new Error(`could not emit ${spec}: ${emitted.skipped.map((s) => s.reason).join("; ")}`);
            }
            if (ours) wrote(spec, emitted.contents[spec] ?? "");
            log.info({ spec }, "accepted test written");
          }
          if (!dryRun) persistedSpecs.add(spec);
          // The block that just landed may have taken the spec over the ceiling.
          // Everything still queued for it is dropped rather than gated: those
          // segments are the next run's work, and the file stays reviewable.
          if (!dryRun && specFileFull(await specFileLines(repo.cwd, spec), perFileCap)) {
            const rest = queue.slice(i + 1).filter((c) => c.specPath !== spec);
            leave(target, queue.slice(i + 1).filter((c) => c.specPath === spec).flatMap((c) => c.segment.uncoveredLines), `${spec} reached the per-file ceiling of ${perFileCap} lines`);
            if (rest.length < queue.length - i - 1) {
              log.info({ spec, max: perFileCap, dropped: queue.length - i - 1 - rest.length }, "spec reached the per-file ceiling, leaving its remaining segments for the next run");
            }
            queue.length = i + 1;
            queue.push(...rest);
          }
          journal.accepted.push({
            spec,
            hash: finalCandidate.hash,
            // The file as this test left it, so a later `pr --from` can tell the
            // run's own output from something edited after it.
            specHash: journalFile ? await specFileHash(repo.cwd, spec) : undefined,
            source: target,
            symbol: finalCandidate.segment.symbol,
            newlyCovered: result.delta?.newlyCovered.length ?? 0,
            lines: countLines(finalCandidate.code),
            ...(wanted ? { changedLines: wanted.filter((line) => result.delta?.newlyCovered.includes(line)) } : {}),
          });
        }

        await noteJournal();

        log.info(
          {
            spec: finalCandidate.specPath,
            hash: finalCandidate.hash.slice(0, 12),
            status: finalCandidate.status,
            attempts: finalCandidate.attempts,
            newlyCovered: result.delta?.newlyCovered.length ?? 0,
            mutantsKilled: `${result.mutation?.killed ?? 0}/${result.mutation?.tried ?? 0}`,
            reason: finalCandidate.lastError,
          },
          "candidate gated",
        );
      }
    }
  };

  try {
    await gateTargets().catch((err: unknown) => {
      if (!(err instanceof Stopped)) throw err;
      log.info({ repo: repo.name, signal: err.signal }, "stopped by a signal, the candidate in hand is dropped");
    });

    const accepted = candidates.filter((c) => c.status === "accepted");
    /** Set when the accepted specs pass alone but fail together. */
    let verifyFailure: Error | undefined;
    // Every accepted test is already in its spec file, written as it was accepted.
    // What is left is proving they still pass together, which an aborted run skips:
    // the specs are staying on disk either way and the process is on its way out.
    try {
      await verifyAcceptedOutput(
        repo,
        runner,
        [...new Set(accepted.map((c) => c.specPath))],
        { k: config.gate.k, timeoutMs: config.gate.baseline_timeout_ms },
        watch,
      );
    } catch (err) {
      if (!(err instanceof Stopped)) verifyFailure = err instanceof Error ? err : new Error(String(err));
    }
    const aborted = watch.signal();
    // Generator and repairer can be different models, so price them separately
    // and only then add the dollars up.
    const perModel = [{ model: local ? localModel : config.anthropic.generator_model, tokens: readUsage(generator) }];
    if (repairer !== generator) perModel.push({ model: config.anthropic.repair_model, tokens: readUsage(repairer) });
    const summary: RunSummary = {
      repo: repo.name,
      targets,
      candidates,
      accepted,
      tokens: perModel.reduce<RunSummary["tokens"]>((acc, m) => sumUsage(acc, m.tokens), { ...emptyTokens }),
      backend,
      limitHit,
      aborted,
      // The list itself: a rollback after this can still add to it.
      ...(args.changed ? { left, asides: asides?.list } : {}),
      journal: journalFile,
      // A subscription run has no dollar meter, so it reports tokens and nothing else.
      // A local model has no bill at all, which is a figure, not an unknown.
      cost: subscription
        ? undefined
        : local
          ? { usd: 0, byModel: [{ model: localModel, usd: 0 }], partial: false }
          : runCost(perModel, priceTable(config)),
      coverage: coverageBefore ? { before: coverageBefore, after: scopeCoverage(repo, baseline) } : undefined,
      durationMs: 0,
    };
    if (args.limits) args.limits.spent += totalTokens(summary.tokens);

    if (aborted) {
      log.warn(
        { repo: repo.name, signal: aborted, accepted: accepted.length },
        "run aborted, keeping the accepted specs and skipping the combined verification",
      );
    }
    summary.durationMs = Date.now() - started;
    if (dryRun) log.info({ accepted: accepted.length }, "dry run, verified combined specs without keeping them");

    // Each accepted test passed the gate alone and they do not pass together, so
    // the run has no output worth keeping. Everything it wrote comes back out and
    // the checkout is left as it was found. State is deliberately not saved:
    // recording these hashes as accepted would stop them being generated again.
    if (verifyFailure) {
      persistedSpecs.clear();
      await writeRunReport(`${prBody(summary)}${revertedNote(verifyFailure.message)}`);
      await noteJournal("reverted", verifyFailure.message);
      log.error(
        { repo: repo.name, specs: touchedSpecs.size, err: verifyFailure.message },
        "combined verification failed, rolling back every spec this run wrote",
      );
      throw new RunFailed(verifyFailure.message, summary);
    }

    const nextState = recordRun(state, summary, {
      frozen: freezableHashes(candidates),
      dryRun,
    });
    if (args.saveState ?? true) await saveState(repo, nextState, config.state_dir);
    keepSpecChanges = !dryRun;

    // The report is written on an aborted run too: saying what was accepted is
    // the point of keeping the specs.
    await writeRunReport(prBody(summary));
    // Read again: a signal while the report was written still ends the run as stopped.
    summary.aborted = watch.signal();
    await noteJournal(summary.aborted ? "aborted" : "finished");

    return summary;
  } catch (err) {
    // A crash leaves the accepted specs on disk exactly as a signal does, and a
    // journal still reading `running` describes a run that is still going. Say
    // aborted with the reason, so the morning report is honest and `pr --from`
    // has something it is allowed to finish. A journal that already has an
    // outcome keeps it: a reverted run threw on purpose and kept nothing.
    if (!journalClosed) await noteJournal("aborted", err instanceof Error ? err.message : String(err));
    throw err;
  } finally {
    // A dry run persists nothing, and a failed verification unpersists everything,
    // so for those two this is still every spec the run touched.
    if (!keepSpecChanges) await revertSpecs();
  }
}
