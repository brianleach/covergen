/**
 * Re-running the accepted specs on a default branch that moved while the run
 * gated them. The PR branch is still cut from the commit the tests were proven
 * on; this only tells the reviewer whether they also pass on the newer commit.
 *
 * It works in the run's own checkout, which already has every dependency the
 * runner needs: the accepted specs go into a temporary commit on a detached
 * HEAD, that commit is rebased onto the moved default branch, each spec runs on
 * its own, and the checkout goes back to the swept commit with the specs as
 * uncommitted files again. The branch the checkout was on never moves.
 *
 * A person can be at work in that checkout. So nothing here forces: every move is
 * a plain checkout, which refuses where a forced one wipes, and the re-run is
 * skipped once a tracked file that is not one of the specs is changed or staged.
 * When git refuses the way back, the checkout stays where it is and `NotBack` says so.
 */

import { existsSync } from "node:fs";
import { join, posix } from "node:path";
import { gitLine } from "./git.js";
import type { CmdExec } from "./pr.js";
import type { RunResult } from "./types.js";

export interface FailedSpec {
  spec: string;
  /** The first assertion line of the failure, or why the spec could not run. */
  line: string;
}

/** What the report records as `repos[].reverify`. */
export interface Reverify {
  /** The default-branch commit the specs were re-run on. */
  base: string;
  failed: FailedSpec[];
  /** Why the specs were not re-run at all. */
  skipped?: string;
}

export interface ReverifyOptions {
  /** The runner's per-spec test command, the one the gate uses. */
  runSpec: (spec: string) => Promise<RunResult>;
  /** sweep.reverify_max_commits: more drift than this skips the re-run. */
  maxCommits: number;
  /** True once the run is past its wall-clock ceiling. */
  pastDeadline: () => boolean;
  /** Each PR's outcome is pushed here, so a split run reports every part. */
  results: Reverify[];
}

export interface ReverifyArgs {
  root: string;
  cwd: string;
  /** Spec paths relative to cwd. */
  files: string[];
  /** The moved default branch, already fetched. */
  baseRef: string;
  runSpec: ReverifyOptions["runSpec"];
  exec: CmdExec;
}

/** Temporary commits and checkouts must not depend on the machine's identity or hooks. */
const COMMIT = ["-c", "user.name=covergen", "-c", "user.email=covergen@localhost", "-c", "core.hooksPath=/dev/null"];
/** Nor may a rebase put a person's edits in a stash or move a branch of theirs, whatever they configured. */
const REBASE = [...COMMIT, "-c", "rebase.autoStash=false", "-c", "rebase.updateRefs=false", "rebase"];

/** The re-run would have to move a person's work, so it does not happen. */
class InTheWay extends Error {}

/** What to do when git refuses to leave a commit because of a person's edit. */
export const STASH_HINT = "If git refuses because of a file you changed, run git stash before it and git stash pop --index after it.";

/** The checkout is still where the re-run took it, since going back would lose a person's work. */
export class NotBack extends Error {
  constructor(
    message: string,
    /** Commands that bring the checkout and the specs back, in order. */
    readonly steps: string[],
  ) {
    super(message);
    this.name = "NotBack";
  }
}

async function must(exec: CmdExec, args: string[], cwd: string): Promise<string> {
  const res = await exec("git", args, cwd);
  if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${(res.stderr || res.stdout).trim()}`);
  return res.stdout;
}

/** The line a reviewer needs from a failing run: its first assertion, else its last word. */
export function firstAssertion(res: RunResult): string {
  const lines = `${res.stdout}\n${res.stderr}`.split("\n").map((l) => l.trim()).filter(Boolean);
  const hit = lines.find((l) => /assert|expect|Error\b|FAIL/.test(l)) ?? lines.at(-1) ?? `exit ${res.exitCode}`;
  return hit.slice(0, 200);
}

/** Where covergen last put HEAD. Anywhere else, a person moved it. */
interface Place {
  at?: string;
}

/**
 * Commit `files` from `from` on top of the swept commit and rebase that commit
 * onto the base. Returns the specs whose changes conflicted, which is empty when
 * the rebase went through and HEAD now holds every spec on the moved base.
 */
async function rebaseSpecs(args: ReverifyArgs, swept: string, from: string, files: string[], place: Place): Promise<string[]> {
  const { exec, cwd } = args;
  await must(exec, [...COMMIT, "checkout", "-q", "--detach", swept], cwd);
  place.at = swept;
  await must(exec, [...COMMIT, "checkout", from, "--", ...files], cwd);
  await must(exec, [...COMMIT, "commit", "-q", "--no-verify", "-m", "covergen: re-verify (temporary)", "--", ...files], cwd);
  const rebased = await exec("git", [...REBASE, "-q", args.baseRef], cwd);
  place.at = (await must(exec, ["rev-parse", "HEAD"], cwd)).trim();
  if (rebased.exitCode === 0) return [];
  const unmerged = await exec("git", ["diff", "--name-only", "--relative", "--diff-filter=U"], cwd);
  // Not --abort, which resets every tracked file: only the specs hold a half merged state.
  await exec("git", ["rebase", "--quit"], cwd);
  await must(exec, [...COMMIT, "checkout", from, "--", ...files], cwd);
  await must(exec, [...COMMIT, "checkout", "-q", "--detach", from], cwd);
  place.at = from;
  const conflicted = unmerged.stdout.split("\n").map((l) => l.trim()).filter((l) => files.includes(l));
  if (conflicted.length > 0) return conflicted;
  await refuseIfInTheWay(args);
  // A rebase that stopped without naming a spec cannot be narrowed further.
  return files;
}

/** Throws when a tracked file other than the specs is changed or staged. */
async function refuseIfInTheWay(args: ReverifyArgs): Promise<void> {
  const prefix = (await must(args.exec, ["rev-parse", "--show-prefix"], args.cwd)).trim();
  const specs = new Set(args.files.map((f) => posix.join(prefix, f)));
  const status = await must(args.exec, ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=no"], args.root);
  const theirs = status.split("\0").filter(Boolean).map((l) => l.slice(3)).filter((f) => !specs.has(f));
  if (theirs.length > 0) throw new InTheWay(`${theirs.join(", ")} ${theirs.length === 1 ? "is" : "are"} changed or staged in the checkout`);
}

/** Throws when the base brings a file that is here untracked, ignored ones included, which git may overwrite. */
async function refuseIfOverwritten(args: ReverifyArgs, swept: string, base: string): Promise<void> {
  const added = await must(args.exec, ["diff", "--name-only", "-z", "--no-renames", "--diff-filter=A", swept, base], args.root);
  const prefix = (await must(args.exec, ["rev-parse", "--show-prefix"], args.cwd)).trim();
  const specs = new Set(args.files.map((f) => posix.join(prefix, f)));
  const here = added.split("\0").filter((f) => f && !specs.has(f) && existsSync(join(args.root, f)));
  if (here.length > 0) throw new InTheWay(`the new base adds ${here.join(", ")}, which is in the checkout untracked`);
}

/**
 * Re-run each accepted spec on the moved base. HEAD is the swept commit. The checkout
 * ends on that commit, on the branch it started on, with every spec back in the working
 * tree, also when git fails. Only when a person's work is in the way it stays where it
 * is, and this throws `NotBack`.
 */
export async function reverifyOnBase(args: ReverifyArgs): Promise<Reverify> {
  const { exec, root, cwd, files } = args;
  const base = (await must(exec, ["rev-parse", args.baseRef], root)).trim();
  const swept = (await must(exec, ["rev-parse", "HEAD"], root)).trim();
  const head = await exec("git", ["symbolic-ref", "-q", "HEAD"], root);
  const startedOn = head.exitCode === 0 ? head.stdout.trim() : "";
  const place: Place = {};
  let held: string | undefined;

  const goBack = async (): Promise<void> => {
    if (!place.at) return;
    const now = (await must(exec, ["rev-parse", "HEAD"], root)).trim();
    const attached = (await exec("git", ["symbolic-ref", "-q", "HEAD"], root)).exitCode === 0;
    const toStart = gitLine(root, "checkout", ...(startedOn ? [startedOn.replace("refs/heads/", "")] : ["--detach", swept]));
    const steps = [...(attached ? [] : [toStart]), ...(held ? [gitLine(cwd, "restore", `--source=${held}`, "--", ...files)] : [])];
    if (now !== place.at || attached) {
      const keep = attached ? "" : `. HEAD is detached there, so keep what you committed with: git branch <name> ${now.slice(0, 12)}`;
      throw new NotBack(`you moved the checkout to ${now.slice(0, 12)} while the tests were re-run on the new base, so it was left there${keep}`, steps);
    }
    if (held) {
      const back = await exec("git", [...COMMIT, "checkout", "-q", "--detach", held], root);
      if (back.exitCode !== 0) {
        throw new NotBack(
          `the checkout could not go back after the tests were re-run on the new base: ${(back.stderr || back.stdout).trim()}. ` +
            `To get back, run the commands printed for it. ${STASH_HINT} HEAD is detached at ${now.slice(0, 12)}`,
          steps,
        );
      }
    }
    // Back to the swept commit, with the specs uncommitted in the working tree
    // exactly as the run wrote them, and HEAD re-attached to its branch. Only the
    // specs leave the index: what a person staged meanwhile stays staged.
    await exec("git", ["reset", "-q", "--soft", swept], root);
    await exec("git", ["reset", "-q", "--", ...files], cwd);
    if (startedOn) await exec("git", ["symbolic-ref", "HEAD", startedOn], root);
  };

  const failed: FailedSpec[] = [];
  try {
    await refuseIfInTheWay(args);
    await refuseIfOverwritten(args, swept, base);
    // Every spec as the run left it, committed once so each attempt and the
    // final restore read from one place instead of the working tree.
    await must(exec, [...COMMIT, "checkout", "-q", "--detach"], root);
    place.at = swept;
    await must(exec, ["add", "--", ...files], cwd);
    await must(exec, [...COMMIT, "commit", "-q", "--no-verify", "-m", "covergen: accepted specs (temporary)", "--", ...files], cwd);
    held = (await must(exec, ["rev-parse", "HEAD"], root)).trim();
    place.at = held;

    let pending = files;
    while (pending.length > 0) {
      const conflicted = await rebaseSpecs(args, swept, held, pending, place);
      if (conflicted.length === 0) break;
      for (const spec of conflicted) failed.push({ spec, line: `rebase conflict on ${base.slice(0, 7)}` });
      pending = pending.filter((f) => !conflicted.includes(f));
    }
    for (const spec of pending) {
      const res = await args.runSpec(spec);
      // An edit made meanwhile was part of what the spec ran against.
      await refuseIfInTheWay(args);
      if (!res.ok) failed.push({ spec, line: firstAssertion(res) });
    }
    return { base, failed };
  } catch (err) {
    if (!(err instanceof InTheWay)) throw err;
    return { base, failed: [], skipped: `the specs were not re-run there, because ${err.message}` };
  } finally {
    await goBack();
  }
}

/** The PR body line for one outcome. */
export function reverifyNote(r: Reverify): string {
  if (r.skipped) return `Not re-verified on the moved base: ${r.skipped}.`;
  if (r.failed.length === 0) return `All accepted specs re-verified on ${r.base.slice(0, 7)}.`;
  return [
    `Re-run on ${r.base.slice(0, 7)}, ${r.failed.length} spec${r.failed.length === 1 ? "" : "s"} failed. ` +
      "The tests here passed on the commit this branch is cut from; rebase and fix these before merging:",
    ...r.failed.map((f) => `- \`${f.spec}\`: ${f.line}`),
  ].join("\n");
}
