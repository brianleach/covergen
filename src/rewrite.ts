/**
 * One weak case, rewritten end to end: prompt, generate, gate, repair.
 *
 * Nothing here writes the result. The gate replaces the case only while it
 * judges it and restores the spec byte for byte, so the checkout comes back
 * exactly as it was found whatever the outcome; writing an accepted rewrite
 * into the spec file is a later step's job. A rule hit or stale evidence
 * (source_moved) is never repaired: the first is a rewrite of the wrong kind,
 * the second means the audit has to run again before any rewrite means much.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { AbortWatch } from "./abort.js";
import type { AuditedCase } from "./audit.js";
import type { Config } from "./config.js";
import type { Generator } from "./generate.js";
import { readUsage } from "./pipeline.js";
import { loadIdiomPack } from "./prompt.js";
import { REWRITE_SHARED_ROUNDS, REWRITE_UNREPAIRED, repairLoop, rewriteRepairMessage } from "./repair.js";
import { mutantsById } from "./replant.js";
import { evaluateRewrite, type RewriteGateResult } from "./rewrite-gate.js";
import { buildRewriteBlocks, coveredPaths, generateRewriteCandidate, type PlantedBug, type RewriteCandidate } from "./rewrite-prompt.js";
import { rulesText } from "./rules.js";
import type { runCommand } from "./runners/exec.js";
import { blockSpanAt } from "./segments.js";
import type { RepoConfig, Runner, RunSummary } from "./types.js";

export interface RewriteCaseArgs {
  config: Config;
  repo: RepoConfig;
  runner: Runner;
  target: AuditedCase;
  generator: Pick<Generator, "continueChat"> & { usage?: () => unknown };
  repairer: Pick<Generator, "continueChat"> & { usage?: () => unknown };
  /** Handed to the gate. A signal ends the case with `Stopped` or an unaccepted result. */
  abort: AbortWatch;
  /** Injected in tests. Runs repo.validate commands. */
  exec?: typeof runCommand;
}

export interface RewriteCaseOutcome {
  /** The last candidate; its code is the accepted rewrite when the result is accepted. */
  candidate: RewriteCandidate;
  result: RewriteGateResult;
  tokens: RunSummary["tokens"];
}

/** Planted bugs by id, with their descriptions, skipping any that no longer reproduce (the gate reports those). */
async function bugsFor(repo: RepoConfig, ids: readonly string[], lines: AuditedCase["plantedLines"]): Promise<PlantedBug[]> {
  const { mutants } = await mutantsById(repo, ids, lines);
  return mutants.map((m) => ({ id: m.id, line: m.mutant.line, description: m.mutant.description }));
}

export function tokensOf(generator: RewriteCaseArgs["generator"], repairer: RewriteCaseArgs["repairer"]): RunSummary["tokens"] {
  const a = readUsage(generator);
  if (repairer === generator) return a;
  const b = readUsage(repairer);
  return { input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite };
}

export async function rewriteCase(args: RewriteCaseArgs): Promise<RewriteCaseOutcome> {
  const { config, repo, runner, target, generator, repairer } = args;
  if (!runner.listCases) {
    throw new Error(`the ${runner.name} runner cannot name a single case, so no case of it can be rewritten`);
  }

  // Find the case again by name in the file as it is now, as the gate does.
  const specText = await readFile(join(repo.cwd, target.spec), "utf8");
  const named = (await runner.listCases(repo, target.spec)).filter((c) => c.name === target.case);
  const span = named.length === 1 ? blockSpanAt(target.spec, specText.split(/\r?\n/), named[0]?.line ?? 0) : undefined;
  if (!span) {
    const error = `${target.spec} has ${named.length} cases named "${target.case}", not one that can be bounded; re-run the audit`;
    const candidate: RewriteCandidate = {
      id: "",
      hash: "",
      spec: target.spec,
      caseName: target.case,
      code: "",
      status: "source_moved",
      attempts: 0,
      lastError: error,
      history: [],
      system: { stable: "", semiStable: "" },
    };
    return { candidate, result: { status: "source_moved", runs: [], covered: [], error }, tokens: tokensOf(generator, repairer) };
  }

  const caught = new Set(target.caughtIds ?? []);
  const survivors = await bugsFor(
    repo,
    (target.plantedIds ?? []).filter((id) => !caught.has(id)),
    target.plantedLines,
  );
  const originalCaught = await bugsFor(repo, [...caught], target.plantedLines);
  const sources: { path: string; text: string }[] = [];
  for (const path of coveredPaths(target.covered ?? [])) {
    const text = await readFile(join(repo.cwd, path), "utf8").catch(() => undefined);
    if (text !== undefined) sources.push({ path, text });
  }

  const blocks = buildRewriteBlocks({
    idiomPack: loadIdiomPack(repo.idiomPackPath),
    rulesText: rulesText(repo.runner, repo.disableRules),
    runner: repo.runner,
    spec: target.spec,
    specText,
    target,
    span,
    sources,
    survivors,
  });

  const generated = { ...(await generateRewriteCandidate(generator, blocks, target)), originalCaught };
  if (generated.status === "frozen") {
    const result: RewriteGateResult = { status: "build_failed", runs: [], covered: [], error: generated.lastError };
    return { candidate: generated, result, tokens: tokensOf(generator, repairer) };
  }

  const evaluate = (candidate: RewriteCandidate): Promise<RewriteGateResult> =>
    evaluateRewrite({
      repo,
      runner,
      target,
      code: candidate.code,
      opts: { k: config.gate.k, timeoutMs: config.gate.timeout_ms },
      mutation: {
        maxMutants: config.mutation.max_mutants,
        minKilled: config.mutation.min_killed,
        minKilledRatio: config.mutation.min_killed_ratio,
        timeoutMs: config.mutation.timeout_ms,
      },
      abort: args.abort,
      exec: args.exec,
    });

  let result = await evaluate(generated);
  let candidate: RewriteCandidate = { ...generated, status: result.status, ...(result.error ? { lastError: result.error } : {}) };
  if (result.status === "accepted") {
    candidate = { ...candidate, lastError: undefined };
  } else if (!REWRITE_UNREPAIRED.includes(result.status) && config.gate.max_repair_rounds > 0) {
    const repaired = await repairLoop<RewriteCandidate, RewriteGateResult>({
      candidate,
      gateResult: result,
      generator: repairer,
      evaluate,
      maxRounds: config.gate.max_repair_rounds,
      message: rewriteRepairMessage,
      sharedRounds: REWRITE_SHARED_ROUNDS,
      accepted: (c) => ({ ...c, status: "accepted", lastError: undefined }),
      stopOn: REWRITE_UNREPAIRED,
    });
    candidate = repaired.candidate;
    result = repaired.result;
  }
  return { candidate, result, tokens: tokensOf(generator, repairer) };
}
