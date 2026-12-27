/**
 * The rewrite gate on the audit fixture, with no toolchain: a stub runner lists
 * cases with the real case lister, writes the lcov a scripted case run covers,
 * and decides a planted bug by actually running the fixture's source as it
 * stands on disk against the rewritten case's assertions. What is real is the
 * fixture's text, the span, the replacement, the rules, the replanted and fresh
 * bugs, and every restore.
 */

import { cp, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { Stopped, watchForAbort } from "./abort.js";
import type { AuditedCase } from "./audit.js";
import { loadConfig } from "./config.js";
import { lineFingerprint, parseMutantId } from "./replant.js";
import { replaceCase, evaluateRewrite, type RewriteArgs } from "./rewrite-gate.js";
import { blockSpanAt } from "./segments.js";
import { casesIn, jsCases } from "./runners/cases.js";
import type { RepoConfig, RunOptions, RunResult, Runner } from "./types.js";

const FIXTURES = resolve(import.meta.dirname, "..", "fixtures");
const config = loadConfig(join(FIXTURES, "covergen.fixtures.yaml"));
const SPEC = "src/rates.test.ts";
const SOURCE = "src/rates.ts";

describe("replaceCase", () => {
  const js = [
    'describe("a", () => {',
    '  it("first", () => {',
    "    expect(1).toBe(1);",
    "  });",
    "",
    '  describe("inner", () => {',
    '    it("nested", () => {',
    "      expect(2).toBe(2);",
    "    });",
    "  });",
    "",
    '  it("last", () => {',
    "    expect(3).toBe(3);",
    "  });",
    "});",
    "",
  ].join("\n");
  const code = 'it("x", () => {\n  expect(f()).toBe(1);\n});';

  it("replaces the first case and leaves every other line alone", () => {
    const out = replaceCase(js, { start: 2, end: 4 }, code, "  ").split("\n");
    expect(out.slice(1, 4)).toEqual(['  it("x", () => {', "    expect(f()).toBe(1);", "  });"]);
    expect(out.slice(4)).toEqual(js.split("\n").slice(4));
    expect(out[0]).toBe('describe("a", () => {');
  });

  it("replaces the last case and keeps the closing lines and the trailing newline", () => {
    const out = replaceCase(js, { start: 12, end: 14 }, code, "  ");
    expect(out.endsWith('  it("x", () => {\n    expect(f()).toBe(1);\n  });\n});\n')).toBe(true);
    expect(out.split("\n").slice(0, 11)).toEqual(js.split("\n").slice(0, 11));
  });

  it("re-indents a replacement to a nested case's indent, whatever indent it came with", () => {
    const indented = code.split("\n").map((l) => `        ${l}`).join("\n");
    const out = replaceCase(js, { start: 7, end: 9 }, `\n${indented}\n\n`, "    ").split("\n");
    expect(out.slice(6, 9)).toEqual(['    it("x", () => {', "      expect(f()).toBe(1);", "    });"]);
    expect(out[9]).toBe("  });");
    expect(out.length).toBe(js.split("\n").length);
  });

  it("replaces a Go test function", () => {
    const go = ["package rates", "", "func TestA(t *testing.T) {", "\tif A() != 1 {", "\t\tt.Fatal(1)", "\t}", "}", "", "func TestB(t *testing.T) {}", ""].join("\n");
    const out = replaceCase(go, { start: 3, end: 7 }, "func TestA(t *testing.T) {\n\tif A() != 2 {\n\t\tt.Fatal(2)\n\t}\n}", "");
    expect(out).toBe(go.replace("A() != 1", "A() != 2").replace("Fatal(1)", "Fatal(2)"));
  });

  it("replaces a pytest class method on its span, re-indented under the class, with the decorators the replacement carries", () => {
    const py = [
      "class TestFees:",
      "    @pytest.mark.slow",
      "    def test_a(self):",
      "        assert f() == 1",
      "",
      "    def test_b(self):",
      "        assert g()",
      "",
    ].join("\n");
    const span = blockSpanAt("tests/test_fees.py", py.split("\n"), 3);
    expect(span).toEqual({ start: 2, end: 4 });
    const code = ["@pytest.mark.parametrize(", '    "n",', "    [1, 2],", ")", "def test_a(self, n):", "    assert f() == n"].join("\n");
    const out = replaceCase(py, span!, code, "    ").split("\n");
    expect(out).toEqual([
      "class TestFees:",
      "    @pytest.mark.parametrize(",
      '        "n",',
      "        [1, 2],",
      "    )",
      "    def test_a(self, n):",
      "        assert f() == n",
      "",
      "    def test_b(self):",
      "        assert g()",
      "",
    ]);
  });

  it("keeps CRLF line endings, on the replaced lines too", () => {
    const crlf = js.replace(/\n/g, "\r\n");
    const out = replaceCase(crlf, { start: 2, end: 4 }, code.replace(/\n/g, "\r\n"), "  ");
    expect(out.replace(/\r\n/g, "")).not.toContain("\n");
    expect(out).toContain('  it("x", () => {\r\n    expect(f()).toBe(1);\r\n  });\r\n');
    expect(out.endsWith("});\r\n")).toBe(true);
  });
});

/** The fixture's "handles a high amount" case as the audit reports it: covers tierFor's high branch, catches nothing. */
const weakCase: AuditedCase = {
  spec: SPEC,
  case: "handles a high amount",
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

/** A rewrite that checks both sides of the comparison the original never checked. */
const bothSides = `it("handles a high amount", () => {
  expect(tierFor(5000)).toBe("high");
  expect(tierFor(1000)).toBe("standard");
});`;

/** What the rewrite asserts, run against whatever rates.ts says now. Throws when an assertion fails. */
type Rates = { tierFor: (n: number) => unknown; applyRate: (a: number, r: number) => unknown };
const checksBothSides = (m: Rates): void => {
  if (m.tierFor(5000) !== "high") throw new Error("AssertionError: expected 'high'");
  if (m.tierFor(1000) !== "standard") throw new Error("AssertionError: expected 'standard'");
};

/** The fixture's source, loaded as plain JavaScript from the bytes on disk. */
function load(source: string): Rates {
  const js = source.replace(/^export /gm, "").replace(/\): \w+ \{/g, ") {").replace(/: number/g, "");
  return new Function(`${js}\nreturn { tierFor, applyRate };`)() as Rates;
}

async function checkout(): Promise<RepoConfig> {
  const dir = await mkdtemp(join(tmpdir(), "covergen-rewrite-"));
  await cp(join(FIXTURES, "audit-vitest"), dir, { recursive: true });
  const repo = config.repos.find((r) => r.name === "audit-vitest") as RepoConfig;
  return { ...repo, root: dir, cwd: dir };
}

interface Script {
  /** What the rewritten case asserts, judged against the source on disk at each run. */
  check?: (m: Rates) => void;
  /** Lines of rates.ts the case's coverage run covers. */
  caseLines?: number[];
  /** Overrides for the k case runs, by index. */
  caseRuns?: Partial<RunResult>[];
  /** Override for every planted-bug run. */
  mutantRun?: Partial<RunResult>;
  wholeFile?: Partial<RunResult>;
  checkSpec?: string;
  /** Throw from the run that plants a bug. */
  throwOnMutant?: boolean;
}

const ok = (over: Partial<RunResult> = {}): RunResult => ({ ok: true, exitCode: 0, stdout: "", stderr: "", durationMs: 10, ...over });
const fail = (stderr: string): Partial<RunResult> => ({ ok: false, exitCode: 1, stderr });

function scripted(repo: RepoConfig, script: Script): { runner: Runner; calls: RunOptions[] } {
  const calls: RunOptions[] = [];
  let caseRun = 0;
  let original: string | undefined;
  const runner: Runner = {
    name: "vitest",
    preflight: async () => undefined,
    checkSpec: async () => script.checkSpec,
    listCases: (r, spec) => casesIn(r, spec, jsCases),
    run: async (_repo, opts) => {
      calls.push(opts);
      const source = await readFile(join(repo.cwd, SOURCE), "utf8");
      original ??= source;
      if (!opts.caseFilter) return ok(script.wholeFile);
      if (source !== original) {
        if (script.throwOnMutant) throw new Error("runner crashed");
        if (script.mutantRun?.timedOut) return ok(script.mutantRun);
        try {
          (script.check ?? checksBothSides)(load(source));
          return ok(script.mutantRun);
        } catch (e) {
          return ok(fail(String(e)));
        }
      }
      const index = caseRun;
      caseRun += 1;
      if (!opts.coverage) return ok(script.caseRuns?.[index]);
      const path = join(repo.cwd, "coverage", "lcov.info");
      await mkdir(join(repo.cwd, "coverage"), { recursive: true });
      const lines = script.caseLines ?? [8, 9, 11];
      await writeFile(path, [`SF:${SOURCE}`, ...lines.map((n) => `DA:${n},1`), "end_of_record", ""].join("\n"), "utf8");
      return ok({ lcovPath: path, ...script.caseRuns?.[index] });
    },
    specPathFor: (_repo, rel) => rel,
  };
  return { runner, calls };
}

const mutation = { maxMutants: 5, minKilled: 2, minKilledRatio: 0.6, timeoutMs: 1000 };

async function gate(over: Partial<RewriteArgs> & { script?: Script } = {}) {
  const repo = over.repo ?? (await checkout());
  const spec = await readFile(join(repo.cwd, SPEC));
  const source = await readFile(join(repo.cwd, SOURCE));
  const { runner, calls } = scripted(repo, over.script ?? {});
  const run = () =>
    evaluateRewrite({ repo, runner: over.runner ?? runner, target: weakCase, code: bothSides, opts: { k: 3, timeoutMs: 1000 }, mutation, abort: watchForAbort({ on: () => undefined, off: () => undefined }), ...over });
  const restored = async (): Promise<boolean> =>
    (await readFile(join(repo.cwd, SPEC))).equals(spec) && (await readFile(join(repo.cwd, SOURCE))).equals(source);
  return { repo, calls, run, restored };
}

describe("evaluateRewrite", () => {
  it("puts the source and the spec back at once on a signal, and plants no further bug", async () => {
    const repo = await checkout();
    const pristine = [await readFile(join(repo.cwd, SOURCE)), await readFile(join(repo.cwd, SPEC))];
    const inner = scripted(repo, {});
    let handler: ((signal: NodeJS.Signals) => void) | undefined;
    const abort = watchForAbort({ on: (_signal, h) => (handler = h), off: () => undefined });
    let planted = 0;
    let after: Buffer[] = [];
    const runner: Runner = {
      ...inner.runner,
      run: async (r, opts) => {
        if (!(await readFile(join(repo.cwd, SOURCE))).equals(pristine[0] as Buffer)) {
          planted += 1;
          handler?.("SIGINT");
          after = [await readFile(join(repo.cwd, SOURCE)), await readFile(join(repo.cwd, SPEC))];
        }
        return inner.runner.run(r, opts);
      },
    };
    const g = await gate({ repo, runner, abort });
    await expect(g.run()).rejects.toThrow(Stopped);
    expect(planted).toBe(1);
    expect(after).toEqual(pristine);
    expect(await g.restored()).toBe(true);
  });

  it("accepts a rewrite of the weak case that catches the tierFor comparison bug the original missed", async () => {
    const g = await gate();
    const result = await g.run();
    expect(result.error).toBeUndefined();
    expect(result.status).toBe("accepted");
    expect(result.covered).toEqual(["src/rates.ts:8", "src/rates.ts:9", "src/rates.ts:11"]);
    expect(result.mutation?.caughtIds).toContain("src/rates.ts#m8-relational");
    expect(result.mutation?.replanted).toBe(4);
    // Line 11 is the rewrite's own reach beyond the original, so a fresh bug lands there.
    expect(result.mutation?.caughtIds).toContain("src/rates.ts#m11-return");
    // 1000 to 1001 cannot be seen from 1000 and 5000: the one survivor, named.
    expect(result.mutation?.survivorIds).toEqual(["src/rates.ts#m8-numeric"]);
    expect(result.mutation).toMatchObject({ tried: 5, killed: 4 });
    expect(await g.restored()).toBe(true);
    // Every case run is filtered to the case by name; the one whole-file run is not.
    expect(g.calls.filter((c) => !c.caseFilter)).toHaveLength(1);
    expect(g.calls.filter((c) => c.caseFilter).every((c) => c.caseFilter === "handles a high amount")).toBe(true);
  });

  it("does not count timed-out mutant runs as catching or missing, and leaves the rewrite unjudged", async () => {
    const g = await gate({ script: { mutantRun: { ok: false, exitCode: 124, timedOut: true, stderr: "covergen: timed out" } } });
    const result = await g.run();

    expect(result.status).toBe("not_judged");
    expect(result.error).toContain("timed out");
    expect(result.mutation).toMatchObject({ tried: 0, killed: 0 });
    expect(result.mutation?.notJudged).toBeGreaterThan(0);
  });

  it("does not read a timed-out replanted bug the original caught as kills_lost", async () => {
    const target = { ...weakCase, caught: 1, caughtIds: ["src/rates.ts#m8-relational"] };
    const g = await gate({
      target,
      script: { mutantRun: { ok: false, exitCode: 124, timedOut: true, stderr: "covergen: timed out" } },
    });
    const result = await g.run();

    expect(result.status).toBe("not_judged");
    expect(result.status).not.toBe("kills_lost");
    expect(result.mutation?.notJudged).toBeGreaterThan(0);
  });

  it("returns the rule status before anything is written or run", async () => {
    const g = await gate({ code: 'it("handles a high amount", () => {\n  tierFor(5000);\n  expect(true).toBe(true);\n});' });
    const result = await g.run();
    expect(result.status).toBe("tautological");
    expect(g.calls).toEqual([]);
    expect(await g.restored()).toBe(true);
  });

  it("refuses a renamed case, since the name is the filter it would be judged by", async () => {
    const g = await gate({ code: bothSides.replace("handles a high amount", "classifies amounts") });
    const result = await g.run();
    expect(result.status).toBe("case_renamed");
    expect(result.error).toContain('"classifies amounts"');
    expect(g.calls).toEqual([]);
    expect(await g.restored()).toBe(true);
  });

  it("refuses a replacement that is two cases", async () => {
    const g = await gate({ code: `${bothSides}\n\n${bothSides.replace("handles a high amount", "another")}` });
    expect((await g.run()).status).toBe("case_renamed");
    expect(await g.restored()).toBe(true);
  });

  it("reports the runner's spec check as build_failed", async () => {
    const g = await gate({ script: { checkSpec: "not formatted" } });
    expect(await g.run()).toMatchObject({ status: "build_failed", error: "not formatted" });
    expect(await g.restored()).toBe(true);
  });

  it("classifies a first run that never got to a test as build_failed", async () => {
    const g = await gate({ script: { caseRuns: [fail("SyntaxError: Unexpected token")] } });
    expect((await g.run()).status).toBe("build_failed");
    expect(await g.restored()).toBe(true);
  });

  it("classifies a first run that failed an assertion as test_failed", async () => {
    const g = await gate({ script: { caseRuns: [fail("AssertionError: expected 'high'")] } });
    expect((await g.run()).status).toBe("test_failed");
    expect(await g.restored()).toBe(true);
  });

  it("calls a later failure of the k runs flaky", async () => {
    const g = await gate({ script: { caseRuns: [{}, {}, fail("AssertionError")] } });
    const result = await g.run();
    expect(result.status).toBe("flaky");
    expect(result.runs).toHaveLength(3);
    expect(await g.restored()).toBe(true);
  });

  it("refuses a rewrite that breaks a sibling case in its file", async () => {
    const g = await gate({ script: { wholeFile: fail("FAIL adds the rate and rounds") } });
    const result = await g.run();
    expect(result.status).toBe("spec_broken");
    expect(result.error).toContain("adds the rate and rounds");
    expect(await g.restored()).toBe(true);
  });

  it("refuses a rewrite that no longer covers a line the original covered, and names it", async () => {
    const g = await gate({ script: { caseLines: [8, 11] } });
    const result = await g.run();
    expect(result.status).toBe("coverage_lost");
    expect(result.error).toBe("no longer covers src/rates.ts:9");
    expect(await g.restored()).toBe(true);
  });

  it("runs the repo's validate commands with the rewrite in place", async () => {
    const repo = await checkout();
    let seen = "";
    const exec: RewriteArgs["exec"] = async () => {
      seen = await readFile(join(repo.cwd, SPEC), "utf8");
      return { exitCode: 2, stdout: "", stderr: "type error", durationMs: 1 };
    };
    const g = await gate({ repo: { ...repo, validate: [["tsc", "--noEmit"]] }, exec });
    const result = await g.run();
    expect(result.status).toBe("build_failed");
    expect(result.error).toContain("tsc --noEmit");
    expect(seen).toContain('expect(tierFor(1000)).toBe("standard");');
    expect(await g.restored()).toBe(true);
  });

  it("refuses a rewrite that no longer catches a bug the original caught, naming it", async () => {
    const g = await gate({ target: { ...weakCase, caught: 1, caughtIds: ["src/rates.ts#m8-numeric"] } });
    const result = await g.run();
    expect(result.status).toBe("kills_lost");
    expect(result.error).toBe("no longer catches src/rates.ts#m8-numeric");
    expect(await g.restored()).toBe(true);
  });

  it("refuses a rewrite that catches no more than the original did", async () => {
    const caught = ["src/rates.ts#m8-relational", "src/rates.ts#m8-condition", "src/rates.ts#m9-return"];
    const highOnly = (m: Rates): void => {
      if (m.tierFor(5000) !== "high") throw new Error("AssertionError");
    };
    const g = await gate({ target: { ...weakCase, caught: 3, caughtIds: caught }, script: { check: highOnly, caseLines: [8, 9] } });
    const result = await g.run();
    expect(result.status).toBe("weak_assertions");
    expect(result.error).toContain("the original caught 3");
    expect(result.error).toContain("src/rates.ts#m8-numeric line 8");
    expect(await g.restored()).toBe(true);
  });

  it("refuses a rewrite below the configured thresholds and lists the survivors", async () => {
    const typeOnly = (m: Rates): void => {
      if (typeof m.tierFor(5000) !== "string") throw new Error("AssertionError");
    };
    const g = await gate({ script: { check: typeOnly, caseLines: [8, 9] } });
    const result = await g.run();
    expect(result.status).toBe("weak_assertions");
    expect(result.error).toContain("caught 1 of 4 planted bugs");
    expect(result.error).toContain("m8-relational line 8: relational: > to <=");
    expect(await g.restored()).toBe(true);
  });

  it("returns source_moved when a planted bug no longer reproduces after the source was edited", async () => {
    const repo = await checkout();
    const path = join(repo.cwd, SOURCE);
    await writeFile(path, `// a new first line\n${await readFile(path, "utf8")}`, "utf8");
    const g = await gate({ repo });
    const result = await g.run();
    expect(result.status).toBe("source_moved");
    expect(result.error).toContain("src/rates.ts#m8-relational");
    expect(await g.restored()).toBe(true);
  });

  it("returns source_moved naming the id when its line was edited since the audit but keeps the same operator", async () => {
    const repo = await checkout();
    const path = join(repo.cwd, SOURCE);
    const lines = (await readFile(path, "utf8")).split("\n");
    const plantedLines = Object.fromEntries((weakCase.plantedIds ?? []).map((id) => [id, lineFingerprint(lines[(parseMutantId(id)?.line ?? 0) - 1] ?? "")]));
    // Same operators on the same line, different text: the id alone would replant a different bug.
    await writeFile(path, (await readFile(path, "utf8")).replace("if (amount > 1000) {", "if (amount > 2000) {"), "utf8");
    const g = await gate({ repo, target: { ...weakCase, plantedLines } });
    const result = await g.run();
    expect(result.status).toBe("source_moved");
    expect(result.error).toContain("src/rates.ts#m8-relational");
    expect(result.error).not.toContain("src/rates.ts#m9-return");
    expect(await g.restored()).toBe(true);
    // Without the fingerprints, as an old report reads, the edit goes unnoticed and the rewrite is judged.
    const old = await gate({ repo });
    expect((await old.run()).status).not.toBe("source_moved");
    expect(await old.restored()).toBe(true);
  });

  it("returns source_moved when the spec no longer has the case by that name", async () => {
    const g = await gate({ target: { ...weakCase, case: "a case that was renamed since" } });
    const result = await g.run();
    expect(result.status).toBe("source_moved");
    expect(g.calls).toEqual([]);
    expect(await g.restored()).toBe(true);
  });

  it("restores the spec and the source byte for byte when the runner throws mid spot-check", async () => {
    const g = await gate({ script: { throwOnMutant: true } });
    await expect(g.run()).rejects.toThrow("runner crashed");
    expect(await g.restored()).toBe(true);
  });

  it("refuses a runner that cannot name a case, before touching anything", async () => {
    const repo = await checkout();
    const { runner } = scripted(repo, {});
    const g = await gate({ repo, runner: { ...runner, listCases: undefined } });
    await expect(g.run()).rejects.toThrow("cannot name a single case");
    expect(await g.restored()).toBe(true);
  });
});
