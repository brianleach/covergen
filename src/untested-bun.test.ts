/**
 * Where bun's own line list and the one counted from the text differ, on the
 * untested-bun fixture with the real bun. `src/shipping.ts` has one line of each kind:
 * the import on line 2, which bun counts as run once the file loads, and the return
 * type on line 15, which bun has no entry for. Neither may look gained or lost.
 */

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { watchForAbort } from "./abort.js";
import { findRepo, loadConfig } from "./config.js";
import { evaluate } from "./gate.js";
import { extractCode } from "./generate.js";
import { createLogger } from "./logger.js";
import { discardCoverageDir, parseLcov, readLcov } from "./lcov.js";
import { createBunRunner } from "./runners/bun.js";
import { runCommand } from "./runners/exec.js";
import { sweepTargets } from "./sweep.js";
import type { Candidate, CoverageMap, GateResult, RepoConfig, RunOptions } from "./types.js";

const CHECKOUT = resolve(import.meta.dirname, "..");
const SOURCE = "src/shipping.ts";
const SPEC = "src/shipping.test.ts";
const IMPORT_LINE = 2;
const RETURN_TYPE_LINE = 15;

const hasBun = spawnSync("bun", ["--version"], { stdio: "ignore" }).status === 0;

describe.skipIf(!hasBun)(`a source file with no test on bun${hasBun ? "" : " (skipped: `bun --version` failed: bun is not on PATH)"}`, () => {
  const config = loadConfig(join(CHECKOUT, "fixtures", "covergen.fixtures.yaml"));
  const fixture = findRepo(config, "untested-bun");
  const reply = extractCode(readFileSync(join(fixture.cwd, "replies", "shipping.md"), "utf8"));
  /** What bun wrote on the last coverage run, before the runner changed anything. */
  let raw = "";
  const abort = watchForAbort({ on: () => undefined, off: () => undefined });
  const runner = createBunRunner(async (cmd, opts) => {
    const res = await runCommand(cmd, opts);
    const dir = cmd.find((arg) => arg.startsWith("--coverage-dir="))?.slice("--coverage-dir=".length);
    if (dir) raw = readFileSync(join(dir, "lcov.info"), "utf8");
    return res;
  });
  let dir: string;
  let repo: RepoConfig;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "covergen-untested-bun-"));
    cpSync(fixture.cwd, dir, { recursive: true, filter: (src) => !src.endsWith(".covergen") });
    // Importing this one fails, as a file that starts a server or a script would do harm.
    writeFileSync(join(dir, "src", "main.ts"), 'throw new Error("this module was loaded");\n');
    writeFileSync(join(dir, "src", "shapes.ts"), "export interface Shape {\n  sides: number;\n}\n");
    repo = { ...fixture, root: dir, cwd: dir };
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  async function measure(opts: Partial<RunOptions>): Promise<CoverageMap> {
    const res = await runner.run(repo, { files: [], coverage: true, timeoutMs: 60_000, ...opts });
    expect(res.ok, `${res.stderr}\n${res.stdout}`).toBe(true);
    const map = await readLcov(res.lcovPath!, { cwd: dir });
    await discardCoverageDir(res.lcovPath!);
    return map;
  }
  const baseline = () => measure({ wholeProject: true });

  /** The gate's verdict on `code` as the first spec for the source. */
  async function firstSpec(code: string): Promise<GateResult> {
    const candidate: Candidate = {
      id: "canned",
      hash: "canned",
      segment: { path: SOURCE, startLine: 1, endLine: 25, uncoveredLines: [], text: "" },
      specPath: SPEC,
      code,
      wholeFile: true,
      status: "generated",
      attempts: 1,
      history: [],
    };
    return evaluate({ repo, runner, candidate, baseline: await baseline(), sourceRel: SOURCE, opts: { k: 2, timeoutMs: 60_000 }, abort });
  }

  it("is in the baseline at 0%, read as text and never imported", async () => {
    const map = await baseline();
    expect(raw.match(/^SF:.*$/gm)).toEqual(["SF:src/rates.ts"]);
    expect([...map.keys()].sort()).toEqual(["src/ledger.ts", "src/main.ts", "src/rates.ts", "src/shapes.ts", SOURCE]);
    expect([...map.get(SOURCE)!.lines]).toEqual([12, 13, 14, 15, 17, 18, 20, 21, 23, 24].map((line) => [line, 0]));
    expect([...map.get("src/main.ts")!.lines]).toEqual([[1, 0]]);
    expect([...map.get("src/shapes.ts")!.lines]).toEqual([]);
    expect(await measure({})).toEqual(new Map([["src/rates.ts", map.get("src/rates.ts")]]));
  }, 120_000);

  it("shows no line gained or lost where bun's own list differs from the counted one", async () => {
    const { status, delta } = await firstSpec(reply);
    const listed = parseLcov(raw, { cwd: dir }).get(SOURCE)!.lines;
    expect(listed.get(IMPORT_LINE)).toBeGreaterThan(0);
    expect(listed.has(RETURN_TYPE_LINE)).toBe(false);

    expect(status).toBe("accepted");
    expect(delta).toEqual({
      path: SOURCE,
      newlyCovered: [12, 13, 14, 17, 18, 20, 21, 23, 24],
      lost: [],
      before: { covered: 0, total: 10 },
      after: { covered: 9, total: 10 },
    });

    writeFileSync(join(dir, SPEC), `${reply}\n`);
    try {
      const alone = await measure({ files: [SPEC], env: { COVERGEN_SOURCE: SOURCE } });
      const suite = await baseline();
      expect([...suite.get(SOURCE)!.lines.keys()]).toEqual([...alone.get(SOURCE)!.lines.keys()]);
      expect(suite.get(SOURCE)!.lines.has(RETURN_TYPE_LINE)).toBe(false);
    } finally {
      rmSync(join(dir, SPEC));
    }
  }, 120_000);

  it("turns down a first test that only loads the file", async () => {
    const result = await firstSpec('import { expect, it } from "bun:test";\nimport { quote } from "./shipping.js";\n\nit("exists", () => {\n  expect(typeof quote).toBe("function");\n});');
    expect([result.status, result.delta?.newlyCovered, result.error]).toEqual(["no_coverage_gain", [], "passed but covered no new lines"]);
    expect(existsSync(join(dir, SPEC))).toBe(false);
  }, 120_000);

  it("lists neither bun's own test files nor a link, and a sweep puts them last", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "covergen-untested-bun-names-"));
    try {
      mkdirSync(join(cwd, "src"));
      const write = (rel: string, text: string) => writeFileSync(join(cwd, rel), text);
      const spec = 'import { expect, it } from "bun:test";\nimport { twice } from "./a.js";\n\nit("doubles", () => {\n  expect(twice(2)).toBe(4);\n});\n';
      write("src/a.ts", "export function twice(n: number): number {\n  return n * 2;\n}\n");
      write("src/a_test.ts", spec);
      write("src/a_spec.ts", spec);
      write("src/untested.ts", "export const one = 1;\n");
      write("outside.ts", "export const two = 2;\n");
      symlinkSync("a.ts", join(cwd, "src", "link.ts"));
      symlinkSync("../outside.ts", join(cwd, "src", "outside.ts"));
      const named: RepoConfig = { ...fixture, root: cwd, cwd };

      const res = await runner.run(named, { files: [], coverage: true, timeoutMs: 60_000, wholeProject: true });
      expect(`${res.stdout}${res.stderr}`).toContain("across 2 files");
      expect([...(await readLcov(res.lcovPath!, { cwd })).keys()]).toEqual(["src/a.ts", "src/untested.ts"]);
      // Every file still counts as a source. Only the one with a line to cover comes before the covered one.
      const targets = await sweepTargets({ config, repo: named, log: createLogger({ level: "silent" }), order: "gap", limit: 2 });
      expect(targets).toEqual(["src/untested.ts", "src/a.ts"]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 120_000);
});
