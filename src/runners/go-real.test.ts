/**
 * The Go runner against the real toolchain, on modules small enough to write in
 * the test. Each case is one the removed shared build got wrong: an edited
 * imported package or embed, a nested package reading testdata, os.Exit(0), a
 * build-tagged test file and a vet refusal. Plain `go test` must read as it
 * always did.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runAudit } from "../audit.js";
import { findRepo, loadConfig } from "../config.js";
import { discardCoverageDir } from "../lcov.js";
import { createLogger } from "../logger.js";
import type { RepoConfig, RunOptions, RunResult } from "../types.js";
import { runCommand } from "./exec.js";
import { createGoRunner } from "./go.js";

const hasGo = spawnSync("go", ["version"], { stdio: "ignore" }).status === 0;
const config = loadConfig(resolve(import.meta.dirname, "..", "..", "fixtures", "covergen.fixtures.yaml"));
const log = createLogger({ level: "silent" });
const SLOW = 240_000;

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** A Go module on disk, as a repo entry. */
function module(name: string, files: Record<string, string>): RepoConfig {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "covergen-go-real-")));
  dirs.push(dir);
  for (const [rel, text] of Object.entries({ "go.mod": `module example.com/${name}\n\ngo 1.22\n`, ...files })) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return { ...findRepo(config, "audit-go"), name, root: dir, cwd: dir };
}

const go = () => createGoRunner(runCommand);
type Run = (opts: RunOptions) => Promise<RunResult>;
const run = (repo: RepoConfig): Run => (opts) => go().run(repo, opts);

const QUAD = "package a\n\n// Quad returns four times n.\nfunc Quad(n int) int {\n\tif n < 0 {\n\t\treturn 0\n\t}\n\ttotal := n * 2\n\ttotal = total + n*2\n\treturn total\n}\n";
const TWO_PACKAGES = {
  "a/a.go": QUAD,
  "b/b.go": 'package b\n\nimport "example.com/two/a"\n\n// Twice returns half of a.Quad(n).\nfunc Twice(n int) int {\n\treturn a.Quad(n) / 2\n}\n',
  "b/b_test.go":
    'package b\n\nimport (\n\t"testing"\n\n\t"example.com/two/a"\n)\n\nfunc TestQuad(t *testing.T) {\n\tif got := a.Quad(3); got != 12 {\n\t\tt.Fatalf("Quad(3) = %d, want 12", got)\n\t}\n\tif got := a.Quad(-1); got != 0 {\n\t\tt.Fatalf("Quad(-1) = %d, want 0", got)\n\t}\n}\n\nfunc TestTwice(t *testing.T) {\n\tif got := Twice(3); got != 6 {\n\t\tt.Fatalf("Twice(3) = %d, want 6", got)\n\t}\n}\n',
};
const quadCase = (gate: boolean): RunOptions => ({ files: ["b/b_test.go"], coverage: false, timeoutMs: SLOW, caseFilter: "TestQuad", gate });

describe.skipIf(!hasGo)("a bug planted outside the test's own directory", () => {
  for (const gate of [false, true]) {
    it(`fails the next run when it sits in a package the test imports${gate ? ", on a gate run" : ""}`, async () => {
      const repo = module("two", TWO_PACKAGES);
      const runner = go();
      expect((await runner.run(repo, quadCase(gate))).ok).toBe(true);

      writeFileSync(join(repo.cwd, "a/a.go"), QUAD.replace("return total", "return total + 1"));
      expect((await runner.run(repo, quadCase(gate))).ok).toBe(false);
    }, SLOW);
  }

  it("fails the next run when it sits in a file the package embeds", async () => {
    const repo = module("embedded", {
      "greet.go": 'package embedded\n\nimport _ "embed"\n\n//go:embed greeting.txt\nvar greeting string\n\n// Greeting is the embedded text.\nfunc Greeting() string {\n\treturn greeting\n}\n',
      "greeting.txt": "hello",
      "greet_test.go": 'package embedded\n\nimport "testing"\n\nfunc TestGreeting(t *testing.T) {\n\tif Greeting() != "hello" {\n\t\tt.Fatalf("Greeting() = %q", Greeting())\n\t}\n}\n',
    });
    const runner = go();
    const opts: RunOptions = { files: ["greet_test.go"], coverage: false, timeoutMs: SLOW };
    expect((await runner.run(repo, opts)).ok).toBe(true);

    writeFileSync(join(repo.cwd, "greeting.txt"), "goodbye");
    expect((await runner.run(repo, opts)).ok).toBe(false);
  }, SLOW);

  it("is caught by the audit of a case that covers the imported package", async () => {
    const repo = module("two", TWO_PACKAGES);
    const report = await runAudit({ config, repo, log, deep: true, limit: 0, runner: go() });
    const quad = report.repos[0]?.auditedCases.find((c) => c.case === "TestQuad");

    expect(quad?.plantedIds?.some((id) => id.startsWith("a/a.go#"))).toBe(true);
    expect(quad?.caught).toBeGreaterThan(0);
    expect(quad?.verdict).toBe("keeps");
    expect(readFileSync(join(repo.cwd, "a/a.go"), "utf8")).toBe(QUAD);
    expect(existsSync(join(repo.root, ".covergen", "go-bin"))).toBe(false);
  }, SLOW * 2);
});

describe.skipIf(!hasGo)("a run reads as go test does", () => {
  it("passes a test in a nested package that opens testdata", async () => {
    const repo = module("nested", {
      "sub/sub.go": 'package sub\n\nimport "os"\n\n// Hello reads the greeting kept beside the package.\nfunc Hello() (string, error) {\n\traw, err := os.ReadFile("testdata/hello.txt")\n\treturn string(raw), err\n}\n',
      "sub/testdata/hello.txt": "hello",
      "sub/sub_test.go": 'package sub\n\nimport "testing"\n\nfunc TestHello(t *testing.T) {\n\tgot, err := Hello()\n\tif err != nil || got != "hello" {\n\t\tt.Fatalf("Hello() = %q, %v", got, err)\n\t}\n}\n',
    });
    const plain = await run(repo)({ files: ["sub/sub_test.go"], coverage: false, timeoutMs: SLOW });
    expect(plain.ok).toBe(true);
    const covered = await run(repo)({ files: ["sub/sub_test.go"], coverage: true, timeoutMs: SLOW, caseFilter: "TestHello" });
    expect(covered.ok).toBe(true);
    expect(readFileSync(covered.lcovPath ?? "", "utf8")).toContain("SF:sub/sub.go");
    if (covered.lcovPath) await discardCoverageDir(covered.lcovPath);
  }, SLOW);

  it("fails a test that calls os.Exit(0)", async () => {
    const repo = module("exits", {
      "exits.go": "package exits\n\n// One is one.\nfunc One() int {\n\treturn 1\n}\n",
      "exits_test.go": 'package exits\n\nimport (\n\t"os"\n\t"testing"\n)\n\nfunc TestLeaves(t *testing.T) {\n\tif One() == 1 {\n\t\tos.Exit(0)\n\t}\n}\n',
    });
    const res = await run(repo)({ files: ["exits_test.go"], coverage: false, timeoutMs: SLOW });
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(1);
    expect(`${res.stdout}${res.stderr}`).toContain("unexpected call to os.Exit(0) during test");
  }, SLOW);

  it("passes a package whose only test file is behind a build tag", async () => {
    const repo = module("tagged", {
      "tagged.go": "package tagged\n\n// One is one.\nfunc One() int {\n\treturn 1\n}\n",
      "tagged_test.go": '//go:build integration\n\npackage tagged\n\nimport "testing"\n\nfunc TestOne(t *testing.T) {\n\tif One() != 1 {\n\t\tt.Fatal("not one")\n\t}\n}\n',
    });
    const res = await run(repo)({ files: ["tagged_test.go"], coverage: false, timeoutMs: SLOW });
    expect(res.ok).toBe(true);
    expect(`${res.stdout}${res.stderr}`).not.toMatch(/\[build failed\]/);
    expect(`${res.stdout}${res.stderr}`).toContain("[no test files]");
  }, SLOW);

  it("rejects a test file go vet refuses", async () => {
    const repo = module("vetted", {
      "vetted.go": "package vetted\n\n// One is one.\nfunc One() int {\n\treturn 1\n}\n",
      "vetted_test.go": 'package vetted\n\nimport (\n\t"fmt"\n\t"testing"\n)\n\nfunc TestOne(t *testing.T) {\n\tfmt.Printf("%d\\n", "one")\n\tif One() != 1 {\n\t\tt.Fatal("not one")\n\t}\n}\n',
    });
    const res = await run(repo)({ files: ["vetted_test.go"], coverage: false, timeoutMs: SLOW });
    expect(res.ok).toBe(false);
    expect(`${res.stdout}${res.stderr}`).toMatch(/\[build failed\]/);
  }, SLOW);
});
