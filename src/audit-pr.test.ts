/**
 * The audit fix PR: built from the journal alone, opened through the one
 * function `pr --from`, `audit --fix --pr` and `audit --pr` share, with a fake
 * command executor standing in for git and gh. No model, no push, no gh.
 */

import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AuditedCase, AuditReport } from "./audit.js";
import type { AuditFixSummary } from "./audit-fix.js";
import { EXIT_ABORTED, watchForAbort } from "./abort.js";
import { auditCommand, EXIT_OK, type AuditOpts } from "./cli.js";
import { loadConfig, stateDirFor } from "./config.js";
import { auditFixBody, journalPath, journalTitle, newJournal, readJournal, specFileHash, writeJournal, type RunJournal } from "./journal.js";
import { createLogger } from "./logger.js";
import { openDraftPrs, PrNotOpened, runCmd, type CmdExec } from "./pr.js";
import { runRemoval } from "./removal.js";
import { openPrFromJournal } from "./sweep.js";
import type { RepoConfig, Runner } from "./types.js";

const log = createLogger({ level: "silent" });
const FIXTURES = resolve(import.meta.dirname, "..", "fixtures");
const config = loadConfig(join(FIXTURES, "covergen.fixtures.yaml"));
const SPEC = "src/rates.test.ts";
const GONE = "src/old.test.ts";

async function checkout(): Promise<RepoConfig> {
  const dir = await mkdtemp(join(tmpdir(), "covergen-audit-pr-"));
  await cp(join(FIXTURES, "audit-vitest"), dir, { recursive: true });
  const repo = config.repos.find((r) => r.name === "audit-vitest") as RepoConfig;
  return { ...repo, root: dir, cwd: dir };
}

/** Stands in for git and gh, recording every call. */
function fakeExec(calls: string[][]): CmdExec {
  let on = "main";
  return async (command, args) => {
    calls.push([command, ...args]);
    if (args[0] === "checkout") on = args[1] === "-b" ? (args[2] ?? "") : (args[1] ?? "");
    if (command === "gh") return { stdout: "https://github.com/example/repo/pull/9\n", stderr: "", exitCode: 0 };
    if (args[0] === "symbolic-ref") return { stdout: "refs/remotes/origin/main\n", stderr: "", exitCode: 0 };
    if (args[0] === "rev-parse" && args[1] === "--abbrev-ref") return { stdout: `${on}\n`, stderr: "", exitCode: 0 };
    if (args[0] === "rev-parse") return { stdout: `${"a".repeat(40)}\n`, stderr: "", exitCode: 0 };
    if (args[0] === "commit") return { stdout: "[branch aaaaaaa] title\n", stderr: "", exitCode: 0 };
    return { stdout: "", stderr: "", exitCode: 0 };
  };
}

/**
 * The journal an audit --fix run leaves: one accepted rewrite and one frozen in
 * the fixture spec, one case removed from it and a whole file the cut deleted,
 * and a removal candidate the re-check kept.
 */
async function fixedRun(repo: RepoConfig): Promise<RunJournal> {
  const text = await readFile(join(repo.cwd, SPEC), "utf8");
  await writeFile(join(repo.cwd, SPEC), text.replace("leaves its arguments alone", "rewritten | with a pipe"), "utf8");
  return {
    ...newJournal(repo.name, "20261211T000000Z-fixpr1"),
    kind: "audit",
    status: "finished",
    baseSha: "b".repeat(40),
    tokens: 12_345,
    lead: "3 cases run code without checking it, 1 of them cover nothing the rest of the suite does not, and together they cost 0.6 seconds per run.",
    rewritten: [
      {
        spec: SPEC,
        case: "handles a high amount",
        line: 26,
        flagsBefore: ["weak_static", "weak_dynamic"],
        reasonBefore: "no-tautology: asserts a literal",
        status: "accepted",
        attempts: 1,
        caughtBefore: 0,
        plantedBefore: 4,
        caughtAfter: 4,
        plantedAfter: 5,
        survivorsAfter: 1,
        coveredBefore: 2,
        coveredAfter: 3,
        passes: 3,
      },
      {
        spec: SPEC,
        case: "exports the rate helpers",
        line: 32,
        flagsBefore: ["weak_static"],
        status: "frozen",
        attempts: 3,
        caughtBefore: 0,
        plantedBefore: 0,
        coveredBefore: 0,
        reason: "no_new_kills\nsecond line never shown",
      },
    ],
    removed: [
      { spec: GONE, case: "only case", startLine: 1, endLine: 4, verdict: "redundant", caught: 0, planted: 2, uniqueLines: 0, durationMs: 1500, rechecked: 3, flags: ["weak_dynamic", "redundant"], coveredLines: 2, coverage: "superset" },
    ],
    kept: [{ spec: SPEC, case: "adds the rate and rounds", line: 13, caught: 2, rechecked: 3, reason: "kept: caught 2 on the re-check" }],
    specHashes: { [SPEC]: (await specFileHash(repo.cwd, SPEC)) as string, [GONE]: null },
  };
}

describe("auditFixBody", () => {
  it("carries the before and after evidence per case, the removals, the cases left alone and the honest model line", async () => {
    const repo = await checkout();
    const body = auditFixBody(await fixedRun(repo), new Set());

    expect(body).toContain("# covergen audit: 1 test rewritten and 1 removed in audit-vitest");
    expect(body).toContain("1 case rewritten, 1 removed, 2 left as they were. The removals give back 1.5 seconds of every full run. 12,345 tokens spent.");
    expect(body).toContain("3 cases run code without checking it");
    expect(body).toContain("## Rewritten");
    expect(body).toContain(
      "| src/rates.test.ts:26 | handles a high amount | weak_static, weak_dynamic: no-tautology: asserts a literal | 0 of 4 -> 4 of 5 | 2 -> 3 | 3 of 3 | clean |",
    );
    expect(body).toContain("## Removed");
    expect(body).toContain("| src/old.test.ts:1 | only case | weak_dynamic, redundant | 0 of 2 in the audit, 0 of 3 on the re-check | 0 of 2 | 1.5 |");
    expect(body).toContain("covered every line it covered before the cut");
    expect(body).toContain("## Not changed");
    expect(body).toContain("- src/rates.test.ts:32 exports the rate helpers: frozen: no_new_kills");
    expect(body).not.toContain("second line never shown");
    expect(body).toContain("### Kept after the re-check");
    expect(body).toContain("- src/rates.test.ts:13 adds the rate and rounds: caught 2 of 3 planted bugs when it ran alone again, so it checks something after all");
    expect(body).toContain("## How it was checked");
    expect(body).toContain("still caught every planted bug the original caught and caught more of the rest");
    expect(body).toContain("The rewrites were written by a model and accepted only by that gate. The removals involved no model. A human reviews it like any code.");
    expect(body).not.toContain("No model was involved");
    expect(body).not.toContain("\u2014");
  });

  it("escapes a pipe in a case name so the table keeps its columns", async () => {
    const repo = await checkout();
    const journal = await fixedRun(repo);
    const piped = { ...journal, rewritten: [{ ...(journal.rewritten?.[0] as NonNullable<RunJournal["rewritten"]>[number]), case: "a | b" }] };
    expect(auditFixBody(piped, new Set())).toContain("| a \\| b |");
  });

  it("omits an empty Rewritten section and says no model was involved when only removals stand", async () => {
    const repo = await checkout();
    const journal = { ...(await fixedRun(repo)), rewritten: [], kept: [] };
    const body = auditFixBody(journal, new Set());
    expect(body).not.toContain("## Rewritten");
    expect(body).not.toContain("## Not changed");
    expect(body).toContain("No model was involved in it");
    expect(journalTitle(journal)).toBe("covergen audit: 1 test removed in audit-vitest");
  });

  it("titles a rewrite-only run without a removal half", async () => {
    const repo = await checkout();
    const journal = { ...(await fixedRun(repo)), removed: [] };
    expect(journalTitle(journal)).toBe("covergen audit: 1 test rewritten in audit-vitest");
  });
});

describe("pr --from on an audit journal", () => {
  it("commits every changed spec, the deleted one included, under the audit title and body", async () => {
    const repo = await checkout();
    const journal = await fixedRun(repo);
    const calls: string[][] = [];
    const urls = await openPrFromJournal({ config, repo, journal, log, openPr: (a) => openDraftPrs({ ...a, exec: fakeExec(calls) }) });

    expect(urls).toEqual(["https://github.com/example/repo/pull/9"]);
    // git add -- stages a deletion as well as an edit, so the removed file goes in by name.
    const added = calls.find((c) => c[0] === "git" && c[1] === "add");
    expect(added?.slice(3)).toEqual([SPEC, GONE]);
    const created = calls.find((c) => c[0] === "gh") ?? [];
    expect(created[created.indexOf("--title") + 1]).toBe("covergen audit: 1 test rewritten and 1 removed in audit-vitest");
    const branch = calls.find((c) => c[0] === "git" && c[1] === "checkout" && c[2] === "-b");
    expect(branch?.[3]).toMatch(/-audit$/);
    expect(branch?.[4]).toBe("b".repeat(40));

    // A branch pushed without a PR keeps its name, so a second try needs another.
    const again: string[][] = [];
    await openPrFromJournal({ config, repo, journal, log, openPr: (a) => openDraftPrs({ ...a, exec: fakeExec(again) }) });
    expect(again.find((c) => c[2] === "-b")?.[3]).not.toBe(branch?.[3]);
  });

  it("leaves out what already went into a PR, on both halves", async () => {
    const repo = await checkout();
    const journal = await fixedRun(repo);
    const openPr = vi.fn(async (_args: Parameters<typeof openDraftPrs>[0]) => ["u"]);
    await openPrFromJournal({ config, repo, journal: { ...journal, opened: [SPEC] }, log, openPr });
    await openPrFromJournal({ config, repo, journal: { ...journal, opened: [GONE] }, log, openPr });
    expect(openPr.mock.calls.map(([a]) => [a.files, a.title])).toEqual([
      [[GONE], "covergen audit: 1 test removed in audit-vitest"],
      [[SPEC], "covergen audit: 1 test rewritten in audit-vitest"],
    ]);
  });

  it("names a case it left alone only when that spec is committed as it is", async () => {
    const repo = await checkout();
    const git = async (...args: string[]) => expect(await runCmd("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], repo.cwd)).toMatchObject({ exitCode: 0 });
    const names = ["committed", "edited", "staged", "untracked", "ignored"];
    for (const n of ["committed", "edited"]) await writeFile(join(repo.cwd, "src", `${n}.test.ts`), "one\n");
    await git("init", "-q", "-b", "main");
    await git("add", "-A");
    await git("commit", "-q", "--no-verify", "-m", "start");
    await writeFile(join(repo.cwd, ".git", "info", "exclude"), "ignored.test.ts\n");
    for (const n of names.slice(1)) await writeFile(join(repo.cwd, "src", `${n}.test.ts`), "two\n");
    await git("add", "--", "src/staged.test.ts");
    const journal = await fixedRun(repo);
    const repair = names.map((n) => ({ spec: `src/${n}.test.ts`, case: `case ${n}`, line: 1, uniqueLines: 1 }));
    const kept = names.map((n) => ({ spec: `src/${n}.test.ts`, case: `kept ${n}`, line: 1, caught: 1, rechecked: 2, reason: "r" }));
    const openPr = vi.fn(async (_args: Parameters<typeof openDraftPrs>[0]) => ["u"]);
    await openPrFromJournal({ config, repo, journal: { ...journal, repair, kept }, log, openPr });
    const body = openPr.mock.calls[0]?.[0].body ?? "";
    expect(body).toContain("- src/committed.test.ts:1 case committed: ");
    expect(body).toContain("- src/committed.test.ts:1 kept committed: ");
    // Its own spec is changed too, and in the PR.
    expect(body).toContain("- src/rates.test.ts:32 exports the rate helpers: frozen");
    expect(body).toContain("8 cases in spec files with uncommitted changes are not named here.");
    for (const n of names.slice(1)) expect(body).not.toContain(n + ".test.ts");
    expect(body).toContain("11 left as they were");
  });

  it("refuses a spec changed since the run wrote it, and opens nothing", async () => {
    const repo = await checkout();
    const journal = await fixedRun(repo);
    await writeFile(join(repo.cwd, SPEC), "edited by hand\n", "utf8");
    const calls: string[][] = [];
    await expect(openPrFromJournal({ config, repo, journal, log, openPr: (a) => openDraftPrs({ ...a, exec: fakeExec(calls) }) })).rejects.toThrow(
      /src\/rates\.test\.ts has changed since the run wrote it/,
    );
    expect(calls).toEqual([]);
  });

  it("refuses a file the cut deleted that is back in the checkout", async () => {
    const repo = await checkout();
    const journal = await fixedRun(repo);
    await writeFile(join(repo.cwd, GONE), "it('back', () => {});\n", "utf8");
    const calls: string[][] = [];
    await expect(openPrFromJournal({ config, repo, journal, log, openPr: (a) => openDraftPrs({ ...a, exec: fakeExec(calls) }) })).rejects.toThrow(
      /src\/old\.test\.ts is back in the checkout since the run deleted it/,
    );
    expect(calls).toEqual([]);
  });

  it("refuses a rewritten spec that is gone from the checkout", async () => {
    const repo = await checkout();
    const journal = await fixedRun(repo);
    await rm(join(repo.cwd, SPEC));
    await expect(openPrFromJournal({ config, repo, journal, log, openPr: async () => ["u"] })).rejects.toThrow(/src\/rates\.test\.ts is gone from the checkout/);
  });

  it("refuses an audit journal that rewrote nothing and removed nothing", async () => {
    const repo = await checkout();
    const journal = await fixedRun(repo);
    const empty = { ...journal, rewritten: journal.rewritten?.filter((e) => e.status !== "accepted"), removed: journal.removed?.map((e) => ({ ...e, coverage: undefined })) };
    await expect(openPrFromJournal({ config, repo, journal: empty, log, openPr: async () => ["u"] })).rejects.toThrow(/rewrote no case and removed none/);
  });
});

describe("audit --fix --pr", () => {
  const opts = (over: Partial<AuditOpts> = {}): AuditOpts => ({ repo: "audit-vitest", limit: "0", deep: false, pr: true, minSavingsMs: "0", fix: true, ...over });
  const auditReport: AuditReport = {
    startedAt: "2026-12-11T00:00:00.000Z",
    endedAt: "2026-12-11T00:00:01.000Z",
    durationMs: 1000,
    deep: false,
    totals: { cases: 0, keeps: 0, weakStatic: 0, weakDynamic: 0, redundant: 0, planted: 0, caught: 0, wastedMs: 0 },
    repos: [],
  };

  it("opens the same PR from the run's journal that pr --from opens from it", async () => {
    const repo = await checkout();
    const journal = await fixedRun(repo);
    const path = journalPath(stateDirFor(config, repo), journal.id);
    await writeJournal(path, journal);
    const summary: AuditFixSummary = {
      journal: path,
      status: "finished",
      rewritten: journal.rewritten ?? [],
      removed: journal.removed ?? [],
      kept: [],
      untouched: [],
      capped: false,
      tokens: journal.tokens,
    };
    const viaFix: { files: string[]; title: string; body: string }[] = [];
    const out: string[] = [];
    const code = await auditCommand({
      config,
      repo,
      log,
      opts: opts(),
      audit: async () => auditReport,
      fix: async () => summary,
      openPr: async (a) => {
        viaFix.push({ files: a.files, title: a.title, body: a.body });
        return ["https://github.com/example/repo/pull/9"];
      },
      out: (t) => out.push(t),
      err: () => undefined,
    });
    expect(code).toBe(EXIT_OK);
    expect(out.at(-1)).toBe("Audit fix PR: https://github.com/example/repo/pull/9\n");

    const viaFrom: { files: string[]; title: string; body: string }[] = [];
    await openPrFromJournal({
      config,
      repo,
      journal: await readJournal(path),
      log,
      openPr: async (a) => {
        viaFrom.push({ files: a.files, title: a.title, body: a.body });
        return ["u"];
      },
    });
    expect(viaFix).toEqual(viaFrom);
    expect(viaFix[0]?.files).toEqual([SPEC, GONE]);
  });

  it.each([
    ["for a run a signal stopped", "SIGINT"],
    ["when the signal lands as the run ends", undefined],
  ] as const)("opens nothing %s, leaving the journal for pr --from", async (_when, aborted) => {
    const repo = await checkout();
    const summary: AuditFixSummary = { journal: "/j.json", status: "aborted", rewritten: [], removed: [], kept: [], untouched: [], capped: false, tokens: 0, aborted };
    let handler: ((signal: NodeJS.Signals) => void) | undefined;
    const abort = watchForAbort({ on: (_signal, h) => (handler = h), off: () => undefined });
    const code = await auditCommand({
      config,
      repo,
      log,
      opts: opts(),
      audit: async () => auditReport,
      fix: async () => (handler?.("SIGINT"), summary),
      abort,
      openPr: async () => {
        throw new Error("an aborted run must not open a PR");
      },
      out: () => undefined,
      err: () => undefined,
    });
    expect(code).toBe(EXIT_ABORTED);
  });
});

describe("a signal at the PR step", () => {
  const empty: AuditReport = {
    startedAt: "2026-12-11T00:00:00.000Z",
    endedAt: "2026-12-11T00:00:01.000Z",
    durationMs: 1000,
    deep: false,
    totals: { cases: 0, keeps: 0, weakStatic: 0, weakDynamic: 0, redundant: 0, planted: 0, caught: 0, wastedMs: 0 },
    repos: [],
  };
  async function command(over: Partial<AuditOpts>, when: "before" | "failing" | "opened") {
    const repo = await checkout();
    const journal = await fixedRun(repo);
    const path = journalPath(stateDirFor(config, repo), journal.id);
    await writeJournal(path, journal);
    let handler: ((signal: NodeJS.Signals) => void) | undefined;
    const abort = watchForAbort({ on: (_signal, h) => (handler = h), off: () => undefined });
    const summary: AuditFixSummary = { journal: path, status: "finished", rewritten: journal.rewritten ?? [], removed: [], kept: [], untouched: [], capped: false, tokens: 0 };
    const text: string[] = [];
    let asked = 0;
    const openPr = async (): Promise<string[]> => {
      asked += 1;
      handler?.("SIGTERM");
      if (when === "opened") return ["https://example.test/pr/1"];
      throw new PrNotOpened("git push failed", "Nothing was pushed.");
    };
    const code = await auditCommand({
      config,
      repo,
      log,
      opts: { repo: "audit-vitest", limit: "0", deep: false, pr: true, minSavingsMs: "0", ...over },
      audit: async () => empty,
      fix: async () => (when === "before" && handler?.("SIGTERM"), summary),
      removal: async () => {
        if (when === "before") handler?.("SIGTERM");
        return { status: "opened", removed: [], repair: [], kept: [], urls: await openPrFromJournal({ config, repo, journal, log, abort, openPr }) };
      },
      openPr,
      abort,
      out: (t) => text.push(t),
      err: (t) => text.push(t),
    });
    return { code, asked, text: text.join(""), later: `Open the draft PR later without running again:\n  covergen pr --from ${path}\n` };
  }

  for (const [name, over] of [["audit --pr", {}], ["audit --fix --pr", { fix: true }]] as const) {
    it(`${name}: opens nothing when it lands before, says how to, and exits by the signal`, async () => {
      const r = await command(over, "before");
      expect(r).toMatchObject({ code: 143, asked: 0 });
      expect(r.text).toContain(`stopped by SIGTERM. Nothing was pushed, and no pull request was opened.\n${r.later}`);
    });

    it(`${name}: exits by the signal when git fails after it`, async () => {
      const r = await command(over, "failing");
      expect(r).toMatchObject({ code: 143, asked: 1 });
      expect(r.text).toContain(`git push failed. Nothing was pushed.\n${r.later}`);
    });

    it(`${name}: exits by the signal when the PR did open`, async () => {
      const r = await command(over, "opened");
      expect(r).toMatchObject({ code: 143, asked: 1 });
      expect(r.text).toContain("https://example.test/pr/1");
      expect(r.text).not.toContain("Open the draft PR later");
    });
  }
});

describe("audit --pr on the journal path", () => {
  const redundant: AuditedCase = {
    spec: SPEC,
    case: "leaves its arguments alone",
    line: 19,
    verdict: "redundant",
    flags: ["weak_dynamic", "redundant"],
    caught: 0,
    planted: 2,
    coveredLines: 2,
    uniqueLines: 0,
    durationMs: 300,
    covered: ["src/rates.ts:2", "src/rates.ts:3"],
  };
  const report: AuditReport = {
    startedAt: "2026-12-11T00:00:00.000Z",
    endedAt: "2026-12-11T00:00:01.000Z",
    durationMs: 1000,
    deep: false,
    totals: { cases: 1, keeps: 0, weakStatic: 0, weakDynamic: 1, redundant: 1, planted: 2, caught: 0, wastedMs: 300 },
    repos: [{ repo: "audit-vitest", runner: "vitest", granularity: "case", specs: 1, suiteLines: 2, auditedCases: [redundant], slowestSpecs: [] }],
  };
  /** Every suite run covers the same lines and every planted bug survives, so the cut is proven. */
  const runner = (dir: string): Runner => ({
    name: "vitest",
    preflight: async () => undefined,
    run: async (_repo, opts) => {
      if (!opts.coverage) return { ok: true, exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
      await mkdir(join(dir, "coverage"), { recursive: true });
      const lcov = join(dir, "coverage", "lcov.info");
      await writeFile(lcov, "SF:src/rates.ts\nDA:2,1\nDA:3,1\nend_of_record\n", "utf8");
      return { ok: true, exitCode: 0, stdout: "", stderr: "", durationMs: 1, lcovPath: lcov };
    },
    specPathFor: (_repo, rel) => rel,
  });

  it("writes its journal before it opens anything, so a failed push leaves one pr --from finishes", async () => {
    const repo = await checkout();
    const calls: string[][] = [];
    await expect(
      runRemoval({
        config,
        repo,
        log,
        report,
        minSavingsMs: 0,
        runner: runner(repo.cwd),
        exec: fakeExec(calls),
        now: new Date("2026-12-11T00:00:00.000Z"),
        openPr: async () => {
          throw new Error("git push failed");
        },
      }),
    ).rejects.toThrow(/git push failed/);

    const dir = join(stateDirFor(config, repo), "runs");
    const files = (await readdir(dir)).filter((f) => f.endsWith(".json"));
    expect(files).toHaveLength(1);
    const journal = await readJournal(join(dir, files[0] as string));
    expect(journal).toMatchObject({ kind: "audit", status: "finished", baseSha: "a".repeat(40) });
    expect(journal.removed?.[0]).toMatchObject({ case: "leaves its arguments alone", coverage: "superset", flags: ["weak_dynamic", "redundant"], coveredLines: 2 });
    // The cut took the file's only case, so the file is deleted and recorded null.
    expect(journal.specHashes).toEqual({ [SPEC]: null });
    expect(existsSync(join(repo.cwd, SPEC))).toBe(false);

    const titles: string[] = [];
    const urls = await openPrFromJournal({
      config,
      repo,
      journal,
      log,
      openPr: async (a) => {
        titles.push(a.title);
        return ["https://github.com/example/repo/pull/10"];
      },
    });
    expect(urls).toEqual(["https://github.com/example/repo/pull/10"]);
    expect(titles).toEqual(["covergen audit: 1 test removed in audit-vitest"]);
  });
});
