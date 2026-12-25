/**
 * `covergen explore` without --dry-run: crawl, rank, then generate, gate and
 * write one end to end spec per open flow, up to a limit.
 *
 * Every piece already exists on its own: the crawl and the flow map
 * (explore.ts), the prompt (explore-prompt.ts), the candidate
 * (explore-generate.ts), the seven-verdict gate (explore-gate.ts) and the
 * repair loop (repair.ts). This wires them in the order the unit pipeline uses:
 * ceilings and the abort flag between flows, never mid-candidate; an accepted
 * spec written as a new file, never over one that exists; and the journal
 * rewritten after every gate decision so a killed run can be finished with
 * `covergen pr --from`. Explore itself never opens a PR.
 *
 * The base URL and the session path are values and never leave this module
 * except through the environment variables the config names: the journal holds
 * routes, the verdict lines hold routes and rule ids, and an error message is
 * scrubbed before it is recorded.
 */

import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { stoppableGenerators, Stopped, watchForAbort, type AbortWatch } from "./abort.js";
import { stateDirFor, type Config } from "./config.js";
import {
  blockedReason,
  buildFlows,
  crawlSite,
  exploreEnv,
  fetchSitemap,
  renderReport,
  sessionFailure,
  sessionMode,
  type ClickOutcome,
  type Flow,
  type PageReader,
  type PageSnapshot,
  type SessionMode,
} from "./explore.js";
import { openBrowserReader } from "./explore-browser.js";
import { evaluateFlow, scrubEnvValues, type FlowGateResult } from "./explore-gate.js";
import { flowSpecPath, generateFlowCandidate } from "./explore-generate.js";
import { buildFlowPromptBlocks, loadExploreIdiomPack, pickStyleSpec } from "./explore-prompt.js";
import { indexSpecs, loadSpecs, type SpecFile } from "./explore-specs.js";
import type { Generator } from "./generate.js";
import { journalFlowMap, journalId, journalPath, newJournal, writeJournal, type JournalStatus } from "./journal.js";
import { ceilingHit, totalTokens, type LimitKind, type RunLimits } from "./limits.js";
import type { Logger } from "./logger.js";
import { normalizedHash } from "./normalized-hash.js";
import { createGenerators, readUsage } from "./pipeline.js";
import { EXPLORE_SHARED_ROUNDS, exploreRepairMessage, repairLoop } from "./repair.js";
import type { ExecFn } from "./runners/exec.js";
import type { ExploreOptions, FlowCandidate, RepoConfig } from "./types.js";

/** The first page was not a logged-in page, so nothing was ranked or generated. */
export class SessionCheckFailed extends Error {}

/** A spec path that exists by the time the gate wanted it. */
export const SPEC_EXISTS = "spec_exists";

export interface ExploreRunArgs {
  config: Config;
  repo: RepoConfig;
  log: Logger;
  apiKey?: string;
  limits?: RunLimits;
  /** Most open flows to target, best value first. */
  maxSpecs: number;
  /** Overrides explore.max_pages for this crawl. */
  maxPages?: number;
  /** Overrides explore.max_clicks for this crawl. */
  maxClicks?: number;
  /** Injected in tests; the default is the browser reader with the storage state. */
  reader?: PageReader;
  /** Injected in tests; the default is the configured backend, also used to repair. */
  generator?: Pick<Generator, "continueChat"> & { usage?: () => unknown };
  /** Runs the target's test command. Injected in tests. */
  exec?: ExecFn;
  /** Injected in tests, which must never install a real signal handler. */
  abort?: AbortWatch;
  /** Where the two explore variables are read from. Default process.env. */
  env?: NodeJS.ProcessEnv;
  /** Injected in tests; the default reads explore.idiom_pack or the bundled pack. */
  idiomPack?: string;
}

/** One targeted flow's outcome, as the CLI prints it. */
export interface FlowVerdict {
  route: string;
  status: string;
  /** The spec written, on acceptance. */
  spec?: string;
  line?: number;
}

export interface ExploreSummary {
  repo: string;
  flows: Flow[];
  /** The dry-run report, unchanged: the flow map and the open flows. */
  report: string;
  session: SessionMode;
  verdicts: FlowVerdict[];
  /** Spec paths written, relative to repo.cwd. */
  written: string[];
  journal: string;
  tokens: number;
  limitHit?: LimitKind;
  aborted?: string;
}

/** The verdict line for one flow. Routes, paths and rule ids only. */
export function verdictLine(v: FlowVerdict): string {
  if (v.spec) return `explore: ${v.route} accepted, wrote ${v.spec}`;
  return `explore: ${v.route} ${v.status}${v.line ? ` (line ${v.line})` : ""}`;
}

/**
 * The crawl both the dry run and the generating run make: the links and seeds,
 * then the clicks, with the session judged on the first page before a second one
 * is read, since every one after it would be the login page too.
 */
export async function crawlTarget(args: {
  reader: PageReader;
  explore: ExploreOptions;
  baseUrl: string;
  hasSession: boolean;
  maxPages: number;
  maxClicks: number;
  sitemap: readonly string[];
}): Promise<{ pages: PageSnapshot[]; clicks: ClickOutcome; session: SessionMode }> {
  const { explore, baseUrl, hasSession } = args;
  const crawled = await crawlSite(args.reader, {
    baseUrl,
    maxPages: args.maxPages,
    maxClicks: args.maxClicks,
    ignore: explore.ignorePatterns,
    seeds: [...explore.seedRoutes, ...args.sitemap],
    verify: (first) => {
      const failure = sessionFailure(first, { baseUrl, loggedIn: explore.loggedIn, hasSession });
      if (failure) throw new SessionCheckFailed(failure);
    },
  });
  return { ...crawled, session: sessionMode(explore.loggedIn, hasSession) };
}

export async function runExplore(args: ExploreRunArgs): Promise<ExploreSummary> {
  const { config, repo, log } = args;
  if (!repo.explore) throw new Error(`repo "${repo.name}" has no explore: block in covergen.yaml.`);
  const explore: ExploreOptions = repo.explore;
  const { baseUrl, storageStatePath } = exploreEnv(explore, args.env);
  const maxPages = args.maxPages ?? explore.maxPages;
  const maxClicks = args.maxClicks ?? explore.maxClicks ?? 0;
  const hasSession = storageStatePath !== undefined;
  const scrub = (text: string): string =>
    scrubEnvValues(text, { [explore.baseUrlEnv]: baseUrl, [explore.storageStateEnv]: storageStatePath });
  log.info({ repo: repo.name, session: hasSession, maxPages, maxSpecs: args.maxSpecs }, "explore run");

  const specFiles = await loadSpecs(repo.cwd, explore.specGlob);
  const sitemap = explore.sitemap ? await fetchSitemap(baseUrl, explore.ignorePatterns) : [];
  const reader = args.reader ?? (await openBrowserReader({ storageStatePath, scope: { baseUrl, ignore: explore.ignorePatterns } }));
  const { pages, clicks, session } = await crawlTarget({ reader, explore, baseUrl, hasSession, maxPages, maxClicks, sitemap }).finally(() =>
    reader.close(),
  );

  const flows = buildFlows(pages, baseUrl, indexSpecs(specFiles, baseUrl), explore.allowMutations);
  const report = renderReport(flows, { baseUrl, pages: pages.length, maxPages, session, clicks });
  const targets = flows.filter((f) => blockedReason(f) === "").slice(0, Math.max(0, args.maxSpecs));

  const journal = newJournal(repo.name, journalId());
  journal.kind = "explore";
  journal.flowMap = journalFlowMap(flows, maxPages);
  journal.rejected = [];
  const journalFile = journalPath(stateDirFor(config, repo), journal.id);

  // A generator is built only when there is something to generate.
  let generator: ExploreRunArgs["generator"];
  let repairer: ExploreRunArgs["generator"];
  if (args.generator) {
    generator = repairer = args.generator;
  } else if (targets.length > 0) {
    ({ generator, repairer } = await createGenerators({ config, repo, log, apiKey: args.apiKey }));
  }
  const spent = (): number =>
    (generator ? totalTokens(readUsage(generator)) : 0) + (repairer && repairer !== generator ? totalTokens(readUsage(repairer)) : 0);

  const noteJournal = async (status: JournalStatus = "running", reason?: string): Promise<void> => {
    journal.status = status;
    journal.tokens = spent();
    if (reason) journal.reason = reason;
    await writeJournal(journalFile, journal).catch((err) =>
      log.warn({ err: scrub(String(err)) }, "could not write the run journal"),
    );
  };
  await noteJournal();

  const verdicts: FlowVerdict[] = [];
  const written: string[] = [];
  const acceptedThisRun: SpecFile[] = [];
  const taken = new Set<string>();
  const exists = (path: string): boolean => taken.has(path) || existsSync(join(repo.cwd, path));
  const idiomPack = args.idiomPack ?? loadExploreIdiomPack(explore);
  const watch = args.abort ?? watchForAbort();
  let limitHit: LimitKind | undefined;

  const oneFlow = async (flow: Flow): Promise<FlowVerdict> => {
    if (!generator || !repairer) throw new Error("explore: no generator was built");
    const { generator: gen, repairer: fix } = stoppableGenerators({ generator, repairer }, watch);
    const specPath = flowSpecPath(flow.route, explore.specDir, exists);
    taken.add(specPath);
    const blocks = buildFlowPromptBlocks({
      flow,
      flows,
      explore,
      idiomPack,
      styleSpec: pickStyleSpec(specFiles, flow.route, baseUrl),
      specPath,
    });
    let candidate: FlowCandidate;
    try {
      candidate = await generateFlowCandidate(gen, blocks, flow, specPath);
    } catch (err) {
      watch.check();
      log.warn({ route: flow.route, err: scrub(String(err)) }, "generation failed");
      return { route: flow.route, status: "frozen" };
    }
    const gate = (c: FlowCandidate): Promise<FlowGateResult> =>
      evaluateFlow({
        explore,
        cwd: repo.cwd,
        candidate: c,
        flow,
        flows,
        existing: specFiles,
        acceptedThisRun,
        baseUrl,
        storageStatePath,
        abort: watch,
        exec: args.exec,
        log: (line) => log.debug({ route: flow.route }, line),
      });

    let result: FlowGateResult;
    try {
      result = candidate.status === "build_failed" ? { status: "build_failed", runs: [], error: candidate.lastError } : await gate(candidate);
      if (result.status !== "accepted" && config.gate.max_repair_rounds > 0) {
        const ctx = { storageStateEnv: explore.storageStateEnv, flow, flows, existing: specFiles, acceptedThisRun, baseUrl };
        const repaired = await repairLoop<FlowCandidate, FlowGateResult>({
          candidate,
          gateResult: result,
          generator: fix,
          evaluate: gate,
          maxRounds: config.gate.max_repair_rounds,
          message: (c, r) => exploreRepairMessage(c, r, ctx),
          sharedRounds: EXPLORE_SHARED_ROUNDS,
          accepted: (c) => ({ ...c, status: "accepted" }),
        });
        candidate = repaired.candidate;
        result = repaired.result;
      }
    } catch (err) {
      // evaluateFlow refuses a path that exists rather than writing over it.
      if (/already exists/.test(String(err))) return { route: flow.route, status: SPEC_EXISTS };
      throw err;
    }
    // A repair the signal refused reads as a frozen flow, which is no verdict on it.
    watch.check();
    if (result.status !== "accepted" || !result.actionRemoval) {
      return { route: flow.route, status: result.status, ...(result.line ? { line: result.line } : {}) };
    }

    const abs = join(repo.cwd, specPath);
    await mkdir(dirname(abs), { recursive: true });
    try {
      // wx: a file that appeared at this path since the gate ran is never overwritten.
      await writeFile(abs, candidate.code, { encoding: "utf8", flag: "wx" });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return { route: flow.route, status: SPEC_EXISTS };
      throw err;
    }
    acceptedThisRun.push({ path: specPath, text: candidate.code });
    journal.accepted.push({
      spec: specPath,
      hash: candidate.hash,
      specHash: normalizedHash(candidate.code),
      source: flow.route,
      newlyCovered: 0,
      flow: {
        route: flow.route,
        value: flow.value,
        reasons: [...flow.reasons],
        passes: explore.k,
        actionRemoval: { line: result.actionRemoval.line, verb: result.actionRemoval.verb },
      },
    });
    return { route: flow.route, status: "accepted", spec: specPath };
  };

  try {
    for (const flow of targets) {
      if (watch.aborted()) break;
      // Between flows, never mid-candidate, as the unit pipeline does.
      const stop = ceilingHit(args.limits, spent());
      if (stop) {
        limitHit = stop;
        if (args.limits) args.limits.hit = stop;
        log.warn({ repo: repo.name, ceiling: stop, remaining: targets.length - targets.indexOf(flow) }, "run-wide ceiling reached, skipping the remaining flows");
        break;
      }
      const verdict = await oneFlow(flow);
      verdicts.push(verdict);
      if (verdict.spec) {
        written.push(verdict.spec);
      } else {
        journal.rejected.push({ route: flow.route, verdict: verdict.status, ...(verdict.line ? { line: verdict.line } : {}) });
      }
      log.info({ route: flow.route, status: verdict.status }, "explore verdict");
      await noteJournal();
    }
  } catch (err) {
    if (!(err instanceof Stopped)) {
      await noteJournal("aborted", `error: ${scrub(err instanceof Error ? err.message : String(err))}`);
      throw err;
    }
  } finally {
    watch.release();
  }

  const aborted = watch.signal();
  if (aborted) await noteJournal("aborted", aborted);
  else await noteJournal("finished", limitHit ? `stopped at the ${limitHit} ceiling` : undefined);

  return {
    repo: repo.name,
    flows,
    report,
    session,
    verdicts,
    written,
    journal: journalFile,
    tokens: spent(),
    ...(limitHit ? { limitHit } : {}),
    ...(aborted ? { aborted } : {}),
  };
}
