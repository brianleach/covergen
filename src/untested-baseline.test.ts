/**
 * A source file no test loads, from the baseline to its first accepted test, on the
 * node-test-min fixture with real Node. The generator is a canned reply, so no model
 * is called. Works on a committed temp copy, since a sweep reads git.
 *
 * Only `src/shipping.ts` is asserted on: Node versions disagree on some figures for
 * files a test does load.
 */

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findRepo, loadConfig } from "./config.js";
import { hashCode, type Generator } from "./generate.js";
import { createLogger } from "./logger.js";
import { runPipeline } from "./pipeline.js";
import { sweepTargets } from "./sweep.js";
import type { RepoConfig } from "./types.js";

const CHECKOUT = resolve(import.meta.dirname, "..");
const SOURCE = "src/shipping.ts";
const SPEC = "src/shipping.test.ts";

const REPLY = `import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { quote } from "./shipping.js";

describe("quote", () => {
  it("doubles the base for a parcel over two kilos", () => {
    assert.equal(quote({ grams: 2001 }, "near"), 800);
  });

  it("adds the express fee on a far parcel", () => {
    assert.equal(quote({ grams: 500, express: true }, "far"), 1000);
  });

  it("adds the far surcharge before the rate", () => {
    assert.equal(quote({ grams: 500 }, "far"), 715);
    assert.equal(quote({ grams: 500, express: true }, "near"), 440);
  });
});`;

/** Answers every segment with `REPLY`, and fails the test if a repair round is asked for. */
function replay(): Generator & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    async generate(_blocks, segment, specPath, wholeFile) {
      asked.push(segment.path);
      return { id: "canned", hash: hashCode(REPLY), segment, specPath, code: REPLY, wholeFile, status: "generated", attempts: 1, history: [] };
    },
    continueChat: async (_history, message) => {
      throw new Error(`the canned reply was not accepted: ${message}`);
    },
    usage: () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
  };
}

describe("a source file with no test, on node-test-min", () => {
  const loaded = loadConfig(join(CHECKOUT, "fixtures", "covergen.fixtures.yaml"));
  // One model for both jobs, so the canned generator also does the repairs and nothing reaches the network.
  const config = { ...loaded, anthropic: { ...loaded.anthropic, repair_model: loaded.anthropic.generator_model } };
  const log = createLogger({ level: "silent" });
  let dir: string;
  let repo: RepoConfig;

  beforeAll(() => {
    const fixture = findRepo(config, "node-test-min");
    dir = mkdtempSync(join(tmpdir(), "covergen-untested-"));
    cpSync(fixture.cwd, dir, { recursive: true, filter: (src) => !src.endsWith(".covergen") });
    symlinkSync(join(CHECKOUT, "node_modules"), join(dir, "node_modules"), "dir");
    writeFileSync(join(dir, ".gitignore"), ".covergen/\nnode_modules\n");
    const identity = ["-c", "user.name=covergen test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false"];
    for (const args of [["init", "--quiet"], ["add", "-A"], [...identity, "commit", "--quiet", "--no-verify", "-m", "fixture"]]) {
      const res = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
      if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
    }
    repo = { ...fixture, root: dir, cwd: dir };
  });

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it.each(["gap", "value"])("is the first sweep target under --order %s", async (order) => {
    const targets = await sweepTargets({ config, repo, log, order, limit: 10 });
    expect(targets).toEqual([SOURCE, "src/rates.ts"]);
  }, 120_000);

  it("gets its first test through the real gate, from 0 of 8 lines to 8 of 8", async () => {
    expect(existsSync(join(dir, SPEC))).toBe(false);
    const generator = replay();
    const summary = await runPipeline({
      config,
      repo,
      targets: [SOURCE],
      dryRun: false,
      log,
      backend: "api",
      apiKey: "not-a-key",
      wrapGenerator: () => generator,
    });

    expect(generator.asked).toEqual([SOURCE]);
    expect(summary.candidates.map((c) => [c.status, c.lastError])).toEqual([["accepted", undefined]]);
    const [accepted] = summary.accepted;
    expect(accepted?.specPath).toBe(SPEC);
    expect(accepted?.delta).toEqual({
      path: SOURCE,
      newlyCovered: [11, 13, 15, 16, 18, 19, 21, 22],
      lost: [],
      before: { covered: 0, total: 8 },
      after: { covered: 8, total: 8 },
    });
    expect(accepted?.mutation?.killed).toBeGreaterThan(0);
    expect(readFileSync(join(dir, SPEC), "utf8")).toContain("doubles the base for a parcel over two kilos");
  }, 300_000);
});
