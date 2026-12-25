import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { refreshBase } from "./base.js";
import { runCmd, type CmdExec } from "./pr.js";

async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await runCmd("git", args, cwd);
  if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr || res.stdout}`);
  return res.stdout;
}

const sha = async (cwd: string, rev = "HEAD"): Promise<string> => (await git(cwd, "rev-parse", rev)).trim();

/** A work tree with one commit, a bare remote called origin, and origin/HEAD set. */
async function fixture(): Promise<{ tmp: string; work: string; remote: string }> {
  const tmp = await mkdtemp(join(tmpdir(), "covergen-base-test-"));
  const remote = join(tmp, "remote.git");
  const work = join(tmp, "work");
  await git(tmp, "init", "--bare", "-b", "main", remote);
  await mkdir(join(work, "src"), { recursive: true });
  await git(tmp, "init", "-b", "main", work);
  await git(work, "config", "user.email", "covergen@example.com");
  await git(work, "config", "user.name", "covergen");
  await writeFile(join(work, "src", "a.ts"), "export const a = 1;\n", "utf8");
  await git(work, "add", "--", "src/a.ts");
  await git(work, "commit", "-m", "initial");
  await git(work, "remote", "add", "origin", remote);
  await git(work, "push", "origin", "main");
  await git(work, "remote", "set-head", "origin", "-a");
  return { tmp, work, remote };
}

/** Someone else's merge landing on the default branch, the way one does overnight. */
async function moveOrigin(tmp: string, remote: string, tag: string): Promise<string> {
  const other = join(tmp, `other-${tag}`);
  await git(tmp, "clone", "--quiet", remote, other);
  await git(other, "config", "user.email", "someone@example.com");
  await git(other, "config", "user.name", "someone");
  await writeFile(join(other, "src", "a.ts"), `export const a = 1; // ${tag}\n`, "utf8");
  await git(other, "add", "--", "src/a.ts");
  await git(other, "commit", "-m", `someone else's work ${tag}`);
  await git(other, "push", "origin", "main");
  return sha(other);
}

describe("refreshBase", () => {
  it("fast-forwards a clean checkout to the default branch and reports both commits", async () => {
    const { tmp, work, remote } = await fixture();
    await git(work, "checkout", "-b", "nightly");
    const before = await sha(work);
    const moved = await moveOrigin(tmp, remote, "one");

    const out = await refreshBase({ root: work });

    expect(out).toMatchObject({ refreshed: true, before, after: moved, branch: "nightly", base: "main" });
    expect(await sha(work)).toBe(moved);
  });

  it("leaves a branch holding its own commits alone", async () => {
    const { tmp, work, remote } = await fixture();
    await git(work, "checkout", "-b", "mine");
    await writeFile(join(work, "src", "b.ts"), "export const b = 2;\n", "utf8");
    await git(work, "add", "--", "src/b.ts");
    await git(work, "commit", "-m", "work in progress");
    const before = await sha(work);
    await moveOrigin(tmp, remote, "two");

    const out = await refreshBase({ root: work });

    expect(out.refreshed).toBe(false);
    expect(out.reason).toBe("mine has 1 commit not on origin/main");
    expect(await sha(work)).toBe(before);
  });

  it("leaves a dirty checkout alone, and ignores the state directory when told to", async () => {
    const { tmp, work, remote } = await fixture();
    await moveOrigin(tmp, remote, "three");
    const before = await sha(work);
    await mkdir(join(work, "scratch"), { recursive: true });
    await writeFile(join(work, "scratch", "state.json"), "{}", "utf8");
    await writeFile(join(work, "src", "a.ts"), "export const a = 3;\n", "utf8");

    const dirty = await refreshBase({ root: work, ignore: ["scratch"] });
    expect(dirty.refreshed).toBe(false);
    expect(dirty.reason).toContain("checkout is dirty (src/a.ts");
    expect(await sha(work)).toBe(before);

    // The same checkout with only the state directory dirty is refreshable.
    await git(work, "checkout", "--", "src/a.ts");
    const clean = await refreshBase({ root: work, ignore: ["scratch"] });
    expect(clean.refreshed).toBe(true);
  });

  it.each(["src/a.ts", "local.env"])("keeps %s when a person writes it after the checkout was seen clean", async (path) => {
    const { tmp, work, remote } = await fixture();
    await moveOrigin(tmp, remote, "late");
    const other = join(tmp, "other-late");
    await writeFile(join(other, "local.env"), "theirs\n");
    await git(other, "add", "--", "local.env");
    await git(other, "commit", "-q", "-m", "env");
    await git(other, "push", "-q", "origin", "main");
    await writeFile(join(work, ".git", "info", "exclude"), "local.env\n");
    // A stash would take the edit out of the checkout and may not fit back.
    await git(work, "config", "merge.autoStash", "true");
    const before = await sha(work);
    const exec: CmdExec = async (command, args, cwd) => {
      if (args[0] === "rev-list") await writeFile(join(work, path), "mine\n");
      return runCmd(command, args, cwd);
    };

    const out = await refreshBase({ root: work, exec });

    expect(out).toMatchObject({ refreshed: false, reason: expect.stringContaining("git merge --ff-only origin/main failed") });
    expect(await readFile(join(work, path), "utf8")).toBe("mine\n");
    expect(await sha(work)).toBe(before);
  });

  it.each([
    ["a file in the place of a new folder", "private/x.txt", "private"],
    ["a folder in the place of a new file", "private", "private/mine.txt"],
  ])("keeps %s, ignored by git", async (_what, theirs, mine) => {
    const { tmp, work, remote } = await fixture();
    await moveOrigin(tmp, remote, "late");
    const other = join(tmp, "other-late");
    for (const [root, path, text] of [[other, theirs, "theirs\n"], [work, mine, "mine\n"]] as const) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), text);
    }
    await git(other, "add", "-A");
    await git(other, "commit", "-q", "-m", "private");
    await git(other, "push", "-q", "origin", "main");
    await writeFile(join(work, ".git", "info", "exclude"), "private\n");
    const before = await sha(work);

    expect(await refreshBase({ root: work })).toMatchObject({ refreshed: false, reason: expect.stringContaining("git merge --ff-only origin/main failed") });
    expect(await readFile(join(work, mine), "utf8")).toBe("mine\n");
    expect(await sha(work)).toBe(before);
  });

  it("moves the branch when its merge options say to squash", async () => {
    const { tmp, work, remote } = await fixture();
    const moved = await moveOrigin(tmp, remote, "squash");
    await git(work, "config", "branch.main.mergeOptions", "--squash");
    expect(await refreshBase({ root: work })).toMatchObject({ refreshed: true, after: moved });
    expect(await sha(work)).toBe(moved);
    expect(await git(work, "status", "--porcelain")).toBe("");
  });

  it("stashes no edit when the branch's merge options say to", async () => {
    const { tmp, work, remote } = await fixture();
    await moveOrigin(tmp, remote, "stash");
    await git(work, "config", "branch.main.mergeOptions", "--autostash");
    const exec: CmdExec = async (command, args, cwd) => {
      if (args[0] === "rev-list") await writeFile(join(work, "src", "a.ts"), "mine\n");
      return runCmd(command, args, cwd);
    };
    expect(await refreshBase({ root: work, exec })).toMatchObject({ refreshed: false });
    expect(await readFile(join(work, "src", "a.ts"), "utf8")).toBe("mine\n");
    expect(await git(work, "stash", "list")).toBe("");
  });

  it("does nothing when the switch is off, and nothing when the checkout is already current", async () => {
    const { tmp, work, remote } = await fixture();
    const moved = await moveOrigin(tmp, remote, "four");

    const off = await refreshBase({ root: work, enabled: false });
    expect(off).toMatchObject({ refreshed: false, reason: "refresh_base: false" });
    expect(await sha(work)).not.toBe(moved);

    expect((await refreshBase({ root: work })).refreshed).toBe(true);
    const again = await refreshBase({ root: work });
    expect(again).toMatchObject({ refreshed: false, reason: "already at origin/main" });
  });

  it("reports rather than throws when the directory is not a checkout", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "covergen-base-test-"));
    const out = await refreshBase({ root: tmp });
    expect(out).toMatchObject({ refreshed: false, before: "", after: "", reason: "no commit to refresh from" });
  });

  it("reports rather than throws when there is no remote to refresh from", async () => {
    const { work } = await fixture();
    await git(work, "remote", "remove", "origin");
    const out = await refreshBase({ root: work });
    expect(out.refreshed).toBe(false);
    expect(out.reason).toMatch(/git fetch origin failed|no origin\/main to refresh from/);
  });
});
