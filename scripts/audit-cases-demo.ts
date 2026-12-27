/**
 * The case-by-case audit demo: bun, pytest, cargo and rspec audited case by
 * case with their real runners, one bun and one pytest `audit --fix` with the
 * replay generator, and on bun a kill and a resume that is refused while a
 * source differs from what the audit measured, then finishes once it is put
 * back. No model.
 *
 *   npm run demo:audit-cases
 *
 * Each fixture is copied to a temp directory (the checkout is never written)
 * and audited there. A fixture whose toolchain probe fails is named with the
 * probe and skipped, never failed. The bun and pytest fixes run on committed
 * copies, with a fixed synthetic identity, as the audit fix demo does. Prints
 * all of it and exits 1 when any expected outcome is missing.
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import pino from "pino";
import { replayGenerator, type ReplayCall } from "../fixtures/audit-fix/replay.js";
import { watchForAbort, type SignalSource } from "../src/abort.js";
import { runAudit, type AuditReport } from "../src/audit.js";
import { AuditFixRefused, auditFixLines, runAuditFix, type AuditFixSummary } from "../src/audit-fix.js";
import { findRepo, loadConfig, type Config } from "../src/config.js";
import { readJournal, type RunJournal } from "../src/journal.js";
import { createLimits } from "../src/limits.js";
import type { Logger } from "../src/logger.js";
import { unprovenBun } from "../src/runners/bun.js";
import { pytestSettings } from "../src/runners/pytest.js";
import type { RepoConfig } from "../src/types.js";

const CHECKOUT = resolve(import.meta.dirname, "..");
const FIXTURES = join(CHECKOUT, "fixtures");

/** The fixtures this demo audits, in the order it prints them. */
export const FIXTURE_NAMES = ["audit-bun", "audit-pytest", "audit-rust", "audit-rspec"] as const;
export type FixtureName = (typeof FIXTURE_NAMES)[number];

/** The verdict the audit gives each case, in the order the runner lists them. */
export const EXPECTED_VERDICTS: Readonly<Record<FixtureName, [string, string][]>> = {
  "audit-bun": [
    ["adds the fee and rounds", "keeps"],
    ["bands a large amount", "weak_static"],
    ["leaves the amount alone", "redundant"],
  ],
  "audit-pytest": [
    ["test_adds_fee_and_rounds", "keeps"],
    ["test_bands_large_amount", "weak_dynamic"],
    ["test_waives_member_fee", "keeps"],
    ["test_leaves_amount_alone", "redundant"],
    ["test_clamps_below_zero", "keeps"],
  ],
  "audit-rust": [
    ["adds_the_fee", "keeps"],
    ["bands_a_large_amount", "weak_static"],
    ["leaves_the_amount_alone", "redundant"],
  ],
  "audit-rspec": [
    ["adds the fee and rounds", "keeps"],
    ["leaves the amount alone", "redundant"],
    ["bands a large amount", "weak_static"],
  ],
};

export const BUN_SPEC = "src/fees.test.ts";
export const BUN_SOURCE = "src/fees.ts";
export const WEAK = "bands a large amount";
export const REDUNDANT = "leaves the amount alone";
export const REPLIES = join(FIXTURES, "audit-bun", "replies");
export const PYTEST_SPEC = "tests/test_fees.py";
export const PYTEST_SOURCE = "src/tally/fees.py";
export const PYTEST_WEAK = "test_bands_large_amount";
export const PYTEST_REDUNDANT = "test_leaves_amount_alone";
/** What the pytest fix must leave in the spec: the removed case's sibling method and the decorated case. */
export const PYTEST_UNTOUCHED = ["    def test_clamps_below_zero(self):", "@pytest.mark.parametrize("];
/** The one line the demo edits in the bun source between the kill and the resume. */
const EDITED_FROM = "/** Called by the kept case and the redundant one, checked by the kept case only. */";
const EDITED_TO = "/** Called by the kept case and the redundant one, and edited after the audit measured it. */";

function runs(cmd: string, args: string[], cwd?: string): boolean {
  try {
    return spawnSync(cmd, args, { cwd, stdio: "ignore" }).status === 0;
  } catch {
    return false;
  }
}

/**
 * Why a fixture's runner cannot run here, naming the probe that failed, or
 * undefined when it can. The same probes src/fixtures.test.ts makes. Used to
 * skip, never to fail.
 */
export function bunProbeFailure(res: { status: number | null; stdout?: string | null }): string | undefined {
  return res.status === 0 ? unprovenBun(res.stdout ?? "") : "`bun --version` failed: bun is not on PATH";
}

export function probeFailure(name: FixtureName): string | undefined {
  if (name === "audit-bun") return bunProbeFailure(spawnSync("bun", ["--version"], { encoding: "utf8" }));
  if (name === "audit-pytest") {
    const [file, ...rest] = pytestSettings(findRepo(config, name)).command;
    const command = [file, ...rest, "--version", "--version"].join(" ");
    // The exit status is 0 without pytest-cov too; the banner lists the plugins.
    const res = spawnSync(file!, [...rest, "--version", "--version"], { encoding: "utf8" });
    return /pytest[-_]cov/i.test(`${res.stdout ?? ""}${res.stderr ?? ""}`) ? undefined : `\`${command}\` lists no pytest-cov: pytest-cov is missing`;
  }
  if (name === "audit-rust") {
    if (!runs("cargo", ["llvm-cov", "--version"])) return "`cargo llvm-cov --version` failed: cargo-llvm-cov is not installed";
    if (process.env.LLVM_COV && process.env.LLVM_PROFDATA) return undefined;
    const host = /^host:\s*(\S+)/m.exec(spawnSync("rustc", ["-vV"], { encoding: "utf8" }).stdout ?? "")?.[1];
    const sysroot = spawnSync("rustc", ["--print", "sysroot"], { encoding: "utf8" }).stdout?.trim();
    if (host && sysroot && existsSync(join(sysroot, "lib", "rustlib", host, "bin", "llvm-profdata"))) return undefined;
    return "llvm-profdata is not in the rustc sysroot and LLVM_COV/LLVM_PROFDATA are unset: add the llvm-tools-preview component";
  }
  if (!runs("bundle", ["--version"])) return "`bundle --version` failed: bundler is not on PATH";
  if (!runs("bundle", ["exec", "rspec", "--version"], join(FIXTURES, name))) return `\`bundle exec rspec --version\` failed in fixtures/${name}: run bundle install there`;
  return undefined;
}

/** The synthetic identity the temp copies are committed with. */
const GIT_ENV = {
  GIT_AUTHOR_NAME: "covergen demo",
  GIT_AUTHOR_EMAIL: "demo@example.invalid",
  GIT_COMMITTER_NAME: "covergen demo",
  GIT_COMMITTER_EMAIL: "demo@example.invalid",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
};

function mustGit(args: string[], cwd: string): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...GIT_ENV } });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${(res.stderr || res.stdout || "").trim()}`);
  return res.stdout;
}

/** A fixture copied to `<root>/<copy>` without its build output, with this checkout's node_modules linked in. */
async function copyFixture(root: string, name: FixtureName, copy: string, commit = false): Promise<string> {
  const dir = join(root, copy);
  await cp(join(FIXTURES, name), dir, { recursive: true, filter: (src) => !/[\\/](target|node_modules|replies)$/.test(src) && !src.endsWith("Cargo.lock") });
  await symlink(join(CHECKOUT, "node_modules"), join(dir, "node_modules"), "dir");
  if (commit) {
    await writeFile(join(dir, ".gitignore"), "node_modules\n.covergen/\n", "utf8");
    mustGit(["init", "--quiet", "--initial-branch=main"], dir);
    mustGit(["add", "-A"], dir);
    mustGit(["-c", "commit.gpgsign=false", "commit", "--quiet", "--no-verify", "-m", "fixture"], dir);
  }
  return dir;
}

function fakeSignals(): { source: SignalSource; fire: (signal: NodeJS.Signals) => void } {
  const handlers = new Map<NodeJS.Signals, (signal: NodeJS.Signals) => void>();
  return {
    source: { on: (signal, handler) => handlers.set(signal, handler), off: (signal) => handlers.delete(signal) },
    fire: (signal) => handlers.get(signal)?.(signal),
  };
}

const silentAbort = () => watchForAbort(fakeSignals().source);

function captureLogger(onLine?: (line: { msg?: string }) => void): Logger {
  return pino({ level: "debug" }, { write: (line: string) => onLine?.(JSON.parse(line) as { msg?: string }) });
}

/** One fixture's audit, or why it was skipped. */
export type FixtureAudit = { fixture: FixtureName; skipped: string } | { fixture: FixtureName; report: AuditReport };

/** One fixture's `audit --fix` on a committed copy. */
interface FixRun {
  before: AuditReport;
  fix: AuditFixSummary;
  /** The audit again on the fixed copy. */
  after: AuditReport;
  specAfter: string;
  journal: RunJournal;
  calls: ReplayCall[];
}

export type BunFix = FixRun;

export interface KillResume {
  killed: AuditFixSummary;
  /** Why the resume was refused while the source was edited, or undefined when it was not refused. */
  refused?: string;
  resumed: AuditFixSummary;
  resumedText: string;
  resumedJournal: RunJournal;
}

export interface CasesDemo {
  audits: FixtureAudit[];
  /** Absent when the bun probe fails. */
  bun?: { fix: BunFix; killResume: KillResume };
  /** Absent when pytest-cov is missing. */
  pytest?: FixRun;
}

const config: Config = loadConfig(join(FIXTURES, "covergen.fixtures.yaml"));

/** Audit a committed copy, fix it with the canned replies, then audit it again. */
async function fixOnCopy(root: string, name: "audit-bun" | "audit-pytest", copyName: string, spec: string): Promise<FixRun> {
  const copy = await copyFixture(root, name, copyName, true);
  const repo: RepoConfig = { ...findRepo(config, name), root: copy, cwd: copy };
  const log = captureLogger();
  const before = await runAudit({ config, repo, log, deep: false, limit: 0 });
  const generator = replayGenerator(join(FIXTURES, name, "replies"));
  const gens = { generator: generator as never, repairer: generator as never };
  const fix = await runAuditFix({ config, repo, log, report: before, limits: createLimits({}), maxFixes: 10, generators: gens, abort: silentAbort() });
  const specAfter = await readFile(join(copy, spec), "utf8");
  // --deep, so the kept cases have bugs planted against them too.
  const after = await runAudit({ config, repo, log, deep: true, limit: 0 });
  return { before, fix, after, specAfter, journal: await readJournal(fix.journal), calls: generator.calls };
}

async function bunFixAndKill(root: string): Promise<{ fix: BunFix; killResume: KillResume }> {
  const fix = await fixOnCopy(root, "audit-bun", "bun-whole", BUN_SPEC);
  const fixture = findRepo(config, "audit-bun");
  const log = captureLogger();
  const killedCopy = await copyFixture(root, "audit-bun", "bun-killed", true);
  const killedRepo: RepoConfig = { ...fixture, root: killedCopy, cwd: killedCopy };
  const signals = fakeSignals();
  let fired = false;
  const killLog = captureLogger((line) => {
    if (!fired && line.msg === "rewrite decided") {
      fired = true;
      signals.fire("SIGTERM");
    }
  });
  const replay = replayGenerator(REPLIES);
  const replayGens = { generator: replay as never, repairer: replay as never };
  const killed = await runAuditFix({ config, repo: killedRepo, log: killLog, report: fix.before, limits: createLimits({}), maxFixes: 10, generators: replayGens, abort: watchForAbort(signals.source) });

  const source = join(killedCopy, BUN_SOURCE);
  const original = await readFile(source, "utf8");
  if (!original.includes(EDITED_FROM)) throw new Error(`${BUN_SOURCE} no longer holds the line the demo edits`);
  await writeFile(source, original.replace(EDITED_FROM, EDITED_TO), "utf8");
  let refused: string | undefined;
  try {
    await runAuditFix({ config, repo: killedRepo, log, resume: killed.journal, limits: createLimits({}), maxFixes: 10, generators: replayGens, abort: silentAbort() });
  } catch (err) {
    if (!(err instanceof AuditFixRefused)) throw err;
    refused = err.message;
  }
  await writeFile(source, original, "utf8");
  const resumed = await runAuditFix({ config, repo: killedRepo, log, resume: killed.journal, limits: createLimits({}), maxFixes: 10, generators: replayGens, abort: silentAbort() });
  const resumedText = await readFile(join(killedCopy, BUN_SPEC), "utf8");
  const resumedJournal = await readJournal(resumed.journal);
  return {
    fix,
    killResume: { killed, ...(refused === undefined ? {} : { refused }), resumed, resumedText, resumedJournal },
  };
}

/** Run the demo on temp copies, hand the result to `inspect`, then remove everything. */
export async function runCasesDemo<T>(inspect: (run: CasesDemo) => Promise<T>, only: readonly FixtureName[] = FIXTURE_NAMES): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "covergen-audit-cases-demo-"));
  try {
    const audits: FixtureAudit[] = [];
    for (const name of only) {
      const skipped = probeFailure(name);
      if (skipped !== undefined) {
        audits.push({ fixture: name, skipped });
        continue;
      }
      const copy = await copyFixture(root, name, name);
      const repo: RepoConfig = { ...findRepo(config, name), root: copy, cwd: copy };
      audits.push({ fixture: name, report: await runAudit({ config, repo, log: captureLogger(), deep: false, limit: 0 }) });
    }
    const bun = only.includes("audit-bun") && probeFailure("audit-bun") === undefined ? await bunFixAndKill(root) : undefined;
    const pytest = only.includes("audit-pytest") && probeFailure("audit-pytest") === undefined ? await fixOnCopy(root, "audit-pytest", "pytest-whole", PYTEST_SPEC) : undefined;
    return await inspect({ audits, ...(bun ? { bun } : {}), ...(pytest ? { pytest } : {}) });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** The journal entries a resumed run has to match, without what differs by run (paths, times, ids). */
export const entriesOf = (j: RunJournal) => ({ rewritten: j.rewritten ?? [], removed: j.removed ?? [], kept: j.kept ?? [], status: j.status });

export const verdicts = (report: AuditReport): [string, string][] => (report.repos[0]?.auditedCases ?? []).map((c) => [c.case, c.verdict]);

/** Expected outcomes the run did not produce, one line each. A skipped fixture expects nothing. */
export function missingOutcomes(run: CasesDemo): string[] {
  const missing: string[] = [];
  const want = (ok: boolean, what: string): void => {
    if (!ok) missing.push(what);
  };
  for (const a of run.audits) {
    if ("skipped" in a) continue;
    want(a.report.repos[0]?.granularity === "case", `${a.fixture}: case granularity`);
    want(JSON.stringify(verdicts(a.report)) === JSON.stringify(EXPECTED_VERDICTS[a.fixture]), `${a.fixture}: verdicts ${EXPECTED_VERDICTS[a.fixture].map(([, v]) => v).join(", ")}`);
  }
  if (run.bun) {
    const { fix, killResume: k } = run.bun;
    want(JSON.stringify(fix.fix.rewritten.map((e) => [e.case, e.status])) === JSON.stringify([[WEAK, "accepted"]]), `bun fix: "${WEAK}" rewrite accepted`);
    want(JSON.stringify(fix.fix.removed.map((e) => e.case)) === JSON.stringify([REDUNDANT]), `bun fix: "${REDUNDANT}" removal proven`);
    want(fix.after.repos[0]?.auditedCases.find((c) => c.case === WEAK)?.verdict === "keeps", `bun fix: "${WEAK}" keeps on the second audit`);
    want(!fix.specAfter.includes(REDUNDANT), `bun fix: "${REDUNDANT}" is gone from the spec`);
    want(fix.journal.status === "finished", "bun fix: journal finished");
    want(Object.keys(fix.journal.sourceHashes ?? {}).join(",") === BUN_SOURCE, `bun fix: journal hashes ${BUN_SOURCE} and nothing else`);
    want(k.killed.status === "aborted" && k.killed.rewritten.length === 1 && k.killed.removed.length === 0, "kill: aborted after the first decision");
    want(k.refused?.includes(`${BUN_SOURCE} has changed since the fix run started`) === true, `resume refused naming ${BUN_SOURCE}`);
    want(k.resumed.status === "finished", "resume finished once the line was put back");
    want(k.resumedText === fix.specAfter, "resume reaches the same spec text");
    want(JSON.stringify(entriesOf(k.resumedJournal)) === JSON.stringify(entriesOf(fix.journal)), "resume reaches the same journal entries");
  }
  if (run.pytest) {
    const { fix, after, specAfter, journal } = run.pytest;
    want(JSON.stringify(fix.rewritten.map((e) => [e.case, e.status])) === JSON.stringify([[PYTEST_WEAK, "accepted"]]), `pytest fix: "${PYTEST_WEAK}" rewrite accepted`);
    want(JSON.stringify(fix.removed.map((e) => e.case)) === JSON.stringify([PYTEST_REDUNDANT]), `pytest fix: "${PYTEST_REDUNDANT}" removal proven`);
    want(!specAfter.includes(PYTEST_REDUNDANT), `pytest fix: "${PYTEST_REDUNDANT}" is gone from the spec`);
    for (const text of PYTEST_UNTOUCHED) want(specAfter.includes(text), `pytest fix: "${text.trim()}" is still in the spec`);
    want(after.repos[0]?.auditedCases.find((c) => c.case === PYTEST_WEAK)?.verdict === "keeps", `pytest fix: "${PYTEST_WEAK}" keeps on the second audit`);
    want(journal.status === "finished", "pytest fix: journal finished");
    want(Object.keys(journal.sourceHashes ?? {}).join(",") === PYTEST_SOURCE, `pytest fix: journal hashes ${PYTEST_SOURCE} and nothing else`);
  }
  return missing;
}

function auditLines(report: AuditReport): string[] {
  const repo = report.repos[0];
  if (!repo) return ["  no repo in the report"];
  return [`  ${repo.repo} (${repo.runner}): ${repo.granularity} granularity, ${repo.auditedCases.length} cases`, ...repo.auditedCases.map((c) => `  ${c.verdict.padEnd(12)} ${c.spec} "${c.case}": ${c.planted} planted bugs, ${c.caught} caught`)];
}

function fixLines(name: FixtureName, run: FixRun, temp: (text: string) => string): string[] {
  return [
    `## covergen audit --fix on ${name} (replayed generator), one line per decision`,
    "",
    temp(auditFixLines(run.fix)).trimEnd(),
    "",
    "## covergen audit --deep on the fixed copy",
    "",
    ...auditLines(run.after),
    "",
  ];
}

/** What `main` prints, with the temp directory taken out by `temp`. */
export function demoOutput(run: CasesDemo, temp: (text: string) => string = (t) => t): string {
  const out = ["## covergen audit, case by case, with each real runner", ""];
  for (const a of run.audits) {
    if ("skipped" in a) out.push(`  fixtures/${a.fixture}: skipped, ${a.skipped}`);
    else out.push(...auditLines(a.report));
    out.push("");
  }
  if (run.bun) {
    const { fix, killResume: k } = run.bun;
    out.push(
      ...fixLines("audit-bun", fix, temp),
      "## Kill, a source edit, and resume",
      "",
      `killed after the first decision: ${k.killed.status} (${k.killed.aborted ?? ""}), ${k.killed.rewritten.length} rewrite on disk, ${k.killed.removed.length} removed`,
      `edited one line of ${BUN_SOURCE}, then --resume: ${k.refused ? `refused: ${temp(k.refused)}` : "NOT refused"}`,
      `put the line back, then --resume: ${k.resumed.status}, ${k.resumed.rewritten.length} rewrite decision, ${k.resumed.removed.length} removal`,
      `same spec text as the uninterrupted run: ${k.resumedText === fix.specAfter}`,
      `same journal entries as the uninterrupted run: ${JSON.stringify(entriesOf(k.resumedJournal)) === JSON.stringify(entriesOf(fix.journal))}`,
      "",
    );
  }
  for (const a of run.audits) {
    if (a.fixture === "audit-bun" && "skipped" in a) out.push(`## bun audit --fix: skipped, ${a.skipped}`, "");
  }
  if (run.pytest) out.push(...fixLines("audit-pytest", run.pytest, temp));
  for (const a of run.audits) {
    if (a.fixture === "audit-pytest" && "skipped" in a) out.push(`## pytest audit --fix: skipped, ${a.skipped}`, "");
  }
  return out.join("\n");
}

async function main(): Promise<void> {
  const missing = await runCasesDemo(async (run) => {
    console.log(demoOutput(run, (t) => t.replace(/\/[^\s"]*covergen-audit-cases-demo-\w+/g, "<tmp>")));
    return missingOutcomes(run);
  });
  if (missing.length > 0) {
    console.error(`audit cases demo: missing expected outcomes: ${missing.join("; ")}`);
    process.exitCode = 1;
  } else {
    console.log("audit cases demo: every expected outcome was produced");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err: unknown) => {
    console.error(`audit cases demo failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
