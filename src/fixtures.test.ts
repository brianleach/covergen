/**
 * The support matrix, executable. Each fixture under fixtures/ is a tiny repo
 * with one covered function and one deliberately uncovered one, and this drives
 * the real runner over it: preflight, a whole-project coverage baseline, lcov
 * parsing, and segment extraction. No network and no Anthropic key, so the
 * chain stops one step short of generation.
 *
 * A fixture whose toolchain is not installed here is skipped, not failed:
 * docs/SUPPORT.md records which rows that leaves unproven on a given machine.
 */

import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import pino from "pino";
import { beforeAll, describe, expect, it } from "vitest";
import { replayGenerator, type ReplayCall } from "../fixtures/audit-fix/replay.js";
import { replayGenerator as replayGapReplies } from "../fixtures/audit-gaps/replay.js";
import { entriesOf, probeFailure } from "../scripts/audit-cases-demo.js";
import { watchForAbort, type SignalSource } from "./abort.js";
import { runAudit, type AuditReport } from "./audit.js";
import { auditFixLines, planFixes, runAuditFix, type AuditFixSummary } from "./audit-fix.js";
import { findRepo, loadConfig } from "./config.js";
import { runGaps } from "./gaps.js";
import { gapsFixLines, runGapsFix, type GapsFixArgs } from "./gaps-fix.js";
import { gapsFixBody, readJournal, type RunJournal } from "./journal.js";
import { diffCoverage, discardCoverageDir, readLcov } from "./lcov.js";
import { createLimits } from "./limits.js";
import { createLogger, type Logger } from "./logger.js";
import type { openDraftPrs } from "./pr.js";
import { planRemovals, proveRemoval } from "./removal.js";
import { ruleViolations } from "./rules.js";
import { getRunner } from "./runners/index.js";
import { buildSegments } from "./segments.js";
import { openPrFromJournal } from "./sweep.js";
import type { RepoConfig, TestCase } from "./types.js";

const CONFIG = resolve(import.meta.dirname, "..", "fixtures", "covergen.fixtures.yaml");
const config = loadConfig(CONFIG);

/** True when `cmd --version` runs at all. Used to skip, never to fail. */
function onPath(cmd: string): boolean {
  try {
    return spawnSync(cmd, ["--version"], { stdio: "ignore" }).status === 0;
  } catch {
    return false;
  }
}

interface Fixture {
  repo: string;
  /** Source file with the uncovered function, relative to the fixture cwd. */
  target: string;
  /** Function that no test reaches. Its lines must all be uncovered. */
  uncoveredSymbol: string;
  available: () => boolean;
  /** Why the fixture is skipped here, naming the probe that failed. Shown in the skipped test's title. */
  skipReason?: string;
  /** Overrides the default per-test ceiling. Rust compiles before it measures. */
  timeoutMs?: number;
}

/**
 * Why an rspec fixture cannot run here, or undefined when it can. bundler on
 * PATH is not enough: the fixture's bundle has to be installed too, which
 * `bundle exec rspec --version` in the fixture directory proves (the same probe
 * the runner's preflight makes). Used to skip, never to fail.
 */
function rspecBundleMissing(fixture: string): string | undefined {
  if (!onPath("bundle")) return "`bundle --version` failed: bundler is not on PATH";
  try {
    const res = spawnSync("bundle", ["exec", "rspec", "--version"], { cwd: findRepo(config, fixture).cwd, stdio: "ignore" });
    if (res.status === 0) return undefined;
    return `\`bundle exec rspec --version\` exited ${res.status ?? "on a signal"} in fixtures/${fixture}: run bundle install there`;
  } catch {
    return `\`bundle exec rspec --version\` could not be spawned in fixtures/${fixture}`;
  }
}

const rspecSkip = rspecBundleMissing("rspec-min");

const fixtures: Fixture[] = [
  {
    repo: "vitest-esm-lib",
    target: "src/rates.ts",
    uncoveredSymbol: "refundFee",
    available: () => existsSync(join(config.repos[0]!.root, "node_modules", "@vitest", "coverage-v8")),
  },
  { repo: "bun-lib", target: "src/slugs.ts", uncoveredSymbol: "shorten", available: () => onPath("bun") },
  {
    repo: "jest-cjs",
    target: "src/retry.js",
    uncoveredSymbol: "shouldRetry",
    available: () => existsSync(join(config.repos[0]!.root, "node_modules", ".bin", "jest")),
  },
  // Ruby fixture: needs bundler plus an installed bundle (rspec, simplecov,
  // simplecov-lcov). Skipped wherever that is not present.
  {
    repo: "rspec-min",
    target: "lib/quota.rb",
    uncoveredSymbol: "tier",
    available: () => rspecSkip === undefined,
    skipReason: rspecSkip,
  },
  // pytest alone writes no lcov, so pytest-cov is what decides this one.
  { repo: "pytest-min", target: "src/shop/rates.py", uncoveredSymbol: "refund_fee", available: () => hasPytestCov("pytest-min") },
  // `go version`, not `go --version`, which the tool does not accept.
  { repo: "go-min", target: "rates.go", uncoveredSymbol: "RefundFee", available: () => hasGo() },
  // Rust compiles twice here (once for `cargo test --no-run`, once instrumented),
  // so this one gets a longer ceiling than the interpreted fixtures need.
  { repo: "rust-min", target: "src/rates.rs", uncoveredSymbol: "refund_fee", available: () => hasCargoLlvmCov(), timeoutMs: 600_000 },
  // node:test via tsx. tsx is this checkout's devDependency, so only the Node version decides.
  { repo: "node-test-min", target: "src/rates.ts", uncoveredSymbol: "refundFee", available: () => nodeAtLeast22() },
];

/** True when this process runs on Node 22 or newer, the node-test runner's minimum. */
function nodeAtLeast22(): boolean {
  return Number(process.versions.node.split(".")[0]) >= 22;
}

/**
 * True when cargo-llvm-cov is installed and can reach llvm-cov and llvm-profdata.
 * `cargo llvm-cov --version` answers without the LLVM tools, so the tools are
 * checked separately: the rustup component, or the LLVM_COV/LLVM_PROFDATA pair a
 * distro toolchain uses instead. Used to skip, never to fail.
 */
function hasCargoLlvmCov(): boolean {
  try {
    if (spawnSync("cargo", ["llvm-cov", "--version"], { stdio: "ignore" }).status !== 0) return false;
    if (process.env.LLVM_COV && process.env.LLVM_PROFDATA) return true;
    const host = /^host:\s*(\S+)/m.exec(spawnSync("rustc", ["-vV"], { encoding: "utf8" }).stdout ?? "")?.[1];
    const sysroot = spawnSync("rustc", ["--print", "sysroot"], { encoding: "utf8" }).stdout?.trim();
    return Boolean(host && sysroot && existsSync(join(sysroot, "lib", "rustlib", host, "bin", "llvm-profdata")));
  } catch {
    return false;
  }
}

/** True when the Go toolchain answers `go version`. Used to skip, never to fail. */
function hasGo(): boolean {
  try {
    return spawnSync("go", ["version"], { stdio: "ignore" }).status === 0;
  } catch {
    return false;
  }
}

/** True when the fixture's configured pytest can write coverage. Used to skip, never to fail. */
function hasPytestCov(name: string): boolean {
  const [file, ...rest] = findRepo(config, name).pytest?.command ?? ["python", "-m", "pytest"];
  try {
    const res = spawnSync(file!, [...rest, "--version", "--version"], { encoding: "utf8" });
    return /pytest[-_]cov/i.test(`${res.stdout ?? ""}${res.stderr ?? ""}`);
  } catch {
    return false;
  }
}

/** Line numbers of the named function's body, by finding the definition and its indentation. */
function bodyLines(source: string, symbol: string): number[] {
  const lines = source.split("\n");
  const start = lines.findIndex((line) => line.includes(symbol) && /\b(function|def|=>|\()/.test(line));
  expect(start, `${symbol} not found in the fixture source`).toBeGreaterThanOrEqual(0);
  const out: number[] = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (line.trim().length === 0) continue;
    if (/^\S/.test(line) && !/^[)}\]]/.test(line)) break;
    out.push(i + 1);
  }
  return out;
}

describe("fixture repos", () => {
  for (const fixture of fixtures) {
    const repo: RepoConfig = findRepo(config, fixture.repo);
    const available = fixture.available();
    const run = available ? it : it.skip;
    const skipped = !available && fixture.skipReason ? ` (skipped: ${fixture.skipReason})` : "";

    run(
      `${fixture.repo}: preflight passes, the baseline reports the uncovered function, and segments cover it${skipped}`,
      async () => {
        const runner = getRunner(repo.runner);
        await runner.preflight(repo);

        const result = await runner.run(repo, {
          files: [],
          coverage: true,
          timeoutMs: config.gate.baseline_timeout_ms,
          wholeProject: true,
        });
        expect(result.lcovPath, `${fixture.repo} produced no lcov:\n${result.stderr}\n${result.stdout}`).toBeTruthy();

        try {
          const map = await readLcov(result.lcovPath!, { cwd: repo.cwd });
          const file = map.get(fixture.target);
          expect(file, `${fixture.target} missing from the lcov, keys: ${[...map.keys()].join(", ")}`).toBeDefined();

          const source = readFileSync(join(repo.cwd, fixture.target), "utf8");
          const hit = [...file!.lines.entries()].filter(([, hits]) => hits > 0);
          expect(hit.length, "the covered function should report hits").toBeGreaterThan(0);

          // Every instrumented line of the uncovered function reads zero.
          const inBody = new Set(bodyLines(source, fixture.uncoveredSymbol));
          const measured = [...file!.lines.entries()].filter(([line]) => inBody.has(line));
          expect(measured.length, "the uncovered function should be instrumented").toBeGreaterThan(0);
          expect(measured.filter(([, hits]) => hits > 0)).toEqual([]);

          const segments = buildSegments({
            path: fixture.target,
            source,
            coverage: file!,
            maxLines: config.segments.max_lines,
            maxPerFile: config.segments.max_per_file,
          });
          expect(segments.length).toBeGreaterThan(0);
          expect(segments.some((s) => s.uncoveredLines.some((line) => inBody.has(line)))).toBe(true);
          expect(segments.every((s) => s.text.length > 0)).toBe(true);
        } finally {
          await discardCoverageDir(result.lcovPath!);
        }
      },
      fixture.timeoutMs ?? 120_000,
    );
  }
});

/**
 * Dynamic-route paths. A coverage include is a glob, so a source path holding a
 * character class, the shape `app/api/items/[id]/route.ts` produces, has to be
 * escaped or the include matches nothing and the lcov comes back without the
 * file. Before the escape this run returned zero SF records.
 */
describe("a source path with glob metacharacters", () => {
  const repo: RepoConfig = findRepo(config, "vitest-esm-lib");
  const target = "src/routes/[id]/route.ts";
  const run = existsSync(join(repo.root, "node_modules", "@vitest", "coverage-v8")) ? it : it.skip;

  run(
    "still gets an lcov record when coverage is narrowed to it",
    async () => {
      const result = await getRunner(repo.runner).run(repo, {
        files: ["src/routes/[id]/route.test.ts"],
        coverage: true,
        timeoutMs: config.gate.baseline_timeout_ms,
        env: { COVERGEN_SOURCE: target },
      });
      expect(result.lcovPath, `no lcov:\n${result.stderr}\n${result.stdout}`).toBeTruthy();

      try {
        const map = await readLcov(result.lcovPath!, { cwd: repo.cwd });
        expect(map.get(target), `${target} missing from the lcov, keys: ${[...map.keys()].join(", ")}`).toBeDefined();
      } finally {
        await discardCoverageDir(result.lcovPath!);
      }
    },
    120_000,
  );
});

/**
 * bun has no coverage include flag, so the runner narrows the lcov itself. The
 * spec here loads two sources; before the narrowing, src/slugs.ts came back in
 * the map beside the target and its hits counted toward the gate's delta.
 */
describe("a bun spec that loads a second source file", () => {
  const repo: RepoConfig = findRepo(config, "bun-lib");
  const target = "src/pair/pad.ts";
  const run = onPath("bun") ? it : it.skip;

  run(
    "reports coverage for the target file only",
    async () => {
      const result = await getRunner(repo.runner).run(repo, {
        files: ["src/pair/pad.test.ts"],
        coverage: true,
        timeoutMs: config.gate.baseline_timeout_ms,
        env: { COVERGEN_SOURCE: target },
      });
      expect(result.lcovPath, `no lcov:\n${result.stderr}\n${result.stdout}`).toBeTruthy();

      try {
        const map = await readLcov(result.lcovPath!, { cwd: repo.cwd });
        expect([...map.keys()]).toEqual([target]);
        expect(diffCoverage(new Map(), map, target).newlyCovered.length).toBeGreaterThan(0);
      } finally {
        await discardCoverageDir(result.lcovPath!);
      }
    },
    120_000,
  );
});

/**
 * bun names a single case with -t, so the audit judges each case of a bun spec
 * on its own and `audit --fix` can plan a rewrite or a removal per case. Before
 * the bun runner listed cases, this report had one row for the whole file and
 * the plan left it untouched as "spec granularity".
 */
describe("the audit on a bun spec", () => {
  const probe = probeFailure("audit-bun");
  const run = probe === undefined ? it : it.skip;
  const skipped = probe === undefined ? "" : ` (skipped: ${probe})`;

  run(
    `judges each case of audit-bun on its own, and the fix plan acts on them one by one${skipped}`,
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "covergen-audit-bun-"));
      try {
        cpSync(findRepo(config, "audit-bun").cwd, dir, { recursive: true });
        const repo: RepoConfig = { ...findRepo(config, "audit-bun"), root: dir, cwd: dir };
        const report = await runAudit({ config, repo, log: createLogger({ level: "silent" }), deep: false, limit: 0 });
        const [only] = report.repos;
        expect(only?.granularity).toBe("case");
        const cases = only?.auditedCases ?? [];
        expect(cases.map((c) => [c.case, c.verdict])).toEqual([
          ["adds the fee and rounds", "keeps"],
          ["bands a large amount", "weak_static"],
          ["leaves the amount alone", "redundant"],
        ]);
        const weak = cases.find((c) => c.case === "bands a large amount");
        // The evidence a rewrite starts from: its own lines, and the bugs planted in them.
        expect(weak?.flags).toEqual(["weak_static"]);
        // Run alone under -t, the case covers bandFor and nothing of addFee.
        expect(weak?.covered).toEqual(["src/fees.ts:7", "src/fees.ts:8", "src/fees.ts:9"]);
        expect(weak?.uniqueLines).toBe(3);
        expect(weak?.plantedIds?.length).toBeGreaterThan(1);
        // toBeDefined fails only when bandFor returns nothing.
        expect(weak?.caughtIds).toEqual(["src/fees.ts#m9-return"]);

        const spec = "src/fees.test.ts";
        const plan = planFixes(report, new Map([[spec, readFileSync(join(dir, spec), "utf8")]]), repo);
        expect(plan.rewrite.map((c) => c.case)).toEqual(["bands a large amount"]);
        expect(plan.remove.map((c) => c.case)).toEqual(["leaves the amount alone"]);
        expect(plan.untouched.map((u) => [u.case.case, u.reason])).toEqual([["adds the fee and rounds", "keeps"]]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    120_000,
  );
});

/**
 * pytest names a single case with -k, so the audit judges each case of a
 * pytest spec on its own. Before Python cases had a span, the fix plan left
 * every one untouched as "no span" and the removal plan dropped them; now a
 * weak case is planned for a rewrite and a redundant one inside a test class
 * is cut, leaving its sibling method and the decorated case whole.
 */
describe("the audit on a pytest spec", () => {
  const available = hasPytestCov("audit-pytest");
  const run = available ? it : it.skip;
  const skipped = available ? "" : " (skipped: hasPytestCov: `python3 -m pytest --version --version` lists no pytest-cov)";

  run(
    `judges each case of audit-pytest on its own, and the fix and removal plans act on them by span${skipped}`,
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "covergen-audit-pytest-"));
      try {
        cpSync(findRepo(config, "audit-pytest").cwd, dir, { recursive: true });
        const repo: RepoConfig = { ...findRepo(config, "audit-pytest"), root: dir, cwd: dir };
        const log = createLogger({ level: "silent" });
        const report = await runAudit({ config, repo, log, deep: false, limit: 0 });
        const [only] = report.repos;
        expect(only?.granularity).toBe("case");
        const cases = only?.auditedCases ?? [];
        expect(cases.map((c) => [c.case, c.line, c.verdict])).toEqual([
          ["test_adds_fee_and_rounds", 11, "keeps"],
          ["test_bands_large_amount", 18, "weak_dynamic"],
          ["test_waives_member_fee", 27, "keeps"],
          ["test_leaves_amount_alone", 34, "redundant"],
          ["test_clamps_below_zero", 40, "keeps"],
        ]);
        const weak = cases.find((c) => c.case === "test_bands_large_amount");
        // It asserts nothing, so it is flagged statically and catches none of the
        // bugs planted in band_for, whose lines only it reaches.
        expect(weak?.flags).toEqual(["weak_static", "weak_dynamic"]);
        expect(weak?.uniqueLines).toBe(2);
        expect(weak?.caughtIds).toEqual([]);

        const spec = "tests/test_fees.py";
        const text = readFileSync(join(dir, spec), "utf8");
        const texts = new Map([[spec, text]]);
        const plan = planFixes(report, texts, repo);
        expect(plan.rewrite.map((c) => [c.case, c.start, c.end])).toEqual([["test_bands_large_amount", 18, 19]]);
        expect(plan.remove.map((c) => [c.case, c.start, c.end])).toEqual([["test_leaves_amount_alone", 34, 37]]);
        expect(plan.untouched.map((u) => [u.case.case, u.reason])).toEqual([
          ["test_adds_fee_and_rounds", "keeps"],
          ["test_waives_member_fee", "keeps"],
          ["test_clamps_below_zero", "keeps"],
        ]);
        expect(plan.untouched.some((u) => u.reason === "no span")).toBe(false);

        const removals = planRemovals(report, texts, repo);
        expect(removals.remove.map((c) => [c.case, c.start, c.end])).toEqual([["test_leaves_amount_alone", 34, 37]]);
        const proof = await proveRemoval({ config, repo, log, runner: getRunner("pytest"), report, plan: removals, texts, abort: watchForAbort({ on: () => undefined, off: () => undefined }) });
        expect(proof.status, proof.reason).toBe("proven");
        const after = readFileSync(join(dir, spec), "utf8");
        expect(after).not.toContain("test_leaves_amount_alone");
        expect(after).toContain("    def test_clamps_below_zero(self):");
        expect(after).toContain("@pytest.mark.parametrize(");
        // The spec still collects: every case but the cut one, nothing else.
        const listed = await getRunner("pytest").listCases!(repo, spec);
        expect(listed.map((c) => c.name)).toEqual(["test_adds_fee_and_rounds", "test_bands_large_amount", "test_waives_member_fee", "test_clamps_below_zero"]);
        const collected = spawnSync("python3", ["-m", "pytest", "--collect-only", "-q", "-p", "no:cacheprovider", spec], {
          cwd: dir,
          encoding: "utf8",
          env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
        });
        expect(collected.status, collected.stdout).toBe(0);
        expect(collected.stdout).toMatch(/5 tests collected/);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    180_000,
  );
});

/**
 * rspec names a single case with --example, so the audit judges each `do` case
 * of an rspec spec on its own and `audit --fix` can plan a rewrite or a removal
 * per case. The brace one-liner in the spec is never listed, so never judged.
 * CI has no Ruby, so there this skips and src/removal.test.ts stands in.
 */
describe("the audit on an rspec spec", () => {
  const missing = rspecBundleMissing("audit-rspec");
  const run = missing === undefined ? it : it.skip;
  const skipped = missing === undefined ? "" : ` (skipped: ${missing})`;

  run(
    `judges each do case of audit-rspec on its own, and the fix plan acts on them one by one${skipped}`,
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "covergen-audit-rspec-"));
      try {
        cpSync(findRepo(config, "audit-rspec").cwd, dir, { recursive: true });
        const repo: RepoConfig = { ...findRepo(config, "audit-rspec"), root: dir, cwd: dir };
        const report = await runAudit({ config, repo, log: createLogger({ level: "silent" }), deep: false, limit: 0 });
        const [only] = report.repos;
        expect(only?.granularity).toBe("case");
        const cases = only?.auditedCases ?? [];
        expect(cases.map((c) => [c.case, c.verdict])).toEqual([
          ["adds the fee and rounds", "keeps"],
          ["leaves the amount alone", "redundant"],
          ["bands a large amount", "weak_static"],
        ]);

        const spec = "spec/lib/fees_spec.rb";
        const plan = planFixes(report, new Map([[spec, readFileSync(join(dir, spec), "utf8")]]), repo);
        expect(plan.rewrite.map((c) => [c.case, c.start, c.end])).toEqual([["bands a large amount", 34, 36]]);
        expect(plan.remove.map((c) => [c.case, c.start, c.end])).toEqual([["leaves the amount alone", 18, 22]]);
        expect(plan.untouched.map((u) => [u.case.case, u.reason])).toEqual([["adds the fee and rounds", "keeps"]]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    180_000,
  );
});

/**
 * cargo names a single case by its full libtest path with --exact, so the audit
 * judges each integration test of audit-rust on its own and `audit --fix` can
 * plan a rewrite or a removal per case. With `spec_template: "tests/{base}.rs"`
 * the audit never reads the unit test inside src/fees.rs as a spec, so a second
 * pass on the same copy maps each source to itself to reach it: that case is
 * judged too, and the plan declines it because its spec is a source.
 */
describe("the audit on a cargo crate", () => {
  const available = hasCargoLlvmCov();
  const run = available ? it : it.skip;
  const skipped = available ? "" : " (skipped: cargo llvm-cov or the LLVM tools it needs are missing)";

  run(
    `judges each integration test of audit-rust on its own, and the fix plan acts on them but declines the inline one${skipped}`,
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "covergen-audit-rust-"));
      try {
        cpSync(findRepo(config, "audit-rust").cwd, dir, { recursive: true });
        const repo: RepoConfig = { ...findRepo(config, "audit-rust"), root: dir, cwd: dir };
        const log = createLogger({ level: "silent" });
        const report = await runAudit({ config, repo, log, deep: false, limit: 0 });
        const [only] = report.repos;
        expect(only?.granularity).toBe("case");
        expect(only?.auditedCases.map((c) => [c.spec, c.case, c.line, c.verdict])).toEqual([
          ["tests/fees.rs", "adds_the_fee", 8, "keeps"],
          ["tests/fees.rs", "bands_a_large_amount", 16, "weak_static"],
          ["tests/fees.rs", "leaves_the_amount_alone", 23, "redundant"],
        ]);

        const inline = await runAudit({ config, repo: { ...repo, sources: ["src/fees.rs"], specPath: (rel) => rel }, log, deep: false, limit: 0 });
        const inlineCases = inline.repos[0]?.auditedCases ?? [];
        expect(inlineCases.map((c) => [c.spec, c.case, c.line])).toEqual([["src/fees.rs", "fees::tests::adds_nothing_at_zero_percent", 25]]);

        const both = { ...report, repos: [...report.repos, ...inline.repos] };
        const texts = new Map(["tests/fees.rs", "src/fees.rs"].map((spec) => [spec, readFileSync(join(dir, spec), "utf8")]));
        const plan = planFixes(both, texts, repo);
        expect(plan.rewrite.map((c) => [c.case, c.start, c.end])).toEqual([["bands_a_large_amount", 16, 19]]);
        expect(plan.remove.map((c) => [c.case, c.start, c.end])).toEqual([["leaves_the_amount_alone", 23, 28]]);
        expect(plan.untouched.map((u) => [u.case.case, u.reason])).toEqual([
          ["adds_the_fee", "keeps"],
          ["fees::tests::adds_nothing_at_zero_percent", "test inside its source file"],
        ]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    600_000,
  );
});

/**
 * The node-test deep preflight is a real coverage run that selects no test, and
 * the gate narrows coverage to one file. Both on the real toolchain.
 */
describe("the node-test runner on node-test-min", () => {
  const repo: RepoConfig = findRepo(config, "node-test-min");
  const run = nodeAtLeast22() ? it : it.skip;

  run("passes the deep preflight", async () => {
    await expect(getRunner(repo.runner).preflight(repo, { deep: true })).resolves.toBeUndefined();
  }, 120_000);

  run("reports only the target file on a gate run, never the spec", async () => {
    const target = "src/rates.ts";
    const result = await getRunner(repo.runner).run(repo, {
      files: ["src/rates.test.ts"],
      coverage: true,
      timeoutMs: config.gate.baseline_timeout_ms,
      env: { COVERGEN_SOURCE: target },
    });
    expect(result.ok, `${result.stderr}\n${result.stdout}`).toBe(true);
    expect(result.lcovPath, `no lcov:\n${result.stderr}\n${result.stdout}`).toBeTruthy();
    try {
      const map = await readLcov(result.lcovPath!, { cwd: repo.cwd });
      expect([...map.keys()]).toEqual([target]);
      expect(diffCoverage(new Map(), map, target).newlyCovered.length).toBeGreaterThan(0);
    } finally {
      await discardCoverageDir(result.lcovPath!);
    }
  }, 120_000);
});

/**
 * The Go gate under `-race`, on the real toolchain.
 *
 * Three candidates, the three outcomes the gate has to produce. The racy one
 * writes a captured variable from goroutines nobody synchronizes: it passes the
 * plain run and pass^k with it, and only the detector rejects it, which is the
 * argument for the flag. The procfs one is turned away by `no-os-specific`
 * before anything runs, and the guarded one, reading the same path behind a
 * `runtime.GOOS` skip, is clean and passes instrumented.
 *
 * The fixture is copied to a temp directory rather than written into
 * fixtures/go-min: these files must never be left behind for the baseline test
 * above to compile.
 */
describe("the Go gate under -race", () => {
  const source: RepoConfig = findRepo(config, "go-min");
  const run = hasGo() ? it : it.skip;

  const racy = `package rates

import (
	"sync"
	"testing"
)

func TestServiceFeeConcurrently(t *testing.T) {
	total := 0
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			total += ServiceFee(100)
		}()
	}
	wg.Wait()
	if total < 10 {
		t.Errorf("total = %d, want at least 10", total)
	}
}
`;

  const procfs = `package rates

import (
	"os"
	"testing"
)

func TestRefundFeeAgainstProcfs(t *testing.T) {
	if _, err := os.Stat("/proc/self/cmdline"); err != nil {
		t.Fatalf("Stat() error = %v", err)
	}
	if got := RefundFee(2000); got != 25 {
		t.Errorf("RefundFee(2000) = %d, want 25", got)
	}
}
`;

  const guarded = `package rates

import (
	"os"
	"runtime"
	"testing"
)

func TestRefundFeeAgainstProcfs(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("/proc/self/cmdline only exists on Linux")
	}
	if _, err := os.Stat("/proc/self/cmdline"); err != nil {
		t.Fatalf("Stat() error = %v", err)
	}
	if got := RefundFee(2000); got != 25 {
		t.Errorf("RefundFee(2000) = %d, want 25", got)
	}
}
`;

  run(
    "fails the racy candidate, passes the guarded one, and leaves the procfs one to the rule",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "covergen-go-race-"));
      const repo: RepoConfig = { ...source, root: dir, cwd: dir };
      const runner = getRunner("go");
      const gate = { coverage: false, timeoutMs: 300_000, gate: true };
      try {
        for (const name of ["go.mod", "rates.go", "rates_test.go"]) {
          copyFileSync(join(source.cwd, name), join(dir, name));
        }

        // Rules first: neither the racy nor the guarded candidate is rejectable on
        // its text, and the procfs one never reaches the runner.
        expect(ruleViolations(racy, "go")).toEqual([]);
        expect(ruleViolations(guarded, "go")).toEqual([]);
        expect(ruleViolations(procfs, "go").map((v) => v.id)).toEqual(["no-os-specific"]);

        writeFileSync(join(dir, "guarded_test.go"), guarded);
        const clean = await runner.run(repo, { ...gate, files: ["guarded_test.go"] });
        expect(clean.ok, `guarded candidate failed:\n${clean.stderr}\n${clean.stdout}`).toBe(true);
        rmSync(join(dir, "guarded_test.go"));

        writeFileSync(join(dir, "racy_test.go"), racy);
        const uninstrumented = await runner.run(repo, { files: ["racy_test.go"], coverage: false, timeoutMs: 300_000 });
        expect(uninstrumented.ok, "the racy candidate should pass without -race, which is the point").toBe(true);

        const instrumented = await runner.run(repo, { ...gate, files: ["racy_test.go"] });
        expect(instrumented.ok).toBe(false);
        expect(`${instrumented.stdout}${instrumented.stderr}`).toContain("DATA RACE");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    300_000,
  );
});

/**
 * `audit --fix` on a pytest spec with the real runner and a replayed generator,
 * so no model is called: the weak case is rewritten through every step of the
 * rewrite gate, the redundant one is cut, and a run killed after the rewrite
 * resumes to the same spec and journal without asking for the rewrite again.
 * Each run works on a committed temp copy, since the fix run reads git.
 */
describe("audit --fix on the audit-pytest fixture", () => {
  const fixture = findRepo(config, "audit-pytest");
  const missing = !hasPytestCov("audit-pytest")
    ? "hasPytestCov: `python3 -m pytest --version --version` lists no pytest-cov"
    : !onPath("git")
      ? "`git --version` failed: the fix run needs committed copies"
      : undefined;
  const run = missing ? it.skip : it;
  const skipped = missing ? ` (skipped: ${missing})` : "";

  const SPEC = "tests/test_fees.py";
  const WEAK = "test_bands_large_amount";
  const REDUNDANT = "test_leaves_amount_alone";
  const REPLIES = join(fixture.cwd, "replies");
  const PY_ENV = { ...process.env, PYTHONDONTWRITEBYTECODE: "1" };
  const GIT_ENV = {
    ...process.env,
    GIT_AUTHOR_NAME: "covergen test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "covergen test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };

  async function onCommittedCopy<T>(use: (repo: RepoConfig) => Promise<T>): Promise<T> {
    const dir = mkdtempSync(join(tmpdir(), "covergen-audit-pytest-fix-"));
    try {
      cpSync(fixture.cwd, dir, { recursive: true, filter: (src) => !/[\\/](replies|__pycache__|\.covergen)$/.test(src) });
      writeFileSync(join(dir, ".gitignore"), ".covergen/\n");
      for (const args of [["init", "--quiet"], ["add", "-A"], ["-c", "commit.gpgsign=false", "commit", "--quiet", "--no-verify", "-m", "fixture"]]) {
        const res = spawnSync("git", args, { cwd: dir, encoding: "utf8", env: GIT_ENV });
        if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
      }
      return await use({ ...fixture, root: dir, cwd: dir });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** A signal source the test fires itself, so no real signal is sent. */
  function fakeSignals(): { source: SignalSource; fire: (signal: NodeJS.Signals) => void } {
    const handlers = new Map<NodeJS.Signals, (signal: NodeJS.Signals) => void>();
    return {
      source: { on: (signal, handler) => handlers.set(signal, handler), off: (signal) => handlers.delete(signal) },
      fire: (signal) => handlers.get(signal)?.(signal),
    };
  }

  function fix(repo: RepoConfig, from: { report: AuditReport } | { resume: string }, generator: ReturnType<typeof replayGenerator>, signals = fakeSignals().source, log: Logger = createLogger({ level: "silent" })): Promise<AuditFixSummary> {
    const generators = { generator: generator as never, repairer: generator as never };
    return runAuditFix({ config, repo, log, ...from, limits: createLimits({}), maxFixes: 10, generators, abort: watchForAbort(signals) });
  }

  const pytest = (repo: RepoConfig, ...args: string[]) =>
    spawnSync("python3", ["-m", "pytest", ...args, "-q", "-p", "no:cacheprovider", SPEC], { cwd: repo.cwd, encoding: "utf8", env: PY_ENV });

  let whole: {
    before: AuditReport;
    summary: AuditFixSummary;
    journal: RunJournal;
    calls: ReplayCall[];
    text: string;
    cases: TestCase[];
    collected: ReturnType<typeof pytest>;
    ran: ReturnType<typeof pytest>;
    after: AuditReport;
  };

  // The uninterrupted run, which both tests read. Not run when both are skipped.
  beforeAll(async () => {
    if (missing) return;
    whole = await onCommittedCopy(async (repo) => {
      const log = createLogger({ level: "silent" });
      const before = await runAudit({ config, repo, log, deep: false, limit: 0 });
      const generator = replayGenerator(REPLIES);
      const summary = await fix(repo, { report: before }, generator);
      return {
        before,
        summary,
        journal: await readJournal(summary.journal),
        calls: generator.calls,
        text: readFileSync(join(repo.cwd, SPEC), "utf8"),
        cases: await getRunner("pytest").listCases!(repo, SPEC),
        collected: pytest(repo, "--collect-only"),
        ran: pytest(repo),
        // deep, so the kept cases have bugs planted against them too.
        after: await runAudit({ config, repo, log, deep: true, limit: 0 }),
      };
    });
  }, 600_000);

  run(`rewrites the weak audit-pytest case with the replayed reply and removes the redundant one${skipped}`, () => {
    const { summary, journal, calls, text, cases, collected, ran, after } = whole;
    expect(summary.rewritten.map((e) => [e.case, e.status]), auditFixLines(summary)).toEqual([[WEAK, "accepted"]]);
    expect(calls).toEqual([{ case: WEAK, round: 1 }]);
    // The four bugs the audit planted in band_for, all let through by the
    // original, and one fresh bug on the line only the rewrite reaches.
    expect(summary.rewritten.map((e) => [e.caughtBefore, e.plantedBefore, e.caughtAfter, e.plantedAfter])).toEqual([[0, 4, 5, 5]]);
    expect(summary.removed.map((e) => e.case), auditFixLines(summary)).toEqual([REDUNDANT]);
    expect(journal.status).toBe("finished");
    expect(Object.keys(journal.sourceHashes ?? {})).toEqual(["src/tally/fees.py"]);

    const reply = readFileSync(join(REPLIES, "test-bands-large-amount.1.md"), "utf8");
    const code = (/```python\n([\s\S]*?)\n```/.exec(reply)?.[1] ?? "").split("\n");
    expect(code[0]).toBe(`def ${WEAK}():`);
    // The weak case opened at line 18, below two blank lines and its comment.
    expect(text.split("\n").slice(17, 17 + code.length)).toEqual(code);
    expect(text).not.toContain(REDUNDANT);
    expect(text).toContain("@pytest.mark.parametrize(");
    expect(text).toContain("    def test_clamps_below_zero(self):");
    expect(collected.status, collected.stdout).toBe(0);
    // Four cases are left, and the parametrized one collects as two items.
    expect(cases.map((c) => c.name)).toEqual(["test_adds_fee_and_rounds", WEAK, "test_waives_member_fee", "test_clamps_below_zero"]);
    expect(collected.stdout).toMatch(/\b5 tests collected/);
    expect(ran.status, ran.stdout).toBe(0);

    expect(after.repos[0]?.auditedCases.find((c) => c.case === WEAK)?.verdict).toBe("keeps");
  });

  run(
    `resumes an audit-pytest run killed after the rewrite to the same spec and journal, without asking for it again${skipped}`,
    async () => {
      await onCommittedCopy(async (repo) => {
        const generator = replayGenerator(REPLIES);
        const signals = fakeSignals();
        const killLog: Logger = pino(
          { level: "info" },
          {
            write: (line: string) => {
              if ((JSON.parse(line) as { msg?: string }).msg === "rewrite decided") signals.fire("SIGTERM");
            },
          },
        );
        const killed = await fix(repo, { report: whole.before }, generator, signals.source, killLog);
        expect(killed.status).toBe("aborted");
        expect(killed.aborted).toBe("SIGTERM");
        expect(killed.rewritten.map((e) => [e.case, e.status])).toEqual([[WEAK, "accepted"]]);
        expect(killed.removed).toEqual([]);
        const onDisk = await readJournal(killed.journal);
        expect(onDisk.status).toBe("aborted");
        expect(onDisk.rewritten?.map((e) => e.case)).toEqual([WEAK]);
        // Unset, not empty: the removal step is still to run.
        expect(onDisk.removed).toBeUndefined();
        expect(readFileSync(join(repo.cwd, SPEC), "utf8")).toContain(REDUNDANT);

        const resumed = await fix(repo, { resume: killed.journal }, generator);
        expect(resumed.status).toBe("finished");
        expect(resumed.journal).toBe(killed.journal);
        expect(readFileSync(join(repo.cwd, SPEC), "utf8")).toBe(whole.text);
        expect(entriesOf(await readJournal(resumed.journal))).toEqual(entriesOf(whole.journal));
        expect(generator.calls).toEqual([{ case: WEAK, round: 1 }]);
      });
    },
    300_000,
  );
});

/**
 * `audit --gaps --fix --pr` on a go and a pytest suite with the real runner and
 * a replayed generator, so no model is called: the one bug the suite misses is
 * listed, the replayed test for it is kept by the gap gate, the bug is gone
 * from the next listing, and the PR is built from the journal. The PR step is
 * a stand-in that records what it was asked to open, so nothing is pushed.
 */
describe("audit --gaps --fix on a second and a third runner", () => {
  const git = onPath("git") ? undefined : "`git --version` failed: the fix run needs a committed copy";
  const GIT_ENV = {
    ...process.env,
    GIT_AUTHOR_NAME: "covergen test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "covergen test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
  const log = createLogger({ level: "silent" });

  const cases = [
    {
      name: "gaps-go",
      missing: !hasGo() ? "hasGo: `go version` failed" : git,
      source: "shipping.go",
      line: 9,
      spec: "shipping_test.go",
      added: "TestFeeOfExactlyTwentyOneIsCapped",
      planted: 7,
    },
    {
      name: "gaps-pytest",
      missing: !hasPytestCov("gaps-pytest") ? "hasPytestCov: `python3 -m pytest --version --version` lists no pytest-cov" : git,
      source: "src/library/fines.py",
      line: 6,
      spec: "tests/library/test_fines.py",
      added: "test_a_fine_of_exactly_21_is_capped",
      planted: 12,
    },
  ];

  for (const c of cases) {
    const run = c.missing ? it.skip : it;
    run(
      `lists the bug ${c.name} misses, adds the replayed test for it, lists none after, and builds the PR from the journal${c.missing ? ` (skipped: ${c.missing})` : ""}`,
      async () => {
        const fixture = findRepo(config, c.name);
        const dir = mkdtempSync(join(tmpdir(), `covergen-${c.name}-`));
        try {
          cpSync(fixture.cwd, dir, { recursive: true, filter: (src) => !/[\\/](replies|__pycache__|\.covergen)$/.test(src) });
          writeFileSync(join(dir, ".gitignore"), ".covergen/\n__pycache__/\n.coverage\n");
          for (const args of [["init", "--quiet"], ["add", "-A"], ["-c", "commit.gpgsign=false", "commit", "--quiet", "--no-verify", "-m", "fixture"]]) {
            const res = spawnSync("git", args, { cwd: dir, encoding: "utf8", env: GIT_ENV });
            if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
          }
          const repo: RepoConfig = { ...fixture, root: dir, cwd: dir };
          const original = readFileSync(join(dir, c.spec), "utf8");
          const gaps = () => runGaps({ config, repo, log, limit: 0, limits: createLimits({}) });

          const before = await gaps();
          const bug = `${c.source}#m${c.line}-numeric`;
          expect(before.gaps.map((g) => g.id)).toEqual([bug]);
          expect(before).toMatchObject({ planted: c.planted, caught: c.planted - 1 });
          expect(before.coverage.covered).toBe(before.coverage.total);

          const replay = replayGapReplies(join(fixture.cwd, "replies"));
          const fixed = await runGapsFix({
            config,
            repo,
            log,
            report: before,
            limits: createLimits({}),
            maxFixes: 10,
            generators: { generator: replay, repairer: replay } as unknown as GapsFixArgs["generators"],
          });
          expect(fixed.outcomes.map((o) => [o.status, o.case]), gapsFixLines(fixed)).toEqual([["added", c.added]]);
          expect(replay.calls).toEqual([`line ${c.line} of ${c.source}, numeric: 20 to 21.`]);
          const text = readFileSync(join(dir, c.spec), "utf8");
          expect(text.startsWith(original.trimEnd())).toBe(true);
          expect(text).toContain(c.added);
          expect(readFileSync(join(dir, c.source), "utf8")).toBe(readFileSync(join(fixture.cwd, c.source), "utf8"));

          const journal = await readJournal(fixed.journal);
          expect(journal).toMatchObject({ kind: "gaps", status: "finished", gapsListed: 1 });
          expect(journal.added).toMatchObject([{ status: "added", spec: c.spec, case: c.added, bug, source: c.source, line: c.line, edit: "numeric: 20 to 21", attempts: 1, passes: config.gate.k }]);
          expect(journal.suiteLines?.after).toBe(journal.suiteLines?.before);

          const asked: Parameters<typeof openDraftPrs>[0][] = [];
          const urls = await openPrFromJournal({
            config,
            repo,
            journal,
            path: fixed.journal,
            log,
            openPr: async (a) => {
              asked.push(a);
              return ["https://example.invalid/pull/1"];
            },
          });
          expect(urls).toEqual(["https://example.invalid/pull/1"]);
          expect(asked).toHaveLength(1);
          expect(asked[0]).toMatchObject({ files: [c.spec], title: `covergen audit: 1 test added for bugs the suite missed in ${c.name}`, body: gapsFixBody(journal) });
          expect(asked[0]?.body).toContain(`| ${c.spec} | ${c.added} | ${c.source}:${c.line} | numeric: 20 to 21 | ${config.gate.k} of ${config.gate.k} |`);
          expect(asked[0]?.body).toContain("Line coverage is unchanged");

          const after = await gaps();
          expect(after.gaps).toEqual([]);
          expect(after).toMatchObject({ planted: c.planted, caught: c.planted });
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
      600_000,
    );
  }
});
