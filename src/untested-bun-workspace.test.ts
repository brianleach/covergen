/**
 * A workspace package with no test file, on the untested-bun-workspace fixture with
 * the real bun: what bun prints there is what the runner goes by, so its wording is
 * checked against the bun on PATH and not only against a copy of it.
 */

import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { findRepo, loadConfig } from "./config.js";
import { discardCoverageDir, readLcov } from "./lcov.js";
import { bunRunner } from "./runners/bun.js";
import type { RepoConfig, RunOptions } from "./types.js";

const CHECKOUT = resolve(import.meta.dirname, "..");
const hasBun = spawnSync("bun", ["--version"], { stdio: "ignore" }).status === 0;
const WHOLE: RunOptions = { files: [], coverage: true, timeoutMs: 60_000, wholeProject: true };

describe.skipIf(!hasBun)(`a bun package with no test file${hasBun ? "" : " (skipped: `bun --version` failed: bun is not on PATH)"}`, () => {
  const fixture = findRepo(loadConfig(join(CHECKOUT, "fixtures", "covergen.fixtures.yaml")), "untested-bun-pricing");
  let dir: string;
  let repo: RepoConfig;

  beforeAll(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "covergen-untested-package-")));
    cpSync(fixture.cwd, dir, { recursive: true, filter: (src) => !src.endsWith(".covergen") });
    repo = { ...fixture, root: dir, cwd: dir };
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("measures every source at 0% and says the folder has no test file", async () => {
    const res = await bunRunner.run(repo, WHOLE);
    expect(res.ok, `${res.stderr}\n${res.stdout}`).toBe(true);
    expect(res.notice).toContain(`no test file in ${dir},`);
    const map = await readLcov(res.lcovPath!, { cwd: dir });
    await discardCoverageDir(res.lcovPath!);
    expect([...map].map(([path, file]) => [path, file.lines.size, [...file.lines.values()].filter((hits) => hits > 0).length])).toEqual([
      ["src/discount.ts", 4, 0],
      ["src/tax.ts", 5, 0],
    ]);
  });

  it("still fails on a test file that was named and is not there", async () => {
    const res = await bunRunner.run(repo, { ...WHOLE, files: ["src/gone.test.ts"] });
    expect(res.ok).toBe(false);
    expect(res.lcovPath).toBeUndefined();
    expect(res.notice).toBeUndefined();
  });

  // Last: it leaves a bunfig.toml bun cannot read in the copy.
  it("still fails on a bunfig.toml bun cannot read", async () => {
    writeFileSync(join(dir, "bunfig.toml"), "[test\n");
    const res = await bunRunner.run(repo, WHOLE);
    expect(res.ok).toBe(false);
    expect(res.lcovPath).toBeUndefined();
    expect(res.notice).toBeUndefined();
  });
});
