/**
 * rewriteCase on a temp copy of the audit fixture, with no model and no
 * toolchain. A scripted generator returns canned replies round by round, and a
 * stub runner lists cases with the real case lister and decides each run by
 * which rewrite is in the spec file at that moment, running the fixture's source
 * as it stands on disk (a planted bug included) against that rewrite's
 * assertions. What is real is the prompt, the gate, the repair loop, the
 * replanted bugs and every restore.
 */

import { cp, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { watchForAbort } from "./abort.js";
import type { AuditedCase } from "./audit.js";
import { loadConfig, type Config } from "./config.js";
import { rewriteRepairMessage } from "./repair.js";
import { rewriteCase } from "./rewrite.js";
import { casesIn, jsCases } from "./runners/cases.js";
import type { PromptBlocks, PromptMessage, RepoConfig, RunResult, Runner } from "./types.js";

const FIXTURES = resolve(import.meta.dirname, "..", "fixtures");
const baseConfig = loadConfig(join(FIXTURES, "covergen.fixtures.yaml"));
const SPEC = "src/rates.test.ts";
const SOURCE = "src/rates.ts";
const NAME = "handles a high amount";

const weakCase: AuditedCase = {
  spec: SPEC,
  case: NAME,
  line: 26,
  verdict: "weak_dynamic",
  flags: ["weak_static", "weak_dynamic"],
  reason: "no-tautology: asserts a literal",
  caught: 0,
  planted: 4,
  coveredLines: 2,
  uniqueLines: 2,
  durationMs: 200,
  covered: ["src/rates.ts:8", "src/rates.ts:9"],
  plantedIds: ["src/rates.ts#m8-relational", "src/rates.ts#m8-condition", "src/rates.ts#m8-numeric", "src/rates.ts#m9-return"],
  caughtIds: [],
};

type Rates = { tierFor: (n: number) => unknown };

/** One rewrite the scripted generator can return, and how the stub runner treats it. */
interface Rewrite {
  code: string;
  /** What it asserts, judged against the source on disk. */
  check: (m: Rates) => void;
  caseLines: number[];
  /** Overrides for the k case runs of each evaluation, by index. */
  caseRuns?: Partial<RunResult>[];
}

const bothSides: Rewrite = {
  code: `it("${NAME}", () => {\n  expect(tierFor(5000)).toBe("high");\n  expect(tierFor(1000)).toBe("standard");\n});`,
  check: (m) => {
    if (m.tierFor(5000) !== "high") throw new Error("AssertionError: expected 'high'");
    if (m.tierFor(1000) !== "standard") throw new Error("AssertionError: expected 'standard'");
  },
  caseLines: [8, 9, 11],
};

const typeOnly: Rewrite = {
  code: `it("${NAME}", () => {\n  expect(typeof tierFor(5000)).toBe("string");\n});`,
  check: (m) => {
    if (typeof m.tierFor(5000) !== "string") throw new Error("AssertionError");
  },
  caseLines: [8, 9],
};

const failing: Rewrite = {
  code: `it("${NAME}", () => {\n  expect(tierFor(5000)).toBe("nope");\n});`,
  check: () => undefined,
  caseLines: [8, 9],
  caseRuns: [{ ok: false, exitCode: 1, stderr: "AssertionError: expected 'high' to be 'nope'" }],
};

const flaky: Rewrite = {
  code: `it("${NAME}", () => {\n  expect(tierFor(5001)).toBe("high");\n});`,
  check: () => undefined,
  caseLines: [8, 9],
  caseRuns: [{}, {}, { ok: false, exitCode: 1, stderr: "AssertionError: flaked" }],
};

const renamed = `it("classifies amounts", () => {\n  expect(tierFor(5000)).toBe("high");\n});`;
const tautological = `it("${NAME}", () => {\n  tierFor(5000);\n  expect(true).toBe(true);\n});`;

const KNOWN = [bothSides, typeOnly, failing, flaky];

function load(source: string): Rates {
  const js = source.replace(/^export /gm, "").replace(/\): \w+ \{/g, ") {").replace(/: number/g, "");
  return new Function(`${js}\nreturn { tierFor, applyRate };`)() as Rates;
}

async function checkout(): Promise<RepoConfig> {
  const dir = await mkdtemp(join(tmpdir(), "covergen-rewrite-case-"));
  await cp(join(FIXTURES, "audit-vitest"), dir, { recursive: true });
  const repo = baseConfig.repos.find((r) => r.name === "audit-vitest") as RepoConfig;
  return { ...repo, root: dir, cwd: dir };
}

const ok = (over: Partial<RunResult> = {}): RunResult => ({ ok: true, exitCode: 0, stdout: "", stderr: "", durationMs: 10, ...over });

/** A runner that judges whichever known rewrite is in the spec file at the moment it runs. */
function stubRunner(repo: RepoConfig, pristineSource: string): Runner {
  let index = 0;
  return {
    name: "vitest",
    preflight: async () => undefined,
    listCases: (r, spec) => casesIn(r, spec, jsCases),
    run: async (_repo, opts) => {
      if (!opts.caseFilter) return ok();
      const spec = await readFile(join(repo.cwd, SPEC), "utf8");
      const rewrite = KNOWN.find((k) => spec.includes(k.code.split("\n")[1] as string));
      if (!rewrite) throw new Error("the stub runner ran a case it was not scripted for");
      const source = await readFile(join(repo.cwd, SOURCE), "utf8");
      if (source !== pristineSource) {
        try {
          rewrite.check(load(source));
          return ok();
        } catch (e) {
          return ok({ ok: false, exitCode: 1, stderr: String(e) });
        }
      }
      if (opts.coverage) index = 0;
      const over = rewrite.caseRuns?.[index];
      index += 1;
      if (!opts.coverage) return ok(over);
      const path = join(repo.cwd, "coverage", "lcov.info");
      await mkdir(join(repo.cwd, "coverage"), { recursive: true });
      await writeFile(path, [`SF:${SOURCE}`, ...rewrite.caseLines.map((n) => `DA:${n},1`), "end_of_record", ""].join("\n"), "utf8");
      return ok({ lcovPath: path, ...over });
    },
    specPathFor: (_repo, rel) => rel,
  };
}

interface ChatCall {
  history: PromptMessage[];
  message: string;
  system?: Pick<PromptBlocks, "stable" | "semiStable">;
}

/** Canned replies, one per call, each fenced unless given raw. */
function scriptedGenerator(replies: string[]) {
  const calls: ChatCall[] = [];
  return {
    calls,
    continueChat: async (history: PromptMessage[], message: string, system?: Pick<PromptBlocks, "stable" | "semiStable">) => {
      calls.push({ history, message, system });
      const reply = replies[calls.length - 1];
      if (reply === undefined) throw new Error(`no scripted reply for call ${calls.length}`);
      return reply.startsWith("RAW:") ? reply.slice(4) : `\`\`\`ts\n${reply}\n\`\`\``;
    },
    usage: () => ({ input: 100, output: 10, cacheRead: 0, cacheWrite: 0 }),
  };
}

async function run(replies: string[], opts: { maxRounds?: number; target?: AuditedCase; editSource?: boolean; timeoutMutants?: boolean } = {}) {
  const repo = await checkout();
  if (opts.editSource) {
    const path = join(repo.cwd, SOURCE);
    await writeFile(path, `// a new first line\n${await readFile(path, "utf8")}`, "utf8");
  }
  const specBefore = await readFile(join(repo.cwd, SPEC));
  const sourceBefore = await readFile(join(repo.cwd, SOURCE));
  const config: Config = { ...baseConfig, gate: { ...baseConfig.gate, max_repair_rounds: opts.maxRounds ?? 3 } };
  const generator = scriptedGenerator(replies);
  const inner = stubRunner(repo, sourceBefore.toString("utf8"));
  const runner: Runner = opts.timeoutMutants
    ? {
        ...inner,
        run: async (r, o) => {
          const source = await readFile(join(repo.cwd, SOURCE), "utf8");
          if (source !== sourceBefore.toString("utf8") && !o.coverage && o.caseFilter) {
            return ok({ ok: false, exitCode: 124, timedOut: true, stderr: "covergen: timed out" });
          }
          return inner.run(r, o);
        },
      }
    : inner;
  const outcome = await rewriteCase({
    config,
    repo,
    runner,
    target: opts.target ?? weakCase,
    generator,
    repairer: generator,
    abort: watchForAbort({ on: () => undefined, off: () => undefined }),
  });
  const unchanged =
    (await readFile(join(repo.cwd, SPEC))).equals(specBefore) && (await readFile(join(repo.cwd, SOURCE))).equals(sourceBefore);
  return { ...outcome, calls: generator.calls, unchanged };
}

describe("rewriteCase", () => {
  it("accepts a rewrite on the first round and returns its code, the file left as it was", async () => {
    const r = await run([bothSides.code]);
    expect(r.result.status).toBe("accepted");
    expect(r.candidate.status).toBe("accepted");
    expect(r.candidate.code).toBe(bothSides.code);
    expect(r.candidate.lastError).toBeUndefined();
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]?.history).toEqual([]);
    expect(r.calls[0]?.message.split("\n")[0]).toBe(`Case to rewrite: "${NAME}" in ${SPEC}, lines 26 to 29.`);
    expect(r.calls[0]?.message).toContain("line 8: relational: > to <=");
    expect(r.tokens).toEqual({ input: 100, output: 10, cacheRead: 0, cacheWrite: 0 });
    expect(r.unchanged).toBe(true);
  });

  it("repairs weak_assertions with the survivors named, then accepts on round two", async () => {
    const r = await run([typeOnly.code, bothSides.code]);
    expect(r.result.status).toBe("accepted");
    expect(r.candidate.code).toBe(bothSides.code);
    expect(r.candidate.attempts).toBe(2);
    expect(r.calls).toHaveLength(2);
    const repair = r.calls[1] as ChatCall;
    expect(repair.history.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(repair.message).toContain("still passed after each of these changes");
    expect(repair.message).toContain("line 8: relational: > to <=");
    expect(repair.system).toEqual(r.candidate.system);
    // The history the candidate carries holds the survivors turn.
    expect(r.candidate.history[2]?.content).toContain("line 8: relational: > to <=");
    expect(r.unchanged).toBe(true);
  });

  it("repairs a renamed case by restating the required name", async () => {
    const r = await run([renamed, bothSides.code]);
    expect(r.result.status).toBe("accepted");
    expect(r.calls[1]?.message).toContain(`named exactly "${NAME}"`);
    expect(r.calls[1]?.message).toContain('"classifies amounts"');
    expect(r.unchanged).toBe(true);
  });

  it("freezes after max_repair_rounds", async () => {
    const r = await run([failing.code, failing.code, failing.code, bothSides.code], { maxRounds: 2 });
    expect(r.result.status).toBe("test_failed");
    expect(r.candidate.status).toBe("frozen");
    expect(r.calls).toHaveLength(3);
    expect(r.calls[1]?.message).toContain("That rewrite built but failed");
    expect(r.unchanged).toBe(true);
  });

  it("does not repair a rewrite whose planted runs all timed out", async () => {
    const r = await run([bothSides.code, failing.code], { timeoutMutants: true });
    expect(r.result.status).toBe("not_judged");
    expect(r.candidate.status).toBe("not_judged");
    expect(r.calls).toHaveLength(1);
    expect(r.unchanged).toBe(true);
  });

  it("never repairs a rule hit", async () => {
    const r = await run([tautological, bothSides.code]);
    expect(r.result.status).toBe("tautological");
    expect(r.candidate.status).toBe("tautological");
    expect(r.calls).toHaveLength(1);
    expect(r.unchanged).toBe(true);
  });

  it("stops at a rule hit reached during repair", async () => {
    const r = await run([failing.code, tautological, bothSides.code]);
    expect(r.result.status).toBe("tautological");
    expect(r.candidate.status).toBe("tautological");
    expect(r.calls).toHaveLength(2);
    expect(r.unchanged).toBe(true);
  });

  it("never repairs stale evidence: a planted bug that no longer reproduces", async () => {
    const r = await run([bothSides.code, bothSides.code], { editSource: true });
    expect(r.result.status).toBe("source_moved");
    expect(r.calls).toHaveLength(1);
    expect(r.unchanged).toBe(true);
  });

  it("returns source_moved without calling a model when the case is gone from the spec", async () => {
    const r = await run([bothSides.code], { target: { ...weakCase, case: "a case renamed since the audit" } });
    expect(r.result.status).toBe("source_moved");
    expect(r.candidate.status).toBe("source_moved");
    expect(r.calls).toHaveLength(0);
    expect(r.unchanged).toBe(true);
  });

  it("gives flaky exactly one round", async () => {
    const r = await run([flaky.code, flaky.code, bothSides.code]);
    expect(r.result.status).toBe("flaky");
    expect(r.candidate.status).toBe("frozen");
    expect(r.calls).toHaveLength(2);
    expect(r.calls[1]?.message).toContain("not deterministic");
    expect(r.unchanged).toBe(true);
  });

  it("freezes a first reply with no single fenced block and evaluates nothing", async () => {
    const r = await run(["RAW:I would rather not."]);
    expect(r.candidate.status).toBe("frozen");
    expect(r.result.status).toBe("build_failed");
    expect(r.result.error).toContain("no fenced code block");
    expect(r.result.runs).toEqual([]);
    expect(r.unchanged).toBe(true);
  });
});

describe("rewriteRepairMessage", () => {
  const candidate = {
    caseName: NAME,
    spec: SPEC,
    originalCaught: [
      { id: "src/rates.ts#m8-relational", line: 8, description: "relational: > to <=" },
      { id: "src/rates.ts#m9-return", line: 9, description: "return: string emptied" },
    ],
  };

  it("names the bugs the original caught that the rewrite lets through, for kills_lost", () => {
    const m = rewriteRepairMessage(candidate, {
      status: "kills_lost",
      error: "no longer catches src/rates.ts#m9-return",
      mutation: { survivors: [], caughtIds: ["src/rates.ts#m8-relational"] },
    });
    expect(m).toContain("- line 9: return: string emptied");
    expect(m).not.toContain("line 8:");
  });

  it("names the lines a rewrite stopped running, for coverage_lost", () => {
    expect(rewriteRepairMessage(candidate, { status: "coverage_lost", error: "no longer covers src/rates.ts:9" })).toContain(
      "no longer covers src/rates.ts:9",
    );
  });

  it("quotes the sibling failure, for spec_broken", () => {
    const m = rewriteRepairMessage(candidate, { status: "spec_broken", error: "FAIL adds the rate and rounds" });
    expect(m).toContain(`the rest of ${SPEC} fails`);
    expect(m).toContain("FAIL adds the rate and rounds");
  });

  it("asks for one fenced case for anything else", () => {
    expect(rewriteRepairMessage(candidate, { status: "something_else" })).toContain("exactly one fenced code block");
  });
});
