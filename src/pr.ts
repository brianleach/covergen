/**
 * The draft PR path for an unattended sweep: branch, commit the accepted spec
 * files, push, and open a draft PR with `gh`.
 *
 * Rules that are load-bearing rather than stylistic:
 *  - the checkout must be clean before the run, so the commit can name the spec
 *    paths covergen wrote and nothing else. `git add -A` is never used.
 *  - the branch always starts with `covergen/`, asserted again immediately
 *    before the push, and the push names covergen's own commit and
 *    `refs/heads/<branch>`, so neither a misconfigured upstream nor a commit a
 *    person makes meanwhile changes what goes where.
 *  - the checkout is put back on the branch it started on, so the next night
 *    finds it clean and on the branch a human left it on.
 *  - a PR that does not open, on a failure or a signal, leaves the checkout as it
 *    was found: same branch, same index, same files. `pr --from` can then open it
 *    later. The local branch is never deleted: the message names it and how to remove it.
 *  - the commit holds the named files and no other, or it is not pushed: a commit
 *    hook can stage whatever it likes.
 *  - whatever a person edits or stages meanwhile stays theirs. A file goes back only
 *    when it still holds what the commit left there.
 *  - the branch is cut from `baseSha`, the commit the sweep ran against, so the
 *    PR holds tests that were proven on the commit they are based on. A branch
 *    that cannot be cut there is cut from HEAD rather than dropped.
 *  - the PR goes into the default branch, unless the caller names another.
 */

import { existsSync, lstatSync, realpathSync, rmSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, normalize, resolve } from "node:path";
import { holds, putBack, snapshot, Stopped, type AbortWatch, type Guarded } from "./abort.js";
import { countLines, packSpecFiles, partBody, partTitle, type SpecFile } from "./chunk.js";
import { gitLine, runOwnGroup, type GitExecResult } from "./git.js";
import { rawHashNow } from "./journal.js";
import { keepHint, NotBack, STASH_HINT, reverifyNote, reverifyOnBase, type Outcome, type ReverifyOptions } from "./reverify.js";
import type { RepoConfig } from "./types.js";

export const BRANCH_PREFIX = "covergen/";

/** The branch a PR goes into, and the ref git reads it by. */
export interface PrBase {
  name: string;
  ref: string;
}

/** One command with an argv array, never a shell string. `cut` ends it early. Injected in tests. */
export type CmdExec = (command: string, args: string[], cwd: string, cut?: AbortSignal) => Promise<GitExecResult>;

export const runCmd: CmdExec = runOwnGroup;

async function must(exec: CmdExec, command: string, args: string[], cwd: string, cut?: AbortSignal): Promise<string> {
  const res = await exec(command, args, cwd, cut);
  if (res.exitCode !== 0) throw failure(command, args, cwd, res);
  return res.stdout;
}

function failure(command: string, args: string[], cwd: string, res: GitExecResult): Error {
  const detail = (res.stderr || res.stdout).trim().split("\n").slice(-5).join("\n");
  return new Error(`${command} ${args.join(" ")} failed in ${cwd}: ${detail || `exit ${res.exitCode}`}`);
}

/** What git, ssh and gh print when they need a password or a login and have no terminal to ask in. */
const NO_LOGIN = /could not read (Username|Password)|terminal prompts disabled|Authentication failed|Permission denied \(|gh auth login/;
const LOGIN_FIRST =
  " git and gh cannot ask for a password here, so first load your key into the ssh agent (ssh-add), set up a git credential helper, or run gh auth login.";

/** What a person has to know about files that were not simply put back. */
const filesNote = (touched: string[], saved: string[], locked: string[]): string =>
  [
    locked.length > 0 ? ` Still staged, because something else held git's index: ${locked.join(", ")}.` : "",
    touched.length > 0 ? ` Changed meanwhile and left as it is now: ${touched.join(", ")}.` : "",
    saved.length > 0 ? ` Rewritten during the commit and put back, that version is in ${saved.join(", ")}.` : "",
  ].join("");

/** `covergen/<yyyymmdd>-<short random>`, unique enough that two runs never collide. */
export function branchName(now: Date = new Date(), suffix?: string): string {
  const stamp = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map((n, i) => String(n).padStart(i === 0 ? 4 : 2, "0"))
    .join("");
  const rand = suffix ?? Math.random().toString(36).slice(2, 8);
  return `${BRANCH_PREFIX}${stamp}-${rand}`;
}

export function assertBranch(branch: string): void {
  if (!branch.startsWith(BRANCH_PREFIX)) throw new Error(`refusing to push "${branch}": branch must start with ${BRANCH_PREFIX}`);
}

/**
 * The repo's default branch, read from the remote HEAD symref, with `main` as
 * the fallback for a checkout that never fetched one. `ref` is what a new branch
 * is cut from, preferring the remote-tracking ref so the branch is not built on
 * a stale local copy.
 */
export async function defaultBranch(root: string, exec: CmdExec = runCmd): Promise<PrBase> {
  const symref = await exec("git", ["symbolic-ref", "refs/remotes/origin/HEAD"], root);
  const name = symref.exitCode === 0 ? (symref.stdout.trim().split("/").pop() ?? "main") : "main";
  const remote = `origin/${name}`;
  const has = await exec("git", ["rev-parse", "--verify", "--quiet", remote], root);
  return { name, ref: has.exitCode === 0 ? remote : name };
}

/**
 * Working-tree paths that are neither committed nor ignorable. `ignore` holds
 * repo-relative prefixes, which is how covergen's own state directory stays out
 * of the answer in a repo that has not gitignored it.
 */
export async function dirtyPaths(root: string, ignore: string[] = [], exec: CmdExec = runCmd): Promise<string[]> {
  const out = await must(exec, "git", ["-c", "core.quotepath=false", "status", "--porcelain"], root);
  return out
    .split("\n")
    .map((line) => line.slice(3).trim())
    .filter((path) => path.length > 0)
    .filter((path) => !ignore.some((prefix) => path === prefix || path.startsWith(`${prefix}/`)));
}

/** Which of these paths, relative to `cwd`, HEAD does not hold as they are here: edited, staged, untracked or ignored. All of them outside a git checkout. */
export async function uncommittedOf(cwd: string, paths: string[]): Promise<Set<string>> {
  if (paths.length === 0) return new Set();
  const list = async (...command: string[]): Promise<Set<string>> =>
    new Set((await runCmd("git", ["--literal-pathspecs", ...command, "-z", "--", ...paths], cwd)).stdout.split("\0"));
  const tracked = await list("ls-files");
  const changed = await list("diff", "HEAD", "--name-only", "--relative");
  return new Set(paths.filter((p) => !tracked.has(p) || changed.has(p)));
}

const pathsOf = (part: SpecFile[] | undefined): string[] => (part ?? []).map((f) => f.path);

/** When to give up on opening a PR. Checked before each step that changes something. */
interface Opening {
  /** The signal to stop for, once the opening should end. */
  over(): NodeJS.Signals | undefined;
  /** Fires on a further signal, and ends the step in hand where that can be undone. */
  cut?: AbortSignal;
}

/**
 * A PR that did not open, after a failure or a signal. Its files are in the
 * checkout as they were before, and the message says what does exist.
 */
export class PrNotOpened extends Error {
  /** The PRs of this run that did open, and the files they hold. */
  urls: string[] = [];
  opened: string[] = [];
  /** The journal `pr --from` finishes from. */
  journal?: string;
  /** Commands to run before `pr --from`, in order, when the files are not in the checkout. */
  steps: string[] = [];

  constructor(reason: string, state: string) {
    super(`${reason}. ${state}`);
    this.name = "PrNotOpened";
  }
}

export interface OpenDraftPrArgs {
  repo: RepoConfig;
  /** Spec paths relative to repo.cwd, exactly what the run wrote. */
  files: string[];
  title: string;
  body: string;
  exec?: CmdExec;
  now?: Date;
  /** Fixed random suffix, for tests. */
  suffix?: string;
  /**
   * The commit the run was proved on, which is what the branch is cut from. The
   * default branch re-resolved at PR time is a different commit: the tests never
   * ran against it, and a checkout holding modified files cannot even be moved
   * to it. Absent, the default branch is used, which is the older behavior.
   */
  baseSha?: string;
  /** The branch the PR goes into. The default branch when absent. */
  base?: PrBase;
  /** Each file's raw hash as the run left it. One that holds anything else when it is about to be committed stops the PR. */
  proven?: Record<string, string | null>;
  /**
   * Collected here as well as appended to the body: a caller that rewrites the
   * body afterwards has to be able to put them back.
   */
  notes?: string[];
  /** Re-run the accepted specs on the default branch when it moved during the run. */
  reverify?: ReverifyOptions;
  opening?: Opening;
}

/** Title prefix for a PR whose specs fail on the moved default branch. */
export const NEEDS_REBASE = "needs rebase: ";

/**
 * Commits the default branch has gained since `sha`. Best effort: a fetch or a
 * rev-list that fails reports no drift rather than failing a PR that is ready.
 */
async function driftFrom(exec: CmdExec, root: string, sha: string, ref: string, cut?: AbortSignal): Promise<number> {
  await exec("git", ["fetch", "--quiet", "origin"], root, cut);
  const res = await exec("git", ["rev-list", "--count", `${sha}..${ref}`], root);
  if (res.exitCode !== 0) return 0;
  const moved = Number(res.stdout.trim());
  return Number.isFinite(moved) && moved > 0 ? moved : 0;
}

/**
 * One PR's re-verification, or why it was skipped. A re-run that could not
 * finish is reported as skipped: the specs it holds were proven on the swept
 * commit, and the PR opens either way.
 */
async function reverify(
  opts: ReverifyOptions,
  where: Omit<Parameters<typeof reverifyOnBase>[0], "runSpec">,
  moved: number,
): Promise<Outcome> {
  const base = (await where.exec("git", ["rev-parse", where.baseRef], where.root)).stdout.trim();
  const skip = (skipped: string, published = skipped): Outcome => ({ base, failed: [], skipped, published });
  if (moved > opts.maxCommits) return skip(`the base moved ${moved} commits, over sweep.reverify_max_commits (${opts.maxCommits})`);
  if (opts.pastDeadline()) return skip("the run is past its wall-clock ceiling");
  try {
    return await reverifyOnBase({ ...where, runSpec: opts.runSpec });
  } catch (err) {
    if (err instanceof NotBack) throw err;
    return skip(`the re-run stopped: ${err instanceof Error ? err.message : String(err)}`, "the re-run stopped on an error");
  }
}

/**
 * `text` without the absolute paths a test runner prints. They name the person's
 * machine and files that are not covergen's, so nothing that is published holds one.
 */
export function withoutLocalPaths(text: string, root: string): string {
  const known = [root, homedir(), tmpdir()].filter((p) => p.length > 1);
  const places = [...new Set([...known, ...known.filter((p) => existsSync(p)).map((p) => realpathSync(p))])].map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const start = `(?:file://)?(?:${places.join("|")})`;
  return text
    .replace(new RegExp(`(['"\`])${start}(?:/(?:(?!\\1)[^\\n])*)?\\1`, "g"), "$1[path]$1")
    .replace(new RegExp(`(?<![\\w.])${start}(?:/[^\\s'"\`)\\]|:,]*|(?![\\w.-]))`, "g"), "[path]");
}

/** Branch, commit, push and open the draft PR. Returns the PR URL `gh` printed. */
export async function openDraftPr(args: OpenDraftPrArgs): Promise<string> {
  const { repo } = args;
  const files = args.files.map((f) => normalize(f));
  const body = withoutLocalPaths(args.body, repo.root);
  let title = args.title;
  const exec = args.exec ?? runCmd;
  const { opening } = args;
  const cut = opening?.cut;
  const check = (): void => {
    const signal = opening?.over();
    if (signal) throw new Stopped(signal);
  };
  if (files.length === 0) throw new Error(`nothing to commit for ${repo.name}`);
  const root = repo.root;
  const branch = branchName(args.now, args.suffix);
  assertBranch(branch);

  const ask = async (...query: string[]): Promise<string> => {
    const res = await exec("git", query, root);
    return res.exitCode === 0 ? res.stdout.trim() : "";
  };
  const head = await ask("rev-parse", "--abbrev-ref", "HEAD");
  // A detached checkout goes back to its commit.
  const commit = await ask("rev-parse", "HEAD");
  const startedOn = head === "HEAD" ? ["--detach", commit] : [head];
  const base = args.base ?? (await defaultBranch(root, exec));
  const scratch = await mkdtemp(join(tmpdir(), "covergen-pr-"));
  const messageFile = join(scratch, "message.txt");
  const bodyFile = join(scratch, "body.md");
  /**
   * Which branch is checked out decides, never an exit code: a post-checkout hook
   * that fails makes git report a failure after it has switched.
   */
  const isOn = async (name: string): Promise<boolean> =>
    (await ask("rev-parse", "--abbrev-ref", "HEAD")) === name && (name !== "HEAD" || (await ask("rev-parse", "HEAD")) === commit);

  const paths = ["--", ...files];
  const inRepo = (...command: string[]): Promise<GitExecResult> => exec("git", ["--literal-pathspecs", ...command], repo.cwd);
  /** What the index holds for these, as "mode object stage" by path. */
  const inIndex = async (names: string[]): Promise<Map<string, string>> => {
    const lines = (await inRepo("ls-files", "-s", "-z", "--", ...names)).stdout.split("\0").filter(Boolean);
    return new Map(lines.map((line) => [line.slice(line.indexOf("\t") + 1), line.slice(0, line.indexOf("\t"))]));
  };
  /** The files as they are on disk and in the index. */
  const look = async () => ({ disk: files.map((f) => snapshot(resolve(repo.cwd, f))), index: await inIndex(files) });
  type Look = Awaited<ReturnType<typeof look>>;
  /** The files just before the commit step, and what that step and its hooks left. */
  let before: Look | undefined;
  let left: Look | undefined;
  /** Files only announced with `git add -N`, which the index lists like empty ones. */
  let announced: string[] = [];
  /** The index entries as covergen staged them, before any commit hook ran. */
  let added: Look["index"] | undefined;

  /** Nobody touched it since the commit step. Asked right before every write, so an edit has no gap to fall into. */
  const isOurs = (then: Look, i: number): boolean => holds(resolve(repo.cwd, files[i] as string), then.disk[i]?.original);
  /** Its index entry is still the one the commit step left. Asked right before every write to the index. */
  const isStaged = async (then: Look, f: string): Promise<boolean> => (await inIndex([f])).get(f) === then.index.get(f);

  /**
   * A commit hook rewrote this file, or a person did while it ran, and nothing tells the
   * two apart. So the version about to be replaced is kept as an object git can show.
   */
  const save = async (was: Look, then: Look, i: number): Promise<string | undefined> => {
    const original = then.disk[i]?.original;
    if (original === undefined || was.disk[i]?.original?.equals(original) || !isOurs(then, i)) return undefined;
    return (await must(exec, "git", ["hash-object", "-w", "--no-filters", "--", files[i] as string], repo.cwd)).trim();
  };
  /** The index can hold a third version: staged during the commit, then edited again. */
  const stagedSince = (then: Look, f: string): string | undefined => {
    const entry = then.index.get(f);
    return entry && added && entry !== added.get(f) ? entry.split(" ")[1] : undefined;
  };

  /** Files whose index entry could not be written. */
  const locked = new Set<string>();
  const toIndexOf = async (f: string, ...command: string[]): Promise<void> => {
    if ((await inRepo(...command)).exitCode !== 0) locked.add(f);
  };

  /**
   * One file at a time: `toIndex` writes the index and returns the write to disk. Each
   * runs only when nobody touched what it replaces. Returns the note on the files that need one.
   */
  const replace = async (was: Look, then: Look, toIndex: (f: string, i: number) => Promise<() => unknown>): Promise<string> => {
    const touched: string[] = [];
    const saved = new Set<string>();
    for (const [i, f] of files.entries()) {
      const onDisk = await save(was, then, i);
      const staged = stagedSince(then, f);
      if (!(await isStaged(then, f))) {
        touched.push(f);
        continue;
      }
      const toDisk = await toIndex(f, i);
      if (isOurs(then, i)) {
        await toDisk();
        if (onDisk) saved.add(`git show ${onDisk} (${f})`);
      } else touched.push(f);
      if (staged) saved.add(`git show ${staged} (${f})`);
    }
    return filesNote(touched, [...saved], [...locked]);
  };

  /** The files as they were before the commit step. */
  const restore = async (was: Look, then: Look): Promise<string> => {
    const prefix = (await inRepo("rev-parse", "--show-prefix")).stdout.trim();
    return replace(was, then, async (f, i) => {
      const entry = was.index.get(f);
      const [mode, object] = (entry ?? "").split(" ");
      if (entry !== then.index.get(f)) {
        if (entry === undefined || announced.includes(f)) await toIndexOf(f, "update-index", "--force-remove", "--", f);
        else await toIndexOf(f, "update-index", "--add", "--cacheinfo", `${mode},${object},${prefix}${f}`);
        if (announced.includes(f)) await inRepo("add", "-N", "--", f);
      }
      return () => putBack(was.disk[i] as Guarded);
    });
  };

  /** The files as the branch it started on has them, once a PR holds the new ones. */
  const handOver = (was: Look, then: Look): Promise<string> =>
    replace(was, then, async (f) => {
      await toIndexOf(f, "reset", "-q", "--", f);
      const there = (await inIndex([f])).has(f);
      return () => (there ? inRepo("checkout", "-q", "--", f) : rmSync(resolve(repo.cwd, f), { force: true }));
    });

  /** The commit the branch was cut at, once there is a branch, and covergen's own commit on it. */
  let cutAt: string | undefined;
  let own: string | undefined;
  let push: "none" | "tried" | "done" = "none";
  let asked = false;

  /**
   * HEAD leaves the branch and steps back over the commit with the files still in
   * place, so the checkout back carries them along like any uncommitted change.
   */
  const goBack = async (from: string): Promise<void> => {
    if ((await ask("rev-parse", "HEAD")) === commit && (await ask("rev-parse", head)) === commit) {
      // Nothing was committed and both hold the same files, so only HEAD has to move. That works
      // while a person's own commit holds the index, and their commit then lands where they began it.
      await must(exec, "git", head === "HEAD" ? ["update-ref", "--no-deref", "HEAD", commit] : ["symbolic-ref", "HEAD", `refs/heads/${head}`], root);
      return;
    }
    const detach = ["checkout", "-q", "--detach"];
    const off = await exec("git", detach, root);
    // Still on the branch, the reset would take the commit off it.
    if ((await ask("rev-parse", "--abbrev-ref", "HEAD")) !== "HEAD") throw failure("git", detach, root, off);
    await must(exec, "git", ["reset", "-q", "--soft", from], root);
    const back = ["checkout", "-q", ...startedOn];
    const res = await exec("git", back, root);
    if (!(await isOn(head))) throw failure("git", back, root, res);
  };
  /** What to say when the checkout is not back: why, where it is, and how to get back. */
  const stuckNote = async (stuck: unknown): Promise<string> => {
    const on = await ask("rev-parse", "--abbrev-ref", "HEAD");
    const keep = on === "HEAD" ? await keepHint(exec, root) : ` It is on ${on}`;
    return (
      ` The checkout could not be put back: ${stuck instanceof Error ? stuck.message : String(stuck)}.${keep || " HEAD is detached"}. ` +
      `To get back, run: git checkout ${startedOn.join(" ")}. ${STASH_HINT}`
    );
  };
  /** A person who switched meanwhile is where they want to be, and what is there is not covergen's to move. */
  const movedNote = async (): Promise<string | undefined> => {
    const on = await ask("rev-parse", "--abbrev-ref", "HEAD");
    if (on === branch) return undefined;
    const keep = on === "HEAD" ? await keepHint(exec, root) : "";
    return ` The checkout was switched to ${on === "HEAD" ? (await ask("rev-parse", "HEAD")).slice(0, 12) : on} meanwhile and is left as it is.${keep && `${keep}.`}`;
  };

  /** The branch is never deleted: what is on it can be the only copy of something. */
  const keptNote = async (holdsTests: boolean): Promise<string> => {
    if ((await ask("rev-parse", "--verify", "--quiet", `refs/heads/${branch}`)) === "") return "";
    return ` The local branch ${branch} is kept${holdsTests ? " and holds the tests" : ""}. Once you need nothing on it, remove it with: git branch -D ${branch}.`;
  };
  /** What a person committed on covergen's branch, which is in no pull request. */
  const extraNote = async (): Promise<string> => {
    const extra = await ask("log", "--format=%h (%s)", `${own}..refs/heads/${branch}`);
    return extra ? ` You committed ${extra.split("\n").join(", ")} on the local branch ${branch} meanwhile. That is not in the pull request.` : "";
  };
  /** What the person at the terminal reads once the pull request is open. */
  const said: string[] = [];
  /** Commands that bring the committed files back into the checkout. */
  let steps: string[] = [];
  const bringBack = (...first: string[]): void => {
    if (own) steps = [...first, gitLine(repo.cwd, "restore", `--source=${own}`, "--", ...files)];
  };
  const undo = async (): Promise<string> => {
    if (cutAt === undefined) return keptNote(false);
    const moved = await movedNote();
    if (moved !== undefined) {
      bringBack();
      return moved + (await keptNote(own !== undefined));
    }
    try {
      await goBack(cutAt);
      return (before && left ? await restore(before, left) : "") + (await keptNote(false));
    } catch (stuck) {
      bringBack(gitLine(root, "checkout", ...startedOn));
      return (await stuckNote(stuck)) + (await keptNote(own !== undefined));
    }
  };

  try {
    // The branch starts at the commit the tests were proven on. Notes are what
    // the reviewer needs to know about that commit, and they are collected
    // before the body is written because the checkout itself can add one.
    const notes = args.notes ?? [];
    const start = args.baseSha || base.ref;
    if (args.baseSha) {
      const moved = await driftFrom(exec, root, args.baseSha, base.ref, cut);
      if (moved > 0) {
        notes.push(
          `Base moved by ${moved} commit${moved === 1 ? "" : "s"} during the run. This branch is cut from ` +
            `${args.baseSha.slice(0, 7)}, the commit these tests were proven on, not from the current ${base.name}. ` +
            `It merges as it is; nothing here was rebased.`,
        );
        if (args.reverify) {
          const { runSpec } = args.reverify;
          const options = { ...args.reverify, runSpec: async (spec: string) => (check(), runSpec(spec)) };
          const outcome = await reverify(options, { root, cwd: repo.cwd, files, baseRef: base.ref, exec }, moved);
          args.reverify.results.push(outcome);
          notes.push(withoutLocalPaths(reverifyNote(outcome, args.baseSha, base.name), root));
          if (outcome.failed.length > 0) title = `${NEEDS_REBASE}${title}`;
        }
      }
    }
    await writeFile(messageFile, `${title}\n\n${body}`, "utf8");
    check();
    // Read before the switch: a person can commit while a post-checkout hook runs.
    let from = await ask("rev-parse", "--verify", "--quiet", `${start}^{commit}`);
    const cutBranch = await exec("git", ["checkout", "-b", branch, start], root);
    if (!(await isOn(branch))) {
      // Into a person's own branch, HEAD may hold commits they have not pushed, and the push would publish them.
      if (args.base) throw failure("git", ["checkout", "-b", branch, start], root, cutBranch);
      // Never lose proven work to a checkout. Branching from HEAD keeps the
      // working tree as it is, so the accepted specs reach a PR either way.
      notes.push(
        `Branched from HEAD rather than ${start}: \`git checkout -b\` refused that commit. ` +
          `The tests here each passed the gate. Check what this branch is based on before merging.`,
      );
      // Git's own words can name a person's files, so they are not in the note.
      said.push(` Its branch was cut from HEAD, because git refused ${start}: ${(cutBranch.stderr || cutBranch.stdout).trim() || `exit ${cutBranch.exitCode}`}.`);
      from = await ask("rev-parse", "HEAD");
      const here = ["checkout", "-b", branch];
      const res = await exec("git", here, root);
      if (!(await isOn(branch))) throw failure("git", here, root, res);
    }
    cutAt = from;
    await writeFile(bodyFile, [body, ...notes].join("\n\n"), "utf8");
    check();
    // Named paths only. A sweep runs unattended in someone's checkout and must
    // never sweep up an unrelated edit that appeared while it was running.
    before = await look();
    announced = (await inRepo("diff", "--name-only", "--relative", "--diff-filter=A", "-z", ...paths)).stdout.split("\0").filter(Boolean);
    try {
      const moved = args.proven ? args.files.filter((f) => rawHashNow(repo.cwd, f) !== args.proven?.[f] || lstatSync(resolve(repo.cwd, f)).isSymbolicLink()) : [];
      if (moved.length > 0) throw new Error(`${moved.join(", ")} no longer ${moved.length === 1 ? "holds" : "hold"} what the run left there, so nothing was committed`);
      await must(exec, "git", ["add", ...paths], repo.cwd);
      added = (await look()).index;
      // Named again: a plain commit takes what the person had staged along, and the checkout back then fails.
      const summary = await must(exec, "git", ["commit", "-F", messageFile, ...paths], repo.cwd, cut);
      // From git's own summary, "[branch 1234abc] title". HEAD can be a person's commit by now.
      const id = /^\[.+? ([0-9a-f]+)\] /m.exec(summary)?.[1];
      own = id && (await ask("rev-parse", "--verify", "--quiet", `${id}^{commit}`));
    } finally {
      left = await look();
    }
    assertBranch(branch);
    check();
    // A person can commit on the branch too, before covergen does or after. Neither is covergen's to publish.
    if ((await ask("rev-parse", `${own}^`)) !== from) throw new Error(`${branch} also holds a commit that is not covergen's, so it was not pushed`);
    // A commit hook can add files of its own accord, and one that stages everything adds a person's.
    const top = (await inRepo("rev-parse", "--show-prefix")).stdout.trim();
    const named = files.map((f) => `${top}${f}`);
    const held = (await must(exec, "git", ["diff-tree", "-r", "--no-commit-id", "--no-renames", "--name-only", "-z", String(own)], root)).split("\0").filter(Boolean);
    const extra = held.filter((f) => !named.includes(f));
    if (extra.length > 0) throw new Error(`the commit also holds ${extra.join(", ")}, which the run did not write. A commit hook added ${extra.length === 1 ? "it" : "them"}, so it was not pushed`);
    const missing = args.proven ? named.filter((f) => !held.includes(f)) : [];
    if (missing.length > 0) throw new Error(`the commit does not hold ${missing.join(", ")}, so it was not pushed`);
    check();
    push = "tried";
    // Flags over config: either setting would publish more than this one commit.
    await must(exec, "git", ["push", "--no-follow-tags", "--recurse-submodules=no", "origin", `${own}:refs/heads/${branch}`], root, cut);
    push = "done";
    check();
    asked = true;
    const created = await must(
      exec,
      "gh",
      ["pr", "create", "--draft", "--base", base.name, "--head", branch, "--title", title, "--body-file", bodyFile],
      root,
      cut,
    );
    const url = created.trim().split("\n").filter(Boolean).pop() ?? "";
    if (!url.startsWith("http")) throw new Error(`gh pr create printed no PR URL: ${created.trim().slice(0, 200)}`);
    await exec("git", ["checkout", ...startedOn], root);
    if (!(await isOn(head))) {
      // A spec that no longer holds what was committed blocks the way: a person edited it, or a
      // commit hook did. Said, never thrown: a failure must not lose the PR URL the caller is waiting for.
      const note =
        (await movedNote()) ??
        (await goBack(from)
          .then(() => handOver(before as Look, left as Look))
          .catch(stuckNote));
      said.push(note);
    }
    said.push(await extraNote());
    if (said.join("")) process.stderr.write(`${url} is open.${said.join("")}\n`);
    return url;
  } catch (err) {
    const state = [
      push === "done"
        ? `Branch ${branch} is pushed`
        : push === "tried" && cut?.aborted
          ? `The push was cut short, so branch ${branch} may be on the remote`
          : "Nothing was pushed",
      asked ? "but gh reported no pull request for it, so look for one before you open another" : "and no pull request was opened",
    ].join(", ");
    const reason = err instanceof Error ? err.message : String(err);
    const login = NO_LOGIN.test(reason) ? LOGIN_FIRST : "";
    const notOpened = new PrNotOpened(reason, `${state}.${await undo()}${login}`);
    notOpened.steps = err instanceof NotBack ? err.steps : steps;
    throw notOpened;
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/**
 * Line counts for the spec files a run wrote, read from the checkout before any
 * of them is committed: once a part is committed and the checkout goes back to
 * the branch it started on, that part's files hold their default-branch content
 * again. A file that cannot be read counts as empty rather than failing the run.
 */
export async function specSizes(repo: RepoConfig, files: string[]): Promise<SpecFile[]> {
  return Promise.all(
    files.map(async (path) => {
      const text = await readFile(resolve(repo.cwd, path), "utf8").catch(() => "");
      return { path, lines: countLines(text) };
    }),
  );
}

export interface UpdatePrBodyArgs {
  repo: RepoConfig;
  url: string;
  body: string;
  exec?: CmdExec;
  cut?: AbortSignal;
}

/** Replace an open PR's body. Used to give the earlier parts their sibling links. */
export async function updatePrBody(args: UpdatePrBodyArgs): Promise<void> {
  const exec = args.exec ?? runCmd;
  const scratch = await mkdtemp(join(tmpdir(), "covergen-pr-"));
  const bodyFile = join(scratch, "body.md");
  try {
    await writeFile(bodyFile, withoutLocalPaths(args.body, args.repo.root), "utf8");
    await must(exec, "gh", ["pr", "edit", args.url, "--body-file", bodyFile], args.repo.root, args.cut);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export interface OpenDraftPrsArgs extends Omit<OpenDraftPrArgs, "suffix" | "opening"> {
  /** The command's signal watch. The checkout is put back whatever number of signals arrive. */
  abort?: AbortWatch;
  /** Open the PR all the same after one signal, and give up on a second. */
  finishOnSignal?: boolean;
  /** sweep.pr_max_lines. 0 opens one PR however large the run was. */
  maxLines: number;
  /** Sizes of `files`, read from the checkout when absent. */
  sizes?: SpecFile[];
  /** Fixed random suffixes, one per part, for tests. */
  suffixes?: string[];
}

/**
 * Open the draft PRs for one repo's accepted specs: one when the run fits under
 * `maxLines`, otherwise one per packed part, each cut from the default branch so
 * it is mergeable on its own. Returns the PR URLs in part order.
 *
 * The parts are opened in order, so a part can only link the ones already open.
 * A second pass edits every part but the last, which gives each body the full
 * sibling list once all the URLs exist.
 */
export async function openDraftPrs(args: OpenDraftPrsArgs): Promise<string[]> {
  const { abort, finishOnSignal } = args;
  if (!abort) return openParts(args);
  const again = new AbortController();
  const lift = abort.hold(() => again.abort());
  try {
    return await openParts(args, {
      over: () => (!finishOnSignal || again.signal.aborted ? abort.signal() : undefined),
      cut: again.signal,
    });
  } finally {
    lift();
  }
}

async function openParts(args: OpenDraftPrsArgs, opening?: Opening): Promise<string[]> {
  const { repo, files, title, body } = args;
  const exec = args.exec ?? runCmd;
  if (files.length === 0) throw new Error(`nothing to commit for ${repo.name}`);
  const sizes = args.sizes ?? (await specSizes(repo, files));
  const parts = packSpecFiles(sizes, args.maxLines);
  if (parts.length <= 1) {
    return [
      await openDraftPr({
        repo,
        files,
        title,
        body,
        exec,
        now: args.now,
        suffix: args.suffixes?.[0],
        baseSha: args.baseSha,
        base: args.base,
        proven: args.proven,
        reverify: args.reverify,
        opening,
      }),
    ];
  }

  const urls: (string | undefined)[] = parts.map(() => undefined);
  // What each part's branch had to say about its base. The second pass rewrites
  // these bodies from scratch, and a note dropped there is a note nobody reads.
  const notes: string[][] = parts.map(() => []);
  const infoFor = (index: number): Parameters<typeof partBody>[1] => ({
    index: index + 1,
    total: parts.length,
    files: parts[index] ?? [],
    siblings: urls,
    ...(args.base ? { into: args.base.name } : {}),
  });
  for (let i = 0; i < parts.length; i += 1) {
    urls[i] = await openDraftPr({
      repo,
      files: pathsOf(parts[i]),
      title: partTitle(title, i + 1, parts.length),
      body: partBody(body, infoFor(i)),
      exec,
      now: args.now,
      suffix: args.suffixes?.[i],
      baseSha: args.baseSha,
      base: args.base,
      proven: args.proven,
      notes: notes[i],
      reverify: args.reverify,
      opening,
    }).catch((err: unknown) => {
      if (err instanceof PrNotOpened) {
        err.urls = urls.slice(0, i) as string[];
        err.opened = parts.slice(0, i).flatMap(pathsOf);
        if (i > 0) err.message += ` Opened before that: ${err.urls.join(", ")}.`;
      }
      throw err;
    });
  }
  for (let i = 0; i < parts.length - 1; i += 1) {
    const url = urls[i];
    // Every PR is open by now. The sibling links are not worth holding up a person who wants to stop.
    if (opening?.over()) break;
    if (url) await updatePrBody({ repo, url, body: [partBody(body, infoFor(i)), ...(notes[i] ?? [])].join("\n\n"), exec, cut: opening?.cut });
  }
  return urls.filter((url): url is string => Boolean(url));
}
