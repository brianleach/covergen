/**
 * The pull request of an `audit --gaps --changed-since --fix` run: into the
 * branch the run was on, from one journal, with nothing of that branch
 * published. Git is real, with a bare repository as origin. gh is a stand-in and
 * the two halves of the run are too, so no model and no runner is needed.
 */

import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Stopped, watchForAbort, type SignalSource } from "./abort.js";
import { auditCommand, EXIT_ERROR, EXIT_NONE_ACCEPTED, EXIT_OK, type AuditOpts } from "./cli.js";
import { branchBase } from "./branch-base.js";
import { findRepo, loadConfig, stateDirFor } from "./config.js";
import type { Gap, GapsReport, UncoveredLine } from "./gaps.js";
import { GapsFixRefused, type GapsFixArgs, type GapsFixSummary } from "./gaps-fix.js";
import { changedFixBody, journalPath, journalTitle, newJournal, readJournal, sourceFileHash, writeJournal, type RunJournal } from "./journal.js";
import { createLogger } from "./logger.js";
import { openDraftPrs, runCmd, type CmdExec } from "./pr.js";
import { openPrFromJournal } from "./sweep.js";
import type { RepoConfig } from "./types.js";
import type { UncoveredFixSummary } from "./uncovered-fix.js";

const log = createLogger({ level: "silent" });
const config = loadConfig(join(resolve(import.meta.dirname, "..", "fixtures"), "covergen.fixtures.yaml"));
const BRANCH = "weekend-fee";
const SPEC = "src/rental.test.ts";
const NEW_SPEC = "src/voucher.test.ts";
const URL = "https://github.com/example/repo/pull/9";

const dirs: string[] = [];
afterAll(async () => {
  for (const dir of dirs) await rm(dir, { recursive: true, force: true });
});

interface Checkout {
  repo: RepoConfig;
  git: (...args: string[]) => string;
  /** What the remote holds, asked of the bare repository itself. */
  remote: (...args: string[]) => string;
  remoteBranches: () => string[];
  asked: { base: string; title: string; body: string }[];
  exec: CmdExec;
}

/** A branch off main with one commit, pushed unless told not to. */
async function checkout({ push = true } = {}): Promise<Checkout> {
  const dir = await mkdtemp(join(tmpdir(), "covergen-changed-pr-"));
  dirs.push(dir);
  const root = join(dir, "repo");
  const bare = join(dir, "origin.git");
  mkdirSync(join(root, "src"), { recursive: true });
  const at = (cwd: string) => (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const git = at(root);
  at(dir)("init", "--quiet", "--bare", "--initial-branch=main", bare);
  git("init", "--quiet", "--initial-branch=main");
  for (const [key, value] of [["user.name", "test"], ["user.email", "test@example.invalid"], ["commit.gpgsign", "false"], ["push.negotiate", "false"]] as const) git("config", key, value);
  git("remote", "add", "origin", bare);
  await writeFile(join(root, ".gitignore"), ".covergen/\n");
  await writeFile(join(root, "src/rental.ts"), "export const fee = 1;\n");
  await writeFile(join(root, SPEC), "// the spec main has\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "main");
  git("push", "--quiet", "origin", "main");
  git("checkout", "--quiet", "-b", BRANCH);
  await writeFile(join(root, "src/rental.ts"), "export const fee = 2;\n");
  await writeFile(join(root, "src/voucher.ts"), "export const voucher = 1;\n");
  git("add", ".");
  git("commit", "--quiet", "-m", "the change");
  if (push) git("push", "--quiet", "origin", BRANCH);
  const asked: Checkout["asked"] = [];
  const exec: CmdExec = async (command, args, cwd, cut) => {
    if (command !== "gh") return runCmd(command, args, cwd, cut);
    const of = (flag: string): string => args[args.indexOf(flag) + 1] ?? "";
    if (args[1] === "create") asked.push({ base: of("--base"), title: of("--title"), body: await readFile(of("--body-file"), "utf8") });
    return { stdout: `${URL}\n`, stderr: "", exitCode: 0 };
  };
  const remote = at(bare);
  return { repo: { ...findRepo(config, "audit-gaps"), root, cwd: root }, git, remote, remoteBranches: () => remote("for-each-ref", "--format=%(refname:short)").trim().split("\n"), asked, exec };
}

const LINES: UncoveredLine[] = [
  { path: "src/rental.ts", line: 7, text: "a" },
  { path: "src/rental.ts", line: 8, text: "b" },
  { path: "src/voucher.ts", line: 2, text: "c" },
  { path: "src/voucher.ts", line: 9, text: "d" },
];
const GAP: Gap = { id: "src/rental.ts#m4", path: "src/rental.ts", line: 4, description: "numeric: 20 to 21", text: "x", fingerprint: "f" };

const append = async (repo: RepoConfig, spec: string, text: string): Promise<void> => {
  const was = await readFile(join(repo.cwd, spec), "utf8").catch(() => "");
  await writeFile(join(repo.cwd, spec), `${was}${text}\n`);
};
const hashes = async (repo: RepoConfig, ...specs: string[]): Promise<Record<string, string>> =>
  Object.fromEntries(await Promise.all(specs.map(async (spec) => [spec, (await sourceFileHash(repo.cwd, spec)) as string])));

/** The first half: a test in each spec, three of the four lines run. */
async function firstHalf(at: Checkout, over: Partial<RunJournal> = {}): Promise<{ path: string; journal: RunJournal }> {
  const { repo, git } = at;
  await append(repo, SPEC, "// runs 7 and 8");
  await append(repo, NEW_SPEC, "// runs 2");
  const journal: RunJournal = {
    ...newJournal(repo.name, "20270102T000000Z-lines"),
    status: "finished",
    changedSince: "main",
    branch: BRANCH,
    baseSha: git("rev-parse", "HEAD").trim(),
    tokens: 1_000,
    gapsListed: 1,
    accepted: [
      { spec: SPEC, hash: "a", source: "src/rental.ts", symbol: "weekendFee", newlyCovered: 3, lines: 4, changedLines: [7, 8] },
      { spec: NEW_SPEC, hash: "b", source: "src/voucher.ts", newlyCovered: 1, lines: 6, changedLines: [2] },
    ],
    lineOutcomes: LINES.map(({ path, line }) => (line === 9 ? { path, line, status: "refused", reason: "said `no` | to @someone\nand more" } : { path, line, status: "covered" })),
    specHashKind: "raw",
    specHashes: await hashes(repo, SPEC, NEW_SPEC),
    ...over,
  };
  const path = journalPath(stateDirFor(config, repo), journal.id);
  await writeJournal(path, journal);
  return { path, journal };
}

/** The second half on top of it: a case for the missed bug, in a spec the first half wrote too. */
async function secondHalf(at: Checkout, first: { path: string; journal: RunJournal }, over: Partial<RunJournal> = {}): Promise<{ path: string; journal: RunJournal }> {
  const { repo } = at;
  const adds = over.added === undefined;
  if (adds) await append(repo, SPEC, "// catches 21");
  const { accepted, lineOutcomes, baseSha, branch, changedSince } = first.journal;
  const journal: RunJournal = {
    ...newJournal(repo.name, "20270102T000000Z-bugs"),
    kind: "gaps",
    status: "finished",
    ...{ accepted, lineOutcomes, baseSha, branch, changedSince },
    earlierSpecs: [SPEC, NEW_SPEC],
    tokens: 1_500,
    gapsListed: 1,
    suiteLines: { before: 20, after: 20 },
    added: [{ spec: SPEC, case: "stops at 21", bug: GAP.id, fingerprint: "f", attempts: 1, status: "added", passes: 3, source: GAP.path, line: GAP.line, edit: GAP.description, lines: 3 }],
    specHashKind: "raw",
    specHashes: await hashes(repo, SPEC, NEW_SPEC),
    ...over,
  };
  const path = journalPath(stateDirFor(config, repo), journal.id);
  await writeJournal(path, journal);
  await writeJournal(first.path, { ...(await readJournal(first.path)), continuedBy: path });
  return { path, journal };
}

const wholeRun = async (at: Checkout) => secondHalf(at, await firstHalf(at));
const openFrom = async (at: Checkout, path: string, over: Partial<Parameters<typeof openPrFromJournal>[0]> = {}): Promise<string[]> =>
  openPrFromJournal({ config, repo: at.repo, journal: await readJournal(path), path, log, exec: at.exec, ...over });
const untouched = (at: Checkout): void => {
  expect(at.remoteBranches()).not.toEqual(expect.arrayContaining([expect.stringMatching(/^covergen\//)]));
  expect(at.asked).toEqual([]);
};

describe("pr --from a --changed-since journal", () => {
  it("opens one PR into the branch the run was on, one commit past it, holding the new tests and nothing else", async () => {
    const at = await checkout();
    const { path } = await wholeRun(at);
    await writeFile(join(at.repo.cwd, "notes.txt"), "a person's own file\n");
    expect(await openFrom(at, path)).toEqual([URL]);
    expect(at.asked.map((a) => a.base)).toEqual([BRANCH]);
    const pushed = at.remoteBranches().find((b) => b.startsWith("covergen/")) ?? "";
    expect(at.remote("log", "--format=%s", `${BRANCH}..${pushed}`).trim()).toMatch(/^covergen audit: 3 tests added for changed lines in audit-gaps/);
    expect(at.remote("rev-list", "--count", `${BRANCH}..${pushed}`).trim()).toBe("1");
    expect(at.remote("diff", "--name-only", BRANCH, pushed).trim().split("\n")).toEqual([SPEC, NEW_SPEC]);
    expect(at.remote("show", `${pushed}:${SPEC}`)).toBe("// the spec main has\n// runs 7 and 8\n// catches 21\n");
    // Back on the branch, with the tests handed over and the person's file left.
    expect(at.git("rev-parse", "--abbrev-ref", "HEAD").trim()).toBe(BRANCH);
    expect(at.git("status", "--porcelain").trim()).toBe("?? notes.txt");
  });

  it("goes into the branch the run was on when the checkout has moved to another", async () => {
    const at = await checkout();
    const { path } = await wholeRun(at);
    at.git("checkout", "--quiet", "-b", "something-else");
    await openFrom(at, path);
    expect(at.asked[0]?.base).toBe(BRANCH);
    expect(at.git("rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("something-else");
  });

  it("goes into the default branch when the run was on it", async () => {
    const at = await checkout();
    at.git("push", "--quiet", "origin", `${BRANCH}:main`);
    at.git("branch", "--quiet", "-f", "main", BRANCH);
    at.git("checkout", "--quiet", "main");
    const { path } = await secondHalf(at, await firstHalf(at, { branch: "main" }));
    await openFrom(at, path);
    expect(at.asked[0]?.base).toBe("main");
  });

  it("refuses a branch the remote does not have, one that is behind, and a detached checkout, and pushes nothing", async () => {
    const at = await checkout({ push: false });
    const { path, journal } = await wholeRun(at);
    await expect(openFrom(at, path)).rejects.toThrow(`Push it first: git push -u origin ${BRANCH}`);
    untouched(at);
    at.git("push", "--quiet", "origin", `main:${BRANCH}`);
    await expect(openFrom(at, path)).rejects.toThrow(`origin/${BRANCH} does not hold ${journal.baseSha?.slice(0, 7)}, the commit the tests are proven on. Push it first`);
    untouched(at);
    expect(at.remote("log", "--all", "--format=%s").trim()).toBe("main");
    await expect(openPrFromJournal({ config, repo: at.repo, journal: { ...journal, branch: undefined }, path, log, exec: at.exec })).rejects.toThrow("the checkout was on no branch");
    untouched(at);
    // Once it is pushed, the same journal opens.
    at.git("push", "--quiet", "origin", BRANCH);
    expect(await openFrom(at, path)).toEqual([URL]);
  });

  it("publishes no tag, though git is told to push the ones that lead here", async () => {
    const at = await checkout();
    at.git("tag", "-a", "my-private-tag", "-m", "not pushed");
    at.git("config", "push.followTags", "true");
    const { path } = await wholeRun(at);
    await openFrom(at, path);
    expect(at.asked).toHaveLength(1);
    expect(at.remote("tag", "--list")).toBe("");
  });

  it("asks the place a push goes to as well, when that is another one", async () => {
    const at = await checkout();
    const { path } = await wholeRun(at);
    const other = `${at.repo.root}-push.git`;
    at.git("init", "--quiet", "--bare", other);
    at.git("remote", "set-url", "--push", "origin", other);
    const there = (): string => at.git("--git-dir", other, "for-each-ref", "--format=%(refname:short)").trim();
    await expect(openFrom(at, path)).rejects.toThrow("origin has a separate address for pushes");
    at.git("push", "--quiet", "origin", `main:${BRANCH}`);
    await expect(openFrom(at, path)).rejects.toThrow("origin has a separate address for pushes");
    expect([there(), at.asked]).toEqual([BRANCH, []]);
    at.git("push", "--quiet", "origin", BRANCH);
    expect(await openFrom(at, path)).toEqual([URL]);
  });

  /** A pre-commit hook of the repo's own. */
  const hook = async (at: Checkout, script: string): Promise<void> => {
    at.git("config", "core.hooksPath", join(at.repo.root, ".git", "hooks"));
    mkdirSync(join(at.repo.root, ".git", "hooks"), { recursive: true });
    await writeFile(join(at.repo.root, ".git", "hooks", "pre-commit"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  };

  it("pushes no commit that a hook added a file to, for this run or any other that opens a PR", async () => {
    const at = await checkout();
    const { path } = await wholeRun(at);
    await writeFile(join(at.repo.cwd, "src/other.ts"), "my secret\n");
    await hook(at, "git add -A");
    await expect(openFrom(at, path)).rejects.toThrow("the commit also holds src/other.ts, which the run did not write. A commit hook added it, so it was not pushed");
    await expect(openDraftPrs({ repo: at.repo, files: [SPEC, NEW_SPEC], title: "t", body: "b", maxLines: 0, exec: at.exec })).rejects.toThrow("the commit also holds src/other.ts");
    untouched(at);
    expect(at.git("status", "--porcelain").trim().split("\n").sort()).toEqual([`?? ${NEW_SPEC}`, "?? src/other.ts", `M ${SPEC}`].sort());
    await hook(at, "true");
    expect(await openFrom(at, path)).toEqual([URL]);
  });

  it("pushes no commit that a hook took a spec out of", async () => {
    const at = await checkout();
    const { path } = await wholeRun(at);
    await hook(at, `git rm -q --cached ${NEW_SPEC}`);
    await expect(openFrom(at, path)).rejects.toThrow(`the commit does not hold ${NEW_SPEC}, so it was not pushed`);
    untouched(at);
  });

  it("does not say the branch may be on the remote when it was stopped while looking at the commit", async () => {
    const at = await checkout();
    const { path } = await wholeRun(at);
    const signals = new Map<NodeJS.Signals, (signal: NodeJS.Signals) => void>();
    const abort = watchForAbort({ on: (s, h) => signals.set(s, h), off: (s) => signals.delete(s) });
    const exec: CmdExec = async (command, args, ...rest) => {
      // Two: the second one cuts the step in hand short.
      if (args[0] === "diff-tree") for (let i = 0; i < 2; i += 1) signals.get("SIGTERM")?.("SIGTERM");
      return at.exec(command, args, ...rest);
    };
    await expect(openFrom(at, path, { exec, abort })).rejects.toThrow("Nothing was pushed, and no pull request was opened.");
    abort.release();
    untouched(at);
  });

  it("says a spec is committed already, not that it changed, and pushes nothing", async () => {
    const at = await checkout();
    const { path } = await wholeRun(at);
    at.git("add", SPEC);
    at.git("commit", "--quiet", "-m", "by hand");
    await expect(openFrom(at, path)).rejects.toThrow(`${SPEC} is committed already, so a pull request from this run would not hold it.`);
    untouched(at);
  });

  it("refuses a spec that is a symbolic link", async () => {
    const at = await checkout();
    const { path } = await wholeRun(at);
    const elsewhere = join(at.repo.root, "..", "elsewhere.ts");
    await writeFile(elsewhere, await readFile(join(at.repo.cwd, NEW_SPEC)));
    await rm(join(at.repo.cwd, NEW_SPEC));
    await symlink(elsewhere, join(at.repo.cwd, NEW_SPEC));
    await expect(openFrom(at, path)).rejects.toThrow(`${NEW_SPEC} is a symbolic link`);
    untouched(at);
  });

  it("prints a branch name so that pasting the line runs nothing in it", async () => {
    const at = await checkout();
    const branch = "fee;touch$IFS'x";
    const baseSha = at.git("rev-parse", "HEAD").trim();
    await expect(branchBase(at.repo.root, { branch, baseSha }, at.exec)).rejects.toThrow("git push -u origin 'fee;touch$IFS'\\''x'");
    at.git("push", "--quiet", "origin", `main:refs/heads/${branch}`);
    await expect(branchBase(at.repo.root, { branch, baseSha }, at.exec)).rejects.toThrow("git push origin 'fee;touch$IFS'\\''x'");
  });

  it("does not commit a spec that was edited while the pull request was being opened", async () => {
    const at = await checkout();
    const { path } = await wholeRun(at);
    const edits: CmdExec = async (command, args, ...rest) => {
      const res = await at.exec(command, args, ...rest);
      if (args[0] === "checkout" && args[1] === "-b") await append(at.repo, NEW_SPEC, "// my uncommitted note");
      return res;
    };
    await expect(openFrom(at, path, { exec: edits })).rejects.toThrow(`${NEW_SPEC} no longer holds what the run left there, so nothing was committed`);
    untouched(at);
    expect(at.git("rev-parse", "--abbrev-ref", "HEAD").trim()).toBe(BRANCH);
    expect(await readFile(join(at.repo.cwd, NEW_SPEC), "utf8")).toContain("my uncommitted note");
  });

  it("looks again before each part of a split pull request", async () => {
    const at = await checkout();
    const { path } = await wholeRun(at);
    let cuts = 0;
    const edits: CmdExec = async (command, args, ...rest) => {
      const res = await at.exec(command, args, ...rest);
      if (args[0] === "checkout" && args[1] === "-b" && (cuts += 1) === 2) await append(at.repo, NEW_SPEC, "// my uncommitted note");
      return res;
    };
    await expect(openFrom(at, path, { prMaxLines: 12, exec: edits })).rejects.toThrow(`${NEW_SPEC} no longer holds what the run left there`);
    expect([at.asked.length, at.remote("log", "--all", "-p").includes("my uncommitted note")]).toEqual([1, false]);
  });

  it("says so when the branch on the remote has moved on, counted against that branch", async () => {
    const at = await checkout();
    const { path } = await wholeRun(at);
    const other = at.git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "a colleague's commit").trim();
    at.git("push", "--quiet", "origin", `${other}:${BRANCH}`);
    await openFrom(at, path);
    expect(at.asked[0]?.body).toContain("Base moved by 1 commit during the run.");
    expect(at.asked[0]?.body).toContain(`not from the current ${BRANCH}.`);
  });

  it("refuses a source that is not in the proven commit as it is in the checkout", async () => {
    const edited = await checkout();
    await writeFile(join(edited.repo.cwd, "src/rental.ts"), "export const fee = 3;\n");
    const run = await wholeRun(edited);
    await expect(openFrom(edited, run.path)).rejects.toThrow("src/rental.ts is not in commit");
    // Committed and pushed since, but the tests were proven without that commit.
    edited.git("commit", "--quiet", "-m", "later", "--", "src/rental.ts");
    edited.git("push", "--quiet", "origin", BRANCH);
    await expect(openFrom(edited, run.path)).rejects.toThrow("src/rental.ts is not in commit");
    untouched(edited);

    const untracked = await checkout();
    untracked.git("rm", "--quiet", "--cached", "src/voucher.ts");
    untracked.git("commit", "--quiet", "--amend", "--no-edit");
    untracked.git("push", "--quiet", "--force", "origin", BRANCH);
    const second = await wholeRun(untracked);
    await expect(openFrom(untracked, second.path)).rejects.toThrow("src/voucher.ts is not in commit");
    untouched(untracked);
  });

  it("never falls back to HEAD, which may hold commits nobody pushed", async () => {
    const at = await checkout();
    const { path } = await wholeRun(at);
    // A commit made since, and an edit to the same file, so git refuses to go back to the proven commit.
    await writeFile(join(at.repo.cwd, ".gitignore"), ".covergen/\nsecret plans\n");
    at.git("commit", "--quiet", "-m", "not pushed", "--", ".gitignore");
    await writeFile(join(at.repo.cwd, ".gitignore"), ".covergen/\nmore\n");
    await expect(openFrom(at, path)).rejects.toThrow("Nothing was pushed, and no pull request was opened.");
    untouched(at);
    expect(at.remote("log", "--all", "--format=%s")).not.toContain("not pushed");
    expect(await readFile(join(at.repo.cwd, SPEC), "utf8")).toContain("catches 21");
  });

  it("refuses a first journal another one goes on from, one with no line outcomes, one reverted and one with no test", async () => {
    const at = await checkout();
    const first = await firstHalf(at);
    const second = await secondHalf(at, first);
    await expect(openFrom(at, first.path)).rejects.toThrow(`covergen pr --from ${second.path}`);
    const journal = { ...first.journal, lineOutcomes: undefined };
    await expect(openPrFromJournal({ config, repo: at.repo, journal, log, exec: at.exec })).rejects.toThrow("would describe half of the run");
    await expect(openPrFromJournal({ config, repo: at.repo, journal: { ...first.journal, status: "reverted" }, log, exec: at.exec })).rejects.toThrow("added no test");
    await expect(openPrFromJournal({ config, repo: at.repo, journal: { ...first.journal, accepted: [] }, log, exec: at.exec })).rejects.toThrow("added no test");
    untouched(at);
  });

  it("opens a first journal nothing goes on from, and says the bugs were not asked about", async () => {
    const at = await checkout();
    const { path } = await firstHalf(at, { status: "aborted", reason: "stopped by SIGTERM", gapsListed: 2 });
    await openFrom(at, path);
    expect(at.asked[0]?.title).toBe("covergen audit: 2 tests added for changed lines in audit-gaps");
    expect(at.asked[0]?.body).toContain("The run ended before the 2 missed bugs could be asked about.");
  });

  it("refuses a spec of either half that changed since, or is gone", async () => {
    const at = await checkout();
    const { path } = await wholeRun(at);
    const was = await readFile(join(at.repo.cwd, SPEC), "utf8");
    await writeFile(join(at.repo.cwd, SPEC), `${was} `);
    await expect(openFrom(at, path)).rejects.toThrow(`${SPEC} has changed since the run wrote it`);
    await writeFile(join(at.repo.cwd, SPEC), was);
    await rm(join(at.repo.cwd, NEW_SPEC));
    await expect(openFrom(at, path)).rejects.toThrow(`${NEW_SPEC} is gone from the checkout`);
    untouched(at);
  });

  it("splits by the lines added to each spec, and a retry opens only the part that failed", async () => {
    const at = await checkout();
    const { path } = await wholeRun(at);
    let creates = 0;
    const secondFails: CmdExec = async (command, args, ...rest) =>
      command === "gh" && args[1] === "create" && (creates += 1) === 2 ? { stdout: "", stderr: "HTTP 502", exitCode: 1 } : at.exec(command, args, ...rest);
    // 4 + 3 lines in one spec and 6 in the other: 13 fit in one PR, and a ceiling of 12 makes two.
    await expect(openFrom(at, path, { prMaxLines: 12, exec: secondFails })).rejects.toThrow("Opened before that");
    expect((await readJournal(path)).opened).toEqual([SPEC]);
    expect(at.asked[0]?.base).toBe(BRANCH);
    expect(at.asked[0]?.body).toContain(`Each part goes into \`${BRANCH}\` on its own`);
    expect(at.asked[0]?.body).toContain(`- \`${SPEC}\` (7 lines)`);
    await openFrom(at, path, { prMaxLines: 12 });
    const retried = at.asked[1];
    expect(retried?.title).toBe("covergen audit: 1 test added for changed lines in audit-gaps");
    expect(retried?.base).toBe(BRANCH);
    expect(retried?.body).toContain("3 tests added, for 1,500 tokens.");
    expect(retried?.body).toContain("With every test the run added, 3 of them now run.");
    expect(retried?.body).toContain(`so not listed here: \`${SPEC}\`.`);
    expect(retried?.body).not.toContain("| `src/rental.test.ts` |");

    const one = await checkout();
    await openFrom(one, (await wholeRun(one)).path, { prMaxLines: 13 });
    expect(one.asked).toHaveLength(1);
  });
});

describe("changedFixBody", () => {
  it("gives the whole body, from the journal alone", async () => {
    const { journal } = await wholeRun(await checkout());
    expect(changedFixBody(journal).split("\n")).toEqual([
      "# covergen audit: 3 tests added for changed lines in audit-gaps",
      "",
      "This is about the lines changed since `main`. 3 tests added, for 1,500 tokens.",
      "",
      "- No test ran 4 changed lines. With the tests here, 3 of them now run.",
      "- The whole suite passed with 1 planted bug on changed lines its tests already ran. With the tests here, it fails on 1 of them.",
      "",
      "From the run journal `20270102T000000Z-bugs`, a run that ended finished.",
      "",
      "## Tests for changed lines no test ran",
      "",
      "| spec | source | symbol | changed lines it runs | lines nothing ran before |",
      "| --- | --- | --- | --- | --- |",
      "| `src/rental.test.ts` | `src/rental.ts` | `weekendFee` | 7-8 | 3 |",
      "| `src/voucher.test.ts` | `src/voucher.ts` |  | 2 | 1 |",
      "",
      "## Tests for bugs the suite missed",
      "",
      "| spec | test | source line | the edit it catches | passes |",
      "| --- | --- | --- | --- | --- |",
      "| `src/rental.test.ts` | `stops at 21` | `src/rental.ts:4` | `numeric: 20 to 21` | 3 of 3 |",
      "",
      "## Line coverage",
      "",
      "The tests for changed lines run 4 source lines nothing ran before, 3 of them changed.",
      "The tests for bugs run no further line: each bug sits on a line some test already ran.",
      "",
      "## Still open",
      "",
      "Changed lines still not run, where no reply was kept:",
      "",
      "- `src/voucher.ts:9`: `said 'no' | to @someone`",
      "",
      "## How it was checked",
      "",
      "A test for changed lines was kept only when it built, passed k times in a row, ran at least one changed line nothing ran before, lost no covered line and, unless the repo's config turns planted bugs off or none could be planted, failed with a bug planted on the lines it brought in.",
      "",
      "A test for a bug was kept only when it added exactly one case and nothing outside it, passed k times in a row alone on the code as it is, failed with its bug planted, left every case the file already had running as before, and left the whole suite green and covering every line it covered.",
      "",
      "A bug is one small edit to one line, planted and then put back. Some planted bugs change nothing a test could see, so a bug still listed above is a place to look, not a failure. The bugs were listed before any test was added, so the lines just brought under test were not on that list.",
      "",
      "The tests were written by a model and kept only by those gates. A human reviews them like any code.",
      "",
      "Nothing was regenerated for this PR; the files are the ones the run left, checked against the hashes it recorded.",
    ]);
  });

  it("says what a run with one kind of test did, and every reason something is still open, as text", async () => {
    const { journal } = await wholeRun(await checkout());
    const bugsOnly: RunJournal = { ...journal, accepted: [], lineOutcomes: [], suiteLines: { before: 20, after: 21 }, added: [{ ...journal.added![0]!, case: "a | `b` @c" }] };
    const body = changedFixBody(bugsOnly);
    expect(body).toContain("- Some test already ran every changed line.");
    expect(body).toContain("| `a \\| 'b' @c` |");
    expect(body).toContain("The tests for bugs run 1 further line");
    expect(body).toContain("Nothing. Every changed line the run was about is run");
    expect(body).not.toContain("Tests for changed lines no test ran");

    const bug = { spec: SPEC, fingerprint: "f", source: "src/rental.ts", line: 5, edit: "e" };
    const left: RunJournal = {
      ...journal,
      gapsListed: 4,
      lineOutcomes: [{ path: "a.ts", line: 1, status: "not_tried", reason: "--max-fixes 1 reached" }],
      added: [
        { ...bug, bug: "1", attempts: 0, status: "caught" },
        { ...bug, bug: "2", attempts: 2, status: "refused", verdict: "bug_missed", reason: "still passed" },
        { ...bug, bug: "3", attempts: 0, status: "not_tried", reason: "the source moved" },
      ],
    };
    const text = changedFixBody(left);
    expect(text).toContain("- `src/rental.ts:5 e`: caught by a new test in `src/rental.test.ts`");
    expect(text).toContain("Changed lines not asked about:\n\n- `a.ts:1`: `--max-fixes 1 reached`");
    expect(text).toContain("Bugs still missed, where no reply was kept:\n\n- `src/rental.ts:5 e`: `bug_missed: still passed`");
    expect(text).toContain("Bugs not asked about:\n\n- `src/rental.ts:5 e`: `the source moved`");
    expect(text).toContain("1 bug had no decision when the run ended.");
    expect(changedFixBody({ ...journal, gapsListed: 0, added: [] })).toContain("- No planted bug on the changed lines the tests already ran was missed.");
    expect(journalTitle({ ...journal, added: [], accepted: journal.accepted.slice(0, 1) })).toBe("covergen audit: 1 test added for changed lines in audit-gaps");
  });
});

describe("audit --gaps --changed-since --fix --pr", () => {
  function fakeSignals(): { source: SignalSource; fire: (signal: NodeJS.Signals) => void } {
    const handlers = new Map<NodeJS.Signals, (signal: NodeJS.Signals) => void>();
    return { source: { on: (s, h) => handlers.set(s, h), off: (s) => handlers.delete(s) }, fire: (signal) => handlers.get(signal)?.(signal) };
  }
  const report = (uncovered: UncoveredLine[], gaps: Gap[]): GapsReport => ({
    startedAt: "2027-01-02T00:00:00.000Z",
    endedAt: "2027-01-02T00:00:01.000Z",
    durationMs: 1000,
    repo: "audit-gaps",
    runner: "vitest",
    coverage: { covered: 6, total: 8, pct: 75, files: 2 },
    files: 1,
    filesSkipped: 0,
    planted: 4,
    caught: 4 - gaps.length,
    notCompiled: 0,
    untried: 0,
    unusable: [],
    notes: [],
    gaps,
    changedSince: "main",
    changed: { files: 2, lines: 6 },
    uncovered,
  });
  const linesSummary = (path: string | undefined, tests: number): UncoveredFixSummary => ({
    outcomes: LINES.map((line) => ({ line, status: tests > 0 ? "covered" : "refused" })),
    written: tests > 0 ? [SPEC, NEW_SPEC] : [],
    tests,
    ...(path === undefined ? {} : { journal: path }),
  });
  const bugsSummary = (journal: string, status: "added" | "refused", over: Partial<GapsFixSummary> = {}): GapsFixSummary => ({
    journal,
    outcomes: [{ gap: GAP, status }],
    written: [],
    asked: 1,
    calls: 1,
    undecided: 0,
    capped: false,
    tokens: 0,
    ...over,
  });

  interface Stubs {
    opts?: Partial<AuditOpts>;
    gaps?: Gap[];
    uncovered?: UncoveredLine[];
    lines?: (at: Checkout) => Promise<UncoveredFixSummary>;
    bugs?: (at: Checkout, args: GapsFixArgs, fire: (signal: NodeJS.Signals) => void) => Promise<GapsFixSummary>;
    after?: (fire: (signal: NodeJS.Signals) => void) => void;
    exec?: (at: Checkout, fire: (signal: NodeJS.Signals) => void) => CmdExec;
  }
  async function command(at: Checkout, stubs: Stubs = {}) {
    const signals = fakeSignals();
    const ran: string[] = [];
    let out = "";
    const promise = auditCommand({
      config,
      repo: at.repo,
      log,
      opts: { repo: "audit-gaps", limit: "0", deep: false, pr: true, minSavingsMs: "0", gaps: true, changedSince: "main", fix: true, ...stubs.opts },
      gaps: async () => {
        ran.push("list");
        return report(stubs.uncovered ?? LINES, stubs.gaps ?? [GAP]);
      },
      linesFix: async () => {
        ran.push("lines");
        const done = await (stubs.lines ? stubs.lines(at) : firstHalf(at).then((first) => linesSummary(first.path, 2)));
        stubs.after?.(signals.fire);
        return done;
      },
      gapsFix: async (args) => {
        ran.push("bugs");
        if (stubs.bugs) return stubs.bugs(at, args, signals.fire);
        const path = args.linesJournal ?? "";
        return bugsSummary((await secondHalf(at, { path, journal: await readJournal(path) })).path, "added");
      },
      exec: stubs.exec?.(at, signals.fire) ?? at.exec,
      out: (t) => (out += t),
      err: (t) => (out += t),
      abort: watchForAbort(signals.source),
    });
    return { ran, said: () => out, code: await promise.catch((e: unknown) => e as Error) };
  }

  it("opens the PR for both halves, the same one pr --from and a resume open", async () => {
    const at = await checkout();
    const run = await command(at);
    expect([run.code, run.ran]).toEqual([EXIT_OK, ["list", "lines", "bugs"]]);
    expect(run.said()).toContain(`Changed lines PR: ${URL}\n`);

    const later = await checkout();
    const { path } = await wholeRun(later);
    await openFrom(later, path);
    const resumed = await checkout();
    const whole = await wholeRun(resumed);
    const again = await command(resumed, { opts: { gaps: false, changedSince: undefined, fix: false, resume: whole.path }, bugs: async (_at, args) => bugsSummary(args.resume ?? "", "added") });
    expect([again.code, again.ran]).toEqual([EXIT_OK, ["bugs"]]);

    expect(at.asked).toHaveLength(1);
    expect(at.asked[0]?.base).toBe(BRANCH);
    expect(later.asked).toEqual(at.asked);
    expect(resumed.asked).toEqual(at.asked);
  });

  it("asks for the branch on the remote before the listing, and for committed sources before the first call", async () => {
    const unpushed = await checkout({ push: false });
    const first = await command(unpushed);
    expect(String(first.code)).toContain("Push it first");
    expect(first.ran).toEqual([]);

    const detached = await checkout();
    detached.git("checkout", "--quiet", "--detach");
    const second = await command(detached);
    expect(String(second.code)).toContain("the checkout was on no branch");
    expect(second.ran).toEqual([]);

    const edited = await checkout();
    await writeFile(join(edited.repo.cwd, "src/rental.ts"), "export const fee = 3;\n");
    const third = await command(edited);
    expect(String(third.code)).toContain("src/rental.ts is not in commit");
    expect(third.ran).toEqual(["list"]);
    // Without --pr none of it is asked, and nothing leaves the checkout.
    const plain = await command(edited, { opts: { pr: false } });
    expect([plain.code, plain.ran]).toEqual([EXIT_OK, ["list", "lines", "bugs"]]);
    for (const at of [unpushed, detached, edited]) untouched(at);
  });

  it("asks the same of a resume with --pr before it goes on, the sources of the bugs left included", async () => {
    const at = await checkout();
    const first = await firstHalf(at);
    await writeFile(join(at.repo.cwd, "src/other.ts"), "not committed\n");
    const { path } = await secondHalf(at, first, { added: [], sourceHashes: { "src/other.ts": "x" } });
    const resume: Stubs = { opts: { gaps: false, changedSince: undefined, fix: false, resume: path }, bugs: async () => bugsSummary(path, "refused") };
    const refused = await command(at, resume);
    expect(String(refused.code)).toContain("src/other.ts is not in commit");
    expect(refused.ran).toEqual([]);
    untouched(at);
    // Without --pr it goes on, and the first half's tests make it a run that added some.
    const plain = await command(at, { ...resume, opts: { ...resume.opts, pr: false } });
    expect([plain.code, plain.ran]).toEqual([EXIT_OK, ["bugs"]]);
  });

  it("asks for the branch on the remote before a resume with --pr goes on", async () => {
    const at = await checkout({ push: false });
    const { path } = await wholeRun(at);
    const run = await command(at, { opts: { gaps: false, changedSince: undefined, fix: false, resume: path }, bugs: async () => bugsSummary(path, "added") });
    expect(String(run.code)).toContain("Push it first");
    expect(run.ran).toEqual([]);
    untouched(at);
  });

  it("opens the PR for the lines alone, with no bug listed or none caught, and nothing when no test was added", async () => {
    const noBug = await checkout();
    expect((await command(noBug, { gaps: [] })).code).toBe(EXIT_OK);
    expect(noBug.asked[0]?.title).toContain("2 tests added");

    const noneCaught = await checkout();
    const refused: Stubs["bugs"] = async (at, args) => {
      const path = args.linesJournal ?? "";
      const second = await secondHalf(at, { path, journal: await readJournal(path) }, { added: [] });
      return bugsSummary(second.path, "refused", { undecided: 1 });
    };
    const run = await command(noneCaught, { bugs: refused });
    expect(run.code).toBe(EXIT_OK);
    expect(noneCaught.asked[0]?.title).toContain("2 tests added");
    expect(run.said()).toContain("run it again for the rest: covergen audit --repo audit-gaps --gaps --changed-since main --fix --pr\n");

    const none = await checkout();
    const nothing = await command(none, { lines: async () => linesSummary(undefined, 0), bugs: async () => bugsSummary("/none.json", "refused") });
    expect(nothing.code).toBe(EXIT_NONE_ACCEPTED);
    expect(nothing.said()).toContain("No pull request opened: the run added no test.\n");
    const reverted = await command(none, { lines: async () => ({ ...linesSummary(undefined, 0), reverted: "boom" }) });
    expect([reverted.code, reverted.ran]).toEqual([EXIT_ERROR, ["list", "lines"]]);
    untouched(none);
  });

  it("opens nothing after a signal, and prints the command that goes on", async () => {
    const first = await checkout();
    const early = await command(first, { after: (fire) => fire("SIGTERM") });
    expect([early.code, early.ran]).toEqual([143, ["list", "lines"]]);
    expect(early.said()).toMatch(/Stopped by SIGTERM before any missed bug was asked about\. No pull request was opened\.[^]*covergen pr --from \S+-lines\.json\n$/);

    const second = await checkout();
    const late = await command(second, {
      bugs: async (at, args, fire) => {
        const path = args.linesJournal ?? "";
        const half = await secondHalf(at, { path, journal: await readJournal(path) }, { added: [] });
        fire("SIGTERM");
        return bugsSummary(half.path, "refused", { undecided: 1 });
      },
    });
    expect(late.code).toBe(143);
    expect(late.said()).toMatch(/Finish the run with: covergen audit --repo audit-gaps --resume \S+-bugs\.json --pr\n$/);

    const opening = await checkout();
    const during = await command(opening, {
      exec: (at, fire) => async (program, args, ...rest) => {
        if (args.includes("commit")) fire("SIGTERM");
        return at.exec(program, args, ...rest);
      },
    });
    expect(during.code).toBe(143);
    expect(during.said()).toMatch(/covergen pr --from \S+-bugs\.json\n/);
    for (const at of [first, second, opening]) untouched(at);
  });

  it("prints the way to open the first half's tests when the second half refuses or breaks", async () => {
    const at = await checkout();
    const refused = await command(at, { bugs: async () => Promise.reject(new GapsFixRefused("the suite fails")) });
    expect(refused.code).toBe(EXIT_ERROR);
    expect(refused.said()).toMatch(/the suite fails\n[^]*covergen pr --from \S+-lines\.json\n$/);

    const taken = await checkout();
    const broken = await command(taken, {
      bugs: async (on, args) => {
        const path = args.linesJournal ?? "";
        await secondHalf(on, { path, journal: await readJournal(path) }, { added: [] });
        throw new Error("the backend went away");
      },
    });
    expect(String(broken.code)).toContain("the backend went away");
    expect(broken.said()).toMatch(/covergen pr --from \S+-bugs\.json\n$/);

    const stopped = await command(await checkout(), { bugs: async () => Promise.reject(new Stopped("SIGINT")) });
    expect(stopped.code).toBe(130);
    untouched(at);
    untouched(taken);
  });

  it("says so when there is no journal to open it from", async () => {
    const at = await checkout();
    const run = await command(at, { gaps: [], lines: async () => linesSummary(undefined, 2) });
    expect(String(run.code)).toContain("the run journal could not be written");
    untouched(at);
  });
});
