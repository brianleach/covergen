/**
 * Where the pull request of a `--changed-since` run goes, and when it must not
 * be opened.
 *
 * Its tests were proven on a person's own branch, so they go into that branch.
 * covergen's branch is cut from the commit they were proven on, and a push
 * publishes every commit under it. So the remote has to hold that commit
 * already, or a commit nobody pushed would go along, and the sources the tests
 * are for have to be in it as they are in the checkout. That the specs hold only
 * what the run left is checked where they are written and committed, not here.
 */

import { lstatSync } from "node:fs";
import { join } from "node:path";
import { shellWord } from "./git.js";
import { runCmd, uncommittedOf, type CmdExec, type PrBase } from "./pr.js";

/** The branch and commit a run was proven on. No branch on a detached checkout. */
export interface ProvenOn {
  branch?: string;
  baseSha?: string;
}

/** Where the checkout is now. */
export async function provenOn(root: string, exec: CmdExec = runCmd): Promise<ProvenOn> {
  const ask = async (...args: string[]): Promise<string> => {
    const res = await exec("git", args, root);
    return res.exitCode === 0 ? res.stdout.trim() : "";
  };
  const ref = await ask("symbolic-ref", "--quiet", "HEAD");
  const baseSha = await ask("rev-parse", "HEAD");
  return { ...(ref.startsWith("refs/heads/") ? { branch: ref.slice("refs/heads/".length) } : {}), ...(baseSha ? { baseSha } : {}) };
}

/** The branch the pull request goes into, or an error that says what to do first. Pushes nothing and leaves the checkout alone. */
export async function branchBase(root: string, { branch, baseSha }: ProvenOn, exec: CmdExec = runCmd): Promise<PrBase> {
  if (!branch || !baseSha) {
    throw new Error("the checkout was on no branch, so there is none for the pull request to go into. Check out your branch and run the audit again.");
  }
  const ref = `refs/remotes/origin/${branch}`;
  const fetched = await exec("git", ["fetch", "--quiet", "origin", `+refs/heads/${branch}:${ref}`], root);
  if (fetched.exitCode !== 0) {
    const why = (fetched.stderr || fetched.stdout).trim().split("\n")[0] || `exit ${fetched.exitCode}`;
    throw new Error(`the pull request goes into ${branch}, and that branch could not be read from origin: ${why}. Push it first: git push -u origin ${shellWord(branch)}`);
  }
  if ((await exec("git", ["merge-base", "--is-ancestor", baseSha, ref], root)).exitCode !== 0) {
    throw new Error(
      `the pull request goes into ${branch}, and origin/${branch} does not hold ${baseSha.slice(0, 7)}, the commit the tests are proven on. Push it first: git push origin ${shellWord(branch)}`,
    );
  }
  // A push can go somewhere else than a fetch comes from, and that place has to hold the commit too.
  const urls = async (...push: string[]): Promise<string[]> => (await exec("git", ["remote", "get-url", ...push, "--all", "origin"], root)).stdout.split("\n").filter(Boolean);
  const from = await urls();
  for (const url of (await urls("--push")).filter((to) => !from.includes(to))) {
    const there = await exec("git", ["fetch", "--quiet", "--", url, `refs/heads/${branch}`], root);
    if (there.exitCode !== 0 || (await exec("git", ["merge-base", "--is-ancestor", baseSha, "FETCH_HEAD"], root)).exitCode !== 0) {
      throw new Error(
        `origin has a separate address for pushes, and ${branch} there could not be shown to hold ${baseSha.slice(0, 7)}, the commit the tests are proven on. Push it first: git push origin ${shellWord(branch)}`,
      );
    }
  }
  return { name: branch, ref };
}

/**
 * Refuses a spec that is a symbolic link, since git would publish the path it
 * points to, and one that is committed already, since covergen's branch starts
 * before that commit and would not hold it.
 */
export async function requireLooseSpecs(cwd: string, specs: string[]): Promise<void> {
  const links = specs.filter((spec) => lstatSync(join(cwd, spec), { throwIfNoEntry: false })?.isSymbolicLink());
  if (links.length > 0) throw new Error(`${links.join(", ")} ${links.length === 1 ? "is a symbolic link" : "are symbolic links"}, so no pull request can be opened with what the run wrote there`);
  const loose = await uncommittedOf(cwd, specs);
  const committed = specs.filter((spec) => !loose.has(spec));
  if (committed.length > 0) {
    throw new Error(
      `${committed.join(", ")} ${committed.length === 1 ? "is" : "are"} committed already, so a pull request from this run would not hold ${committed.length === 1 ? "it" : "them"}. Push that commit, or take it back to open the pull request.`,
    );
  }
}

/** Refuses when one of these files, relative to `cwd`, is not in that commit as it is in the checkout. */
export async function requireCommitted(cwd: string, baseSha: string | undefined, paths: readonly string[], exec: CmdExec = runCmd): Promise<void> {
  if (paths.length === 0) return;
  const names = [...new Set(paths)];
  const list = async (...args: string[]): Promise<Set<string>> => {
    const res = await exec("git", ["--literal-pathspecs", ...args, "--", ...names], cwd);
    if (res.exitCode !== 0) throw new Error(`git ${args[0]} failed in ${cwd}: ${(res.stderr || res.stdout).trim() || `exit ${res.exitCode}`}`);
    return new Set(res.stdout.split("\0"));
  };
  const sha = baseSha ?? "HEAD";
  const held = await list("ls-tree", "-z", "--name-only", sha);
  const changed = await list("diff", "--name-only", "--relative", "-z", sha);
  const loose = names.filter((p) => !held.has(p) || changed.has(p));
  if (loose.length > 0) {
    throw new Error(
      `${loose.join(", ")} ${loose.length === 1 ? "is" : "are"} not in commit ${sha.slice(0, 7)} as in the checkout, so a pull request would hold tests without the code they test. Commit and push that code before running the audit with --pr.`,
    );
  }
}
