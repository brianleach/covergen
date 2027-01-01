/**
 * The gaps PR: built from the journal alone, and opened through the one
 * function `pr --from` and `audit --gaps --fix --pr` share, with a fake command
 * executor standing in for git and gh. No model, no push, no gh.
 */

import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { watchForAbort, type SignalSource } from "./abort.js";
import { auditCommand, EXIT_NONE_ACCEPTED, EXIT_OK, type AuditOpts } from "./cli.js";
import { findRepo, loadConfig, stateDirFor } from "./config.js";
import type { Gap, GapsReport } from "./gaps.js";
import type { GapsFixSummary } from "./gaps-fix.js";
import { gapsFixBody, journalPath, journalTitle, newJournal, readJournal, sourceFileHash, unopened, writeJournal, type AddedEntry, type RunJournal } from "./journal.js";
import { createLogger } from "./logger.js";
import { openDraftPrs, type CmdExec } from "./pr.js";
import { openPrFromJournal } from "./sweep.js";
import type { RepoConfig } from "./types.js";

const log = createLogger({ level: "silent" });
const FIXTURES = resolve(import.meta.dirname, "..", "fixtures");
const config = loadConfig(join(FIXTURES, "covergen.fixtures.yaml"));
const SPEC = "src/parking.test.ts";
const PERMIT_SPEC = "src/permit.test.ts";
const RECEIPT_SPEC = "src/receipt.test.ts";

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

async function checkout(): Promise<RepoConfig> {
  const dir = await mkdtemp(join(tmpdir(), "covergen-gaps-pr-"));
  dirs.push(dir);
  await cp(join(FIXTURES, "audit-gaps"), dir, { recursive: true });
  return { ...findRepo(config, "audit-gaps"), root: dir, cwd: dir };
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

const entry = (over: Partial<AddedEntry> & Pick<AddedEntry, "status" | "bug">): AddedEntry => ({ spec: SPEC, fingerprint: "f", attempts: 1, ...over });

const ADDED_PARKING = entry({ status: "added", bug: "src/parking.ts#m5-numeric", case: "stops a fee of exactly 21", passes: 3, source: "src/parking.ts", line: 5, edit: "numeric: 20 to 21", lines: 3 });
const ADDED_PERMIT = entry({ status: "added", bug: "src/permit.ts#m3-numeric", spec: PERMIT_SPEC, case: "expires on day 31", attempts: 2, passes: 3, source: "src/permit.ts", line: 3, edit: "numeric: 30 to 31", lines: 4 });

/**
 * The journal an audit --gaps --fix run leaves, written by hand: a case appended
 * to two specs, one bug an added test already catches, one refused, one not
 * tried, and one the run never reached. The third spec was read and left alone.
 */
async function fixedRun(repo: RepoConfig, over: Partial<RunJournal> = {}): Promise<RunJournal> {
  for (const [spec, name] of [
    [SPEC, ADDED_PARKING.case],
    [PERMIT_SPEC, ADDED_PERMIT.case],
  ] as const) {
    const text = await readFile(join(repo.cwd, spec), "utf8");
    await writeFile(join(repo.cwd, spec), `${text}\nit("${name}", () => {\n  expect(1).toBe(1);\n});\n`, "utf8");
  }
  const hash = async (spec: string): Promise<string> => (await sourceFileHash(repo.cwd, spec)) as string;
  return {
    ...newJournal(repo.name, "20261230T000000Z-gapspr"),
    kind: "gaps",
    status: "finished",
    baseSha: "b".repeat(40),
    tokens: 4_321,
    gapsListed: 6,
    suiteLines: { before: 14, after: 14 },
    added: [
      ADDED_PARKING,
      entry({ status: "caught", bug: "src/parking.ts#m5-relational", case: ADDED_PARKING.case, attempts: 0, source: "src/parking.ts", line: 5, edit: "relational: > to >=" }),
      ADDED_PERMIT,
      entry({ status: "refused", bug: "src/receipt.ts#m2-numeric", spec: RECEIPT_SPEC, attempts: 3, verdict: "bug_missed", reason: "the test still passed with the bug planted (line 2, numeric: 1 to 2)\nsecond line never shown", source: "src/receipt.ts", line: 2, edit: "numeric: 1 to 2" }),
      entry({ status: "not_tried", bug: "src/receipt.ts#m4-return", spec: RECEIPT_SPEC, attempts: 0, reason: "the source moved since the report, so the bug could not be planted again; run --gaps again", source: "src/receipt.ts", line: 4, edit: "return: value replaced with undefined" }),
    ],
    specHashKind: "raw",
    specHashes: { [SPEC]: await hash(SPEC), [PERMIT_SPEC]: await hash(PERMIT_SPEC), [RECEIPT_SPEC]: await hash(RECEIPT_SPEC) },
    ...over,
  };
}

describe("a --changed-since run's journal", () => {
  it.each(["gaps", "unit"] as const)("opens no pull request from its %s half", async (kind) => {
    const repo = await checkout();
    const journal: RunJournal = { ...(await fixedRun(repo)), kind, changedSince: "main" };
    let opened = 0;
    const open = openPrFromJournal({ config, repo, journal, log, openPr: async () => ((opened += 1), ["url"]) });
    await expect(open).rejects.toThrow("is from an audit --gaps --changed-since --fix run, which opens no pull request yet");
    expect(opened).toBe(0);
  });
});

describe("gapsFixBody", () => {
  it("says, from the journal alone, what was missed, what each added test catches, what coverage did and what is still missed", async () => {
    const journal = await fixedRun(await checkout());
    const body = gapsFixBody(journal).split("\n");

    expect(journalTitle(journal)).toBe("covergen audit: 2 tests added for bugs the suite missed in audit-gaps");
    expect(body[0]).toBe("# covergen audit: 2 tests added for bugs the suite missed in audit-gaps");
    expect(body[2]).toBe(
      "The whole suite passed with 6 planted bugs on lines its tests already run. With the tests here it fails on 3 of them: 2 tests added, each written for one bug, and 1 more bug caught by one of those tests. 4,321 tokens spent.",
    );
    expect(body).toContain("From the run journal `20261230T000000Z-gapspr`, a run that ended finished.");
    // The order the reader needs: the tests, then coverage, then what is left, then the caveat.
    const at = (line: string): number => body.indexOf(line);
    const order = [
      "## Tests added",
      "| src/parking.test.ts | stops a fee of exactly 21 | src/parking.ts:5 | numeric: 20 to 21 | 3 of 3 |",
      "| src/permit.test.ts | expires on day 31 | src/permit.ts:3 | numeric: 30 to 31 | 3 of 3 |",
      '- src/parking.ts:5 relational: > to >=: caught by "stops a fee of exactly 21" in src/parking.test.ts',
      "## Line coverage",
      "Line coverage is unchanged: the suite covered 14 source lines before and covers the same ones now. Every bug here sits on a line a test already ran, which is why a coverage number could not show it.",
      "## Still missed",
      "Asked about, and no reply was kept:",
      "- src/receipt.ts:2 numeric: 1 to 2: bug_missed: the test still passed with the bug planted (line 2, numeric: 1 to 2), after 3 replies",
      "Not asked about:",
      "- src/receipt.ts:4 return: value replaced with undefined: the source moved since the report, so the bug could not be planted again; run --gaps again",
      "1 bug had no decision when the run ended.",
      "## How it was checked",
      "Some planted bugs change nothing a test could see, so a bug still listed above is a place to look, not a failure.",
      "The tests were written by a model and kept only by that gate. A human reviews them like any code.",
    ].map(at);
    expect(order.every((n) => n > 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(body.join("\n")).not.toContain("second line never shown");
    expect(body.join("\n")).not.toContain("\u2014");
  });

  it("says by how much line coverage rose, and that nothing is still missed when nothing is", async () => {
    const journal = await fixedRun(await checkout(), { gapsListed: 1, added: [ADDED_PARKING], suiteLines: { before: 14, after: 15 } });
    const body = gapsFixBody(journal);
    expect(body).toContain("The whole suite passed with 1 planted bug on lines its tests already run. With the test here it fails on 1 of it: 1 test added, each written for one bug. 4,321 tokens spent.");
    expect(body).toContain("Line coverage rose by 1 line: the suite covered 14 source lines before and covers 15 with these tests.");
    expect(body).not.toContain("Line coverage is unchanged");
    expect(body).toContain("None. Every bug the suite missed is caught now.");
    expect(body).not.toContain("Asked about");
    expect(body).not.toContain("had no decision");
  });

  /** Four bugs: one test that catches two of them, one in a second spec, and one bug refused in a third. */
  const fourBugs = (over: Partial<RunJournal> = {}): RunJournal => ({
    ...newJournal("audit-gaps", "20261230T000000Z-four"),
    kind: "gaps",
    status: "finished",
    tokens: 900,
    gapsListed: 4,
    suiteLines: { before: 14, after: 15 },
    added: [
      entry({ status: "added", bug: "src/a.ts#1", spec: "src/a.test.ts", case: "a one", passes: 3, source: "src/a.ts", line: 1, edit: "numeric: 1 to 2" }),
      entry({ status: "caught", bug: "src/a.ts#2", spec: "src/a.test.ts", case: "a one", attempts: 0, source: "src/a.ts", line: 2, edit: "numeric: 2 to 3" }),
      entry({ status: "added", bug: "src/b.ts#1", spec: "src/b.test.ts", case: "b one", passes: 3, source: "src/b.ts", line: 3, edit: "numeric: 3 to 4" }),
      entry({ status: "refused", bug: "src/c.ts#1", spec: "src/c.test.ts", verdict: "bug_missed", reason: "still passed", source: "src/c.ts", line: 4, edit: "numeric: 4 to 5" }),
    ],
    ...over,
  });

  const STILL_MISSED_AND_CHECKED = [
    "## Still missed",
    "",
    "Asked about, and no reply was kept:",
    "",
    "- src/c.ts:4 numeric: 4 to 5: bug_missed: still passed, after 1 reply",
    "",
    "## How it was checked",
    "",
    "A test was kept only when it added exactly one case and nothing outside it, passed k times in a row alone on the code as it is, failed with its bug planted, left every case the file already had running as before, and left the whole suite green and covering every line it covered. A bug is one small edit to one line, planted and then put back.",
    "",
    "Some planted bugs change nothing a test could see, so a bug still listed above is a place to look, not a failure.",
    "",
    "The tests were written by a model and kept only by that gate. A human reviews them like any code.",
    "",
    "Nothing was regenerated for this PR; the files are the ones the run left, checked against the hashes it recorded.",
  ];

  it("gives the whole body of a run no part of which is open yet", () => {
    expect(gapsFixBody(fourBugs())).toBe(
      [
        "# covergen audit: 2 tests added for bugs the suite missed in audit-gaps",
        "",
        "The whole suite passed with 4 planted bugs on lines its tests already run. With the tests here it fails on 3 of them: 2 tests added, each written for one bug, and 1 more bug caught by one of those tests. 900 tokens spent.",
        "",
        "From the run journal `20261230T000000Z-four`, a run that ended finished.",
        "",
        "## Tests added",
        "",
        "| spec | test | source line | the edit it catches | passes |",
        "| --- | --- | --- | --- | --- |",
        "| src/a.test.ts | a one | src/a.ts:1 | numeric: 1 to 2 | 3 of 3 |",
        "| src/b.test.ts | b one | src/b.ts:3 | numeric: 3 to 4 | 3 of 3 |",
        "",
        "Bugs one of those tests already fails on, so nothing was written for them:",
        "",
        '- src/a.ts:2 numeric: 2 to 3: caught by "a one" in src/a.test.ts',
        "",
        "## Line coverage",
        "",
        "Line coverage rose by 1 line: the suite covered 14 source lines before and covers 15 with these tests. No test here had to cover a new line to be kept.",
        "",
        ...STILL_MISSED_AND_CHECKED,
      ].join("\n"),
    );
  });

  it("counts the bugs of a spec an earlier part opened as decided, and lists only the tests left to open", () => {
    expect(gapsFixBody(fourBugs({ opened: ["src/a.test.ts"] }))).toBe(
      [
        "# covergen audit: 1 test added for bugs the suite missed in audit-gaps",
        "",
        "The whole suite passed with 4 planted bugs on lines its tests already run. With every test the run added it fails on 3 of them: 2 tests added, each written for one bug, and 1 more bug caught by one of those tests. 900 tokens spent.",
        "",
        "Already opened in an earlier part of this run, so not listed here: `src/a.test.ts`.",
        "",
        "From the run journal `20261230T000000Z-four`, a run that ended finished.",
        "",
        "## Tests added",
        "",
        "| spec | test | source line | the edit it catches | passes |",
        "| --- | --- | --- | --- | --- |",
        "| src/b.test.ts | b one | src/b.ts:3 | numeric: 3 to 4 | 3 of 3 |",
        "",
        "## Line coverage",
        "",
        "Line coverage rose by 1 line: the suite covered 14 source lines before and covers 15 with every test the run added. No test here had to cover a new line to be kept.",
        "",
        ...STILL_MISSED_AND_CHECKED,
      ].join("\n"),
    );
  });

  it("names a bug by its id, and says coverage was not recorded, for a journal written before those fields", async () => {
    const old = entry({ status: "added", bug: "src/parking.ts#m5-numeric", case: "a | b", passes: 3 });
    const journal = await fixedRun(await checkout(), { added: [old], gapsListed: undefined, suiteLines: undefined });
    const body = gapsFixBody(journal);
    // A pipe in a case name is escaped, so the table keeps its columns.
    expect(body).toContain("| src/parking.test.ts | a \\| b | src/parking.ts#m5-numeric |  | 3 of 3 |");
    expect(body).toContain("The whole suite passed with 1 planted bug");
    expect(body).toContain("The journal did not record line coverage.");
  });
});

describe("pr --from a gaps journal", () => {
  it("commits only the specs the run added a case to, under the journal's title and body", async () => {
    const repo = await checkout();
    const journal = await fixedRun(repo);
    const calls: string[][] = [];
    const urls = await openPrFromJournal({ config, repo, journal, log, openPr: (a) => openDraftPrs({ ...a, exec: fakeExec(calls) }) });
    expect(urls).toEqual(["https://github.com/example/repo/pull/9"]);
    const add = calls.find((c) => c[0] === "git" && c[1] === "add") ?? [];
    expect(add.filter((a) => a.endsWith(".ts"))).toEqual([SPEC, PERMIT_SPEC]);
    expect(calls.flat().some((a) => a.includes("receipt"))).toBe(false);
    const gh = calls.find((c) => c[0] === "gh") ?? [];
    expect(gh).toContain("--draft");
    expect(gh[gh.indexOf("--title") + 1]).toBe("covergen audit: 2 tests added for bugs the suite missed in audit-gaps");
    // The branch is cut from the commit the tests were proven on.
    expect(calls.some((c) => c.includes("b".repeat(40)))).toBe(true);
  });

  it("opens nothing from a journal with no added test, and says so", async () => {
    const repo = await checkout();
    const journal = await fixedRun(repo);
    const none = { ...journal, added: journal.added?.filter((e) => e.status !== "added") };
    const calls: string[][] = [];
    await expect(openPrFromJournal({ config, repo, journal: none, log, openPr: (a) => openDraftPrs({ ...a, exec: fakeExec(calls) }) })).rejects.toThrow(
      `journal ${journal.id} added no test, so there is nothing to open a PR with.`,
    );
    expect(calls).toEqual([]);
  });

  it("refuses a spec changed since the run wrote it, or gone, and opens nothing", async () => {
    const repo = await checkout();
    const journal = await fixedRun(repo);
    await writeFile(join(repo.cwd, SPEC), `${await readFile(join(repo.cwd, SPEC), "utf8")}\n`, "utf8");
    await rm(join(repo.cwd, PERMIT_SPEC));
    const calls: string[][] = [];
    await expect(openPrFromJournal({ config, repo, journal, log, openPr: (a) => openDraftPrs({ ...a, exec: fakeExec(calls) }) })).rejects.toThrow(
      `refusing to open a PR from journal ${journal.id}: ${SPEC} has changed since the run wrote it, ${PERMIT_SPEC} is gone from the checkout. These tests were proven as the run left them, so put the files back or run the audit again.`,
    );
    expect(calls).toEqual([]);
  });

  it("does not hold a spec the run only read against the PR", async () => {
    const repo = await checkout();
    const journal = await fixedRun(repo);
    await writeFile(join(repo.cwd, RECEIPT_SPEC), "edited by hand\n", "utf8");
    const calls: string[][] = [];
    await expect(openPrFromJournal({ config, repo, journal, log, openPr: (a) => openDraftPrs({ ...a, exec: fakeExec(calls) }) })).resolves.toHaveLength(1);
  });

  it("splits at the size ceiling, counting a spec as the lines added to it", async () => {
    const repo = await checkout();
    const journal = await fixedRun(repo);
    const asked: Parameters<typeof openDraftPrs>[0][] = [];
    const record = async (a: Parameters<typeof openDraftPrs>[0]): Promise<string[]> => {
      asked.push(a);
      return ["u"];
    };
    await openPrFromJournal({ config, repo, journal, log, prMaxLines: 7, openPr: record });
    expect(asked[0]).toMatchObject({ maxLines: 7, sizes: [{ path: SPEC, lines: 3 }, { path: PERMIT_SPEC, lines: 4 }] });

    // Under the real PR step: 3 + 4 lines fit a ceiling of 7 in one PR, and a ceiling of 6 opens two.
    for (const [ceiling, prs] of [[7, 1], [6, 2]] as const) {
      const calls: string[][] = [];
      const urls = await openPrFromJournal({ config, repo, journal, log, prMaxLines: ceiling, openPr: (a) => openDraftPrs({ ...a, exec: fakeExec(calls) }) });
      expect(urls, `ceiling ${ceiling}`).toHaveLength(prs);
      expect(calls.filter((c) => c[0] === "gh" && c.includes("create")), `ceiling ${ceiling}`).toHaveLength(prs);
    }

    // A journal that recorded no line count for a case measures the whole file.
    const whole = (await readFile(join(repo.cwd, SPEC), "utf8")).replace(/\n$/, "").split("\n").length;
    const uncounted = { ...journal, added: journal.added?.map((e) => (e === ADDED_PARKING ? { ...e, lines: undefined } : e)) };
    await openPrFromJournal({ config, repo, journal: uncounted, log, openPr: record });
    expect(asked.at(-1)?.sizes).toEqual([{ path: SPEC, lines: whole }, { path: PERMIT_SPEC, lines: 4 }]);
  });

  it("leaves a spec an earlier part already opened out of the rest", async () => {
    const journal = await fixedRun(await checkout());
    const rest = unopened({ ...journal, opened: [SPEC] });
    expect(rest.added?.map((e) => e.spec)).toEqual([PERMIT_SPEC, RECEIPT_SPEC, RECEIPT_SPEC]);
    expect(journalTitle(rest)).toBe("covergen audit: 1 test added for bugs the suite missed in audit-gaps");
  });

  it("opens the part that failed on a second try, with the bugs of the opened part still counted", async () => {
    const repo = await checkout();
    const journal = await fixedRun(repo, { gapsListed: 5 });
    const path = journalPath(stateDirFor(config, repo), journal.id);
    await writeJournal(path, journal);
    const fake = fakeExec([]);
    let prs = 0;
    const secondFails: CmdExec = async (command, args, ...rest) => {
      if (command === "gh" && args.includes("create") && (prs += 1) === 2) return { stdout: "", stderr: "HTTP 502", exitCode: 1 };
      return fake(command, args, ...rest);
    };
    await expect(openPrFromJournal({ config, repo, journal, log, prMaxLines: 6, openPr: (a) => openDraftPrs({ ...a, exec: secondFails }) })).rejects.toThrow("Opened before that");

    const left = await readJournal(path);
    expect(left.opened).toEqual([SPEC]);
    const calls: string[][] = [];
    const works = fakeExec(calls);
    let body = "";
    const readsBody: CmdExec = async (command, args, ...rest) => {
      if (command === "gh") body = await readFile(args[args.indexOf("--body-file") + 1] ?? "", "utf8");
      return works(command, args, ...rest);
    };
    await openPrFromJournal({ config, repo, journal: left, log, prMaxLines: 6, openPr: (a) => openDraftPrs({ ...a, exec: readsBody }) });
    const add = calls.find((c) => c[0] === "git" && c[1] === "add") ?? [];
    expect(add.filter((a) => a.endsWith(".ts"))).toEqual([PERMIT_SPEC]);
    expect(body).toContain("passed with 5 planted bugs on lines its tests already run. With every test the run added it fails on 3 of them: 2 tests added");
    expect(body).toContain(`so not listed here: \`${SPEC}\`.`);
    expect(body).not.toContain("had no decision");
  });
});

describe("audit --gaps --fix --pr", () => {
  const opts = (over: Partial<AuditOpts> = {}): AuditOpts => ({ repo: "audit-gaps", limit: "0", deep: false, pr: true, minSavingsMs: "0", gaps: true, fix: true, ...over });
  const GAP: Gap = { id: "src/parking.ts#m5-numeric", path: "src/parking.ts", line: 5, description: "numeric: 20 to 21", text: "if (fee > 20) return 20;", fingerprint: "f" };
  const report: GapsReport = {
    startedAt: "2026-12-30T00:00:00.000Z",
    endedAt: "2026-12-30T00:00:01.000Z",
    durationMs: 1000,
    repo: "audit-gaps",
    runner: "vitest",
    coverage: { covered: 14, total: 14, pct: 100, files: 3 },
    files: 3,
    filesSkipped: 0,
    planted: 20,
    caught: 19,
    notCompiled: 0,
    untried: 0,
    unusable: [],
    notes: [],
    gaps: [GAP],
  };

  /** Stands in for `process`, so no test installs a real handler. */
  function fakeSignals(): { source: SignalSource; fire: (signal: NodeJS.Signals) => void } {
    const handlers = new Map<NodeJS.Signals, (signal: NodeJS.Signals) => void>();
    return {
      source: { on: (s, h) => handlers.set(s, h), off: (s) => handlers.delete(s) },
      fire: (signal) => handlers.get(signal)?.(signal),
    };
  }

  interface Asked {
    files: string[];
    title: string;
    body: string;
  }

  /** A checkout with a finished run's journal on disk, and the summary that run returned. */
  async function ran(over: Partial<RunJournal> = {}, summary: Partial<GapsFixSummary> = {}) {
    const repo = await checkout();
    const journal = await fixedRun(repo, over);
    const path = journalPath(stateDirFor(config, repo), journal.id);
    await writeJournal(path, journal);
    const added = (journal.added ?? []).filter((e) => e.status === "added");
    const fixed: GapsFixSummary = {
      journal: path,
      outcomes: added.map((e) => ({ gap: GAP, status: "added", spec: e.spec, case: e.case })),
      written: [...new Set(added.map((e) => e.spec))],
      asked: 1,
      calls: 1,
      undecided: 0,
      capped: false,
      tokens: journal.tokens,
      ...summary,
    };
    return { repo, path, fixed };
  }

  async function command(run: Awaited<ReturnType<typeof ran>>, over: Partial<AuditOpts> = {}, during: () => void = () => undefined, signals = fakeSignals()) {
    const out: string[] = [];
    const err: string[] = [];
    const asked: Asked[] = [];
    const code = await auditCommand({
      config,
      repo: run.repo,
      log,
      opts: opts(over),
      gaps: async () => report,
      gapsFix: async () => {
        during();
        return run.fixed;
      },
      openPr: async (a) => {
        asked.push({ files: a.files, title: a.title, body: a.body });
        return ["https://github.com/example/repo/pull/9"];
      },
      out: (t) => out.push(t),
      err: (t) => err.push(t),
      abort: watchForAbort(signals.source),
    });
    return { code, out: out.join(""), err: err.join(""), asked };
  }

  it("opens the same PR from the run's journal that pr --from opens from it", async () => {
    const run = await ran();
    const viaFlag = await command(run);
    expect(viaFlag.code).toBe(EXIT_OK);
    expect(viaFlag.out.endsWith("Gaps PR: https://github.com/example/repo/pull/9\n")).toBe(true);

    const viaFrom: Asked[] = [];
    await openPrFromJournal({
      config,
      repo: run.repo,
      journal: await readJournal(run.path),
      log,
      openPr: async (a) => {
        viaFrom.push({ files: a.files, title: a.title, body: a.body });
        return ["u"];
      },
    });
    expect(viaFlag.asked).toEqual(viaFrom);
    expect(viaFlag.asked).toHaveLength(1);
    expect(viaFlag.asked[0]?.files).toEqual([SPEC, PERMIT_SPEC]);
    expect(viaFlag.asked[0]?.body).toBe(gapsFixBody(await readJournal(run.path)));
  });

  it("opens the PR after --resume finishes a gaps run too", async () => {
    const run = await ran();
    const resumed = await command(run, { gaps: false, fix: false, resume: run.path });
    expect(resumed.code).toBe(EXIT_OK);
    expect(resumed.asked).toHaveLength(1);
  });

  it("opens nothing when the run added no test, and says so", async () => {
    const run = await ran({ added: [] });
    const none = await command(run);
    expect(none.code).toBe(EXIT_NONE_ACCEPTED);
    expect(none.asked).toEqual([]);
    expect(none.out.endsWith("No pull request opened: the run added no test.\n")).toBe(true);
    // Without --pr nobody asked for one, so nothing is said about one.
    expect((await command(run, { pr: false })).out).not.toContain("pull request");
  });

  it("opens nothing for a run a signal stopped, and says how to finish it", async () => {
    const run = await ran({}, { undecided: 1, aborted: "SIGTERM" });
    const signals = fakeSignals();
    const stopped = await command(run, {}, () => signals.fire("SIGTERM"), signals);
    // With --pr the exit code says which signal it was, as audit --fix --pr does.
    expect(stopped.code).toBe(143);
    expect(stopped.asked).toEqual([]);
    expect(stopped.out.endsWith(`Finish the run with: covergen audit --repo audit-gaps --resume ${run.path}\n`)).toBe(true);
  });

  it("opens the PR for a run a ceiling stopped, and says the bugs left need a new listing", async () => {
    const run = await ran({}, { undecided: 2, capped: true });
    const capped = await command(run);
    expect(capped.code).toBe(EXIT_OK);
    expect(capped.asked).toHaveLength(1);
    expect(capped.out.endsWith("Gaps PR: https://github.com/example/repo/pull/9\n2 bugs had no decision. List what is left once the PR is merged: covergen audit --repo audit-gaps --gaps --fix\n")).toBe(true);
    // The run's journal cannot be resumed once its tests are on a branch, so that command is not offered.
    expect(capped.out).not.toContain("Finish the run with");
    // Without --pr it still is.
    expect((await command(run, { pr: false })).out.endsWith(`Finish the run with: covergen audit --repo audit-gaps --resume ${run.path}\n`)).toBe(true);
  });

  it("refuses --gaps --pr without --fix before anything runs", async () => {
    const run = await ran();
    const never = (): void => {
      throw new Error("nothing may run");
    };
    await expect(command(run, { fix: false }, never)).rejects.toThrow("--gaps --pr needs --fix: --gaps alone only lists the bugs, so there is no test to open a pull request with.");
  });
});
