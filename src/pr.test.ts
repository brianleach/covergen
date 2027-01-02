import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { watchForAbort } from "./abort.js";
import { assertBranch, branchName, defaultBranch, dirtyPaths, openDraftPr, openDraftPrs, PrNotOpened, runCmd, withoutLocalPaths, type CmdExec } from "./pr.js";
import { NotBack, reverifyOnBase, type Reverify } from "./reverify.js";
import type { RepoConfig, RunResult } from "./types.js";

const originalPath = process.env.PATH;

afterEach(() => {
  vi.restoreAllMocks();
  process.env.PATH = originalPath;
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await runCmd("git", args, cwd);
  if (res.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${res.stderr || res.stdout}`);
  return res.stdout;
}

/** A work tree with one commit, a bare remote called origin, and origin/HEAD set. */
async function fixture(): Promise<{ tmp: string; work: string; ghLog: string; bodyLog: string }> {
  const tmp = await mkdtemp(join(tmpdir(), "covergen-pr-test-"));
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

  // A fake gh on PATH: the real one would need a network and a login. It logs
  // its arguments, keeps a copy of every body file it was handed, and numbers
  // the PRs it creates so a multi-part run gets distinct URLs.
  const bin = join(tmp, "bin");
  const ghLog = join(tmp, "gh-args.txt");
  const bodyLog = join(tmp, "gh-bodies.md");
  const countFile = join(tmp, "gh-count.txt");
  await mkdir(bin, { recursive: true });
  await writeFile(
    join(bin, "gh"),
    [
      "#!/bin/sh",
      `for arg in "$@"; do echo "$arg" >> ${JSON.stringify(ghLog)}; done`,
      'prev=""',
      `for arg in "$@"; do if [ "$prev" = "--body-file" ]; then cat "$arg" >> ${JSON.stringify(bodyLog)}; fi; prev="$arg"; done`,
      'if [ "$2" = "create" ]; then',
      `  n=$(cat ${JSON.stringify(countFile)} 2>/dev/null || echo 0)`,
      "  n=$((n + 1))",
      `  echo "$n" > ${JSON.stringify(countFile)}`,
      '  echo "https://github.com/example/repo/pull/$n"',
      "fi",
      "",
    ].join("\n"),
    "utf8",
  );
  await chmod(join(bin, "gh"), 0o755);
  process.env.PATH = `${bin}:${originalPath ?? ""}`;
  return { tmp, work, ghLog, bodyLog };
}

function repoAt(root: string): RepoConfig {
  return { name: "fixture", root, runner: "vitest", cwd: root, sources: ["src/**/*.ts"], specPath: (rel) => rel };
}

describe("branchName and assertBranch", () => {
  it("stamps the date and refuses anything outside covergen/", () => {
    expect(branchName(new Date(2026, 8, 9), "abc123")).toBe("covergen/20260909-abc123");
    expect(() => assertBranch("covergen/20260909-abc123")).not.toThrow();
    expect(() => assertBranch("main")).toThrow(/must start with covergen\//);
  });
});

describe("dirtyPaths", () => {
  it("lists modified and untracked files, minus the ignored prefixes", async () => {
    const { work } = await fixture();
    await writeFile(join(work, "src", "a.ts"), "export const a = 2;\n", "utf8");
    // Not the real state dir name: many machines have that one in a global
    // gitignore, and this has to assert the filter, not the machine.
    await mkdir(join(work, "scratch"), { recursive: true });
    await writeFile(join(work, "scratch", "state.json"), "{}", "utf8");
    expect(await dirtyPaths(work)).toEqual(expect.arrayContaining(["src/a.ts", "scratch/"]));
    expect(await dirtyPaths(work, ["scratch"])).toEqual(["src/a.ts"]);
  });
});

describe("defaultBranch", () => {
  it("reads origin/HEAD and prefers the remote tracking ref", async () => {
    const { work } = await fixture();
    expect(await defaultBranch(work)).toEqual({ name: "main", ref: "origin/main" });
  });

  it("falls back to main when no origin/HEAD is set", async () => {
    const { work } = await fixture();
    await git(work, "remote", "remove", "origin");
    expect(await defaultBranch(work)).toEqual({ name: "main", ref: "main" });
  });
});

describe("openDraftPr", () => {
  it("commits the named specs, pushes a covergen branch, opens a draft PR, and restores the branch", async () => {
    const { work, ghLog } = await fixture();
    await writeFile(join(work, "src", "a.test.ts"), "// generated\n", "utf8");
    await writeFile(join(work, "unrelated.txt"), "not covergen's\n", "utf8");

    const url = await openDraftPr({
      repo: repoAt(work),
      files: ["src/a.test.ts"],
      title: "covergen: 1 test accepted in fixture",
      body: "# body\n",
      now: new Date(2026, 8, 9),
      suffix: "abc123",
    });

    expect(url).toBe("https://github.com/example/repo/pull/1");
    const branch = "covergen/20260909-abc123";
    expect(await git(work, "ls-remote", "--heads", "origin")).toContain(`refs/heads/${branch}`);
    const committed = await git(work, "show", "--name-only", "--format=", `origin/${branch}`);
    expect(committed.trim()).toBe("src/a.test.ts");
    expect(await git(work, "rev-parse", "--abbrev-ref", "HEAD")).toContain("main");
    // The file it did not name is still an uncommitted local change.
    expect(await dirtyPaths(work)).toEqual(["unrelated.txt"]);

    const ghArgs = (await readFile(ghLog, "utf8")).split("\n");
    expect(ghArgs).toEqual(expect.arrayContaining(["pr", "create", "--draft", "--base", "main", "--head", branch]));
  });

  it("refuses to run with nothing to commit", async () => {
    const { work } = await fixture();
    await expect(openDraftPr({ repo: repoAt(work), files: [], title: "t", body: "b" })).rejects.toThrow(
      /nothing to commit/,
    );
  });
});

describe("openDraftPrs", () => {
  it("opens one PR when the accepted specs fit under the ceiling", async () => {
    const { work } = await fixture();
    await writeFile(join(work, "src", "a.test.ts"), "// generated\n", "utf8");
    const urls = await openDraftPrs({
      repo: repoAt(work),
      files: ["src/a.test.ts"],
      title: "covergen: 1 test accepted in fixture",
      body: "# body\n",
      maxLines: 600,
      now: new Date(2026, 8, 9),
      suffixes: ["abc123"],
    });
    expect(urls).toEqual(["https://github.com/example/repo/pull/1"]);
    const committed = await git(work, "show", "--name-only", "--format=", "origin/covergen/20260909-abc123");
    expect(committed.trim()).toBe("src/a.test.ts");
  });

  it("splits an oversized run into independent part PRs that link each other", async () => {
    const { work, bodyLog } = await fixture();
    for (const name of ["a", "b", "c"]) await writeFile(join(work, "src", `${name}.test.ts`), "// generated\n", "utf8");

    const urls = await openDraftPrs({
      repo: repoAt(work),
      files: ["src/a.test.ts", "src/b.test.ts", "src/c.test.ts"],
      title: "covergen: 3 tests accepted in fixture",
      body: "# body\n",
      maxLines: 600,
      // 400 + 400 does not fit, 400 + 100 does, so the parts are [a] and [b, c].
      sizes: [
        { path: "src/a.test.ts", lines: 400 },
        { path: "src/b.test.ts", lines: 400 },
        { path: "src/c.test.ts", lines: 100 },
      ],
      now: new Date(2026, 8, 9),
      suffixes: ["p1", "p2"],
    });

    expect(urls).toEqual(["https://github.com/example/repo/pull/1", "https://github.com/example/repo/pull/2"]);
    // Each part carries only its own files, and each is branched from the
    // default branch rather than from the part before it, so either can merge
    // alone and in either order.
    const first = await git(work, "show", "--name-only", "--format=", "origin/covergen/20260909-p1");
    const second = await git(work, "show", "--name-only", "--format=", "origin/covergen/20260909-p2");
    expect(first.trim().split("\n")).toEqual(["src/a.test.ts"]);
    expect(second.trim().split("\n")).toEqual(["src/b.test.ts", "src/c.test.ts"]);
    for (const branch of ["p1", "p2"]) {
      const parent = await git(work, "rev-parse", `origin/covergen/20260909-${branch}^`);
      expect(parent.trim()).toBe((await git(work, "rev-parse", "origin/main")).trim());
    }
    // The message each part committed names its own part and its own files.
    expect(await git(work, "log", "-1", "--format=%B", "origin/covergen/20260909-p1")).toContain("(part 1 of 2)");
    expect(await git(work, "log", "-1", "--format=%B", "origin/covergen/20260909-p2")).toContain("`src/c.test.ts` (100 lines)");

    // Part 1 was opened before part 2 existed, so the edit pass is what gives it
    // the sibling link.
    const bodies = await readFile(bodyLog, "utf8");
    expect(bodies).toContain("- part 2: not opened yet");
    expect(bodies).toContain("- part 2: https://github.com/example/repo/pull/2");
    expect(bodies).toContain("- part 1: https://github.com/example/repo/pull/1");
  });
});

it("reports the command, cwd and last five stderr lines when a git command fails", async () => {
  const exec = async () => ({ stdout: "ignored", stderr: "l1\nl2\nl3\nl4\nl5\nl6\n", exitCode: 128 });
  await expect(dirtyPaths("/repo", [], exec)).rejects.toMatchObject({
    message: "git -c core.quotepath=false status --porcelain failed in /repo: l2\nl3\nl4\nl5\nl6",
  });
});

it("falls back to stdout, then to the exit code, when a failing command says nothing on stderr", async () => {
  const fromStdout = async () => ({ stdout: "fatal: not a git repository\n", stderr: "", exitCode: 128 });
  await expect(dirtyPaths("/repo", [], fromStdout)).rejects.toMatchObject({
    message: "git -c core.quotepath=false status --porcelain failed in /repo: fatal: not a git repository",
  });
  const silent = async () => ({ stdout: "", stderr: "  \n", exitCode: 3 });
  await expect(dirtyPaths("/repo", [], silent)).rejects.toMatchObject({
    message: "git -c core.quotepath=false status --porcelain failed in /repo: exit 3",
  });
});

/**
 * The night the PR step branched from origin/main re-resolved at PR time, found
 * modified files in the checkout, and left thirty proven tests on disk with no
 * PR. Both halves of that are covered here against a real git remote.
 */
describe("openDraftPr and a base that moved under it", () => {
  /** git for real, gh faked, with the body the PR would have been opened with. */
  function watcher() {
    let body = "";
    const exec = async (command: string, args: string[], cwd: string) => {
      if (command !== "gh") return runCmd(command, args, cwd);
      const at = args.indexOf("--body-file");
      body = at === -1 ? "" : await readFile(args[at + 1] as string, "utf8");
      return { stdout: "https://github.com/example/repo/pull/7\n", stderr: "", exitCode: 0 };
    };
    return { exec, body: () => body };
  }

  /** Someone else's commit landing on the default branch while the run gates. */
  async function moveOrigin(tmp: string, file: string): Promise<void> {
    const other = join(tmp, `other-${file.replace(/\W/g, "")}`);
    await git(tmp, "clone", "--quiet", join(tmp, "remote.git"), other);
    await git(other, "config", "user.email", "someone@example.com");
    await git(other, "config", "user.name", "someone");
    await writeFile(join(other, file), "// someone else\n", "utf8");
    await git(other, "add", "--", file);
    await git(other, "commit", "-m", "someone else's merge");
    await git(other, "push", "origin", "main");
  }

  it("cuts the branch from the commit the tests were proven on and says how far the base moved", async () => {
    const { tmp, work } = await fixture();
    const proved = (await git(work, "rev-parse", "HEAD")).trim();
    await moveOrigin(tmp, "src/theirs.ts");
    await writeFile(join(work, "src", "a.test.ts"), "// generated\n", "utf8");
    const gh = watcher();

    const url = await openDraftPr({
      repo: repoAt(work),
      files: ["src/a.test.ts"],
      title: "covergen: 1 test accepted in fixture",
      body: "# body\n",
      now: new Date(2026, 8, 9),
      suffix: "base01",
      baseSha: proved,
      exec: gh.exec,
    });

    expect(url).toBe("https://github.com/example/repo/pull/7");
    const branch = "covergen/20260909-base01";
    // The parent of the pushed commit is the swept commit, not the moved tip.
    expect((await git(work, "rev-parse", `origin/${branch}^`)).trim()).toBe(proved);
    expect((await git(work, "rev-parse", "origin/main")).trim()).not.toBe(proved);
    expect(gh.body()).toContain("Base moved by 1 commit during the run");
    expect(gh.body()).toContain(proved.slice(0, 7));
  });

  it("branches from HEAD rather than losing the tests when the swept commit cannot be checked out", async () => {
    const { tmp, work } = await fixture();
    const head = (await git(work, "rev-parse", "HEAD")).trim();
    // A commit on the same tracked file the checkout has modified: moving to it
    // would overwrite the local change, so git refuses the branch outright.
    await moveOrigin(tmp, "src/a.ts");
    await git(work, "fetch", "origin");
    const moved = (await git(work, "rev-parse", "origin/main")).trim();
    await writeFile(join(work, "src", "a.ts"), "export const a = 99;\n", "utf8");
    await writeFile(join(work, "src", "a.test.ts"), "// generated\n", "utf8");
    const gh = watcher();

    const url = await openDraftPr({
      repo: repoAt(work),
      files: ["src/a.test.ts"],
      title: "covergen: 1 test accepted in fixture",
      body: "# body\n",
      now: new Date(2026, 8, 9),
      suffix: "base02",
      baseSha: moved,
      exec: gh.exec,
    });

    expect(url).toBe("https://github.com/example/repo/pull/7");
    const branch = "covergen/20260909-base02";
    expect((await git(work, "rev-parse", `origin/${branch}^`)).trim()).toBe(head);
    const committed = await git(work, "show", "--name-only", "--format=", `origin/${branch}`);
    expect(committed.trim()).toBe("src/a.test.ts");
    expect(gh.body()).toContain(`Branched from HEAD rather than ${moved}: \`git checkout -b\` refused that commit. The tests here`);
    // The local edit that caused it is still exactly where the run left it.
    expect(await readFile(join(work, "src", "a.ts"), "utf8")).toBe("export const a = 99;\n");
  });

  it("gives every part of a split run the same base, and keeps the note through the sibling edit", async () => {
    const { tmp, work, bodyLog } = await fixture();
    const proved = (await git(work, "rev-parse", "HEAD")).trim();
    await moveOrigin(tmp, "src/theirs.ts");
    for (const name of ["a", "b"]) await writeFile(join(work, "src", `${name}.test.ts`), "// generated\n", "utf8");

    const urls = await openDraftPrs({
      repo: repoAt(work),
      files: ["src/a.test.ts", "src/b.test.ts"],
      title: "covergen: 2 tests accepted in fixture",
      body: "# body\n",
      maxLines: 600,
      sizes: [
        { path: "src/a.test.ts", lines: 400 },
        { path: "src/b.test.ts", lines: 400 },
      ],
      now: new Date(2026, 8, 9),
      suffixes: ["q1", "q2"],
      baseSha: proved,
    });

    expect(urls).toHaveLength(2);
    for (const suffix of ["q1", "q2"]) {
      expect((await git(work, "rev-parse", `origin/covergen/20260909-${suffix}^`)).trim()).toBe(proved);
    }
    // Three bodies are written: one per part as it opens, and part one again
    // once part two's URL exists. The note has to survive that rewrite.
    const bodies = await readFile(bodyLog, "utf8");
    expect(bodies.match(/Base moved by 1 commit during the run/g)).toHaveLength(3);
  });
});

/**
 * The accepted specs re-run on a default branch that moved during the run,
 * against a real git remote. Whatever happens, the checkout has to end on the
 * swept commit, on its branch, with the specs as the run left them.
 */
describe("openDraftPr re-verifying on a moved base", () => {
  const passed: RunResult = { ok: true, exitCode: 0, stdout: "", stderr: "", durationMs: 1 };

  /** git for real, gh faked, keeping the title and body the PR was opened with. */
  function watcher() {
    const seen = { title: "", body: "" };
    const exec = async (command: string, args: string[], cwd: string) => {
      if (command !== "gh") return runCmd(command, args, cwd);
      seen.title = args[args.indexOf("--title") + 1] ?? "";
      seen.body = await readFile(args[args.indexOf("--body-file") + 1] as string, "utf8");
      return { stdout: "https://github.com/example/repo/pull/7\n", stderr: "", exitCode: 0 };
    };
    return { exec, seen };
  }

  async function moveOrigin(tmp: string, file: string): Promise<string> {
    const other = join(tmp, "other");
    await git(tmp, "clone", "--quiet", join(tmp, "remote.git"), other);
    await git(other, "config", "user.email", "someone@example.com");
    await git(other, "config", "user.name", "someone");
    await writeFile(join(other, file), "// someone else\n", "utf8");
    await git(other, "add", "--", file);
    await git(other, "commit", "-m", "someone else's merge");
    await git(other, "push", "origin", "main");
    return (await git(other, "rev-parse", "HEAD")).trim();
  }

  async function expectSwept(work: string, proved: string): Promise<void> {
    expect((await git(work, "rev-parse", "HEAD")).trim()).toBe(proved);
    expect((await git(work, "symbolic-ref", "HEAD")).trim()).toBe("refs/heads/main");
  }

  async function open(
    work: string,
    files: string[],
    runSpec: (spec: string) => Promise<RunResult>,
    maxCommits = 200,
    pastDeadline = false,
  ) {
    const gh = watcher();
    const results: Reverify[] = [];
    const url = await openDraftPr({
      repo: repoAt(work),
      files,
      title: "covergen: tests accepted in fixture",
      body: "# body\n",
      now: new Date(2026, 8, 9),
      suffix: "rv",
      baseSha: (await git(work, "rev-parse", "HEAD")).trim(),
      exec: gh.exec,
      reverify: { runSpec, maxCommits, pastDeadline: () => pastDeadline, results },
    });
    return { url, seen: gh.seen, results };
  }

  it("re-runs nothing when the base did not move", async () => {
    const { work } = await fixture();
    await writeFile(join(work, "src", "a.test.ts"), "// generated\n", "utf8");
    const runSpec = vi.fn(async () => passed);

    const { seen, results } = await open(work, ["src/a.test.ts"], runSpec);

    expect(runSpec).not.toHaveBeenCalled();
    expect(results).toEqual([]);
    expect(seen.title).toBe("covergen: tests accepted in fixture");
    expect(seen.body).not.toContain("re-verified");
  });

  it("runs each spec on the moved base and says so when all pass", async () => {
    const { tmp, work } = await fixture();
    const proved = (await git(work, "rev-parse", "HEAD")).trim();
    const moved = await moveOrigin(tmp, "src/theirs.ts");
    await writeFile(join(work, "src", "a.test.ts"), "// generated\n", "utf8");
    const onBase: string[] = [];
    const runSpec = vi.fn(async (spec: string) => {
      onBase.push((await git(work, "rev-parse", "HEAD^")).trim(), await readFile(join(work, spec), "utf8"));
      return passed;
    });

    const { seen, results } = await open(work, ["src/a.test.ts"], runSpec);

    expect(onBase).toEqual([moved, "// generated\n"]);
    expect(results).toEqual([{ base: moved, failed: [] }]);
    expect(seen.title).toBe("covergen: tests accepted in fixture");
    expect(seen.body).toContain("Base moved by 1 commit during the run");
    expect(seen.body).toContain(`re-verified on ${moved.slice(0, 7)}`);
    // The PR branch is still cut from the swept commit and holds the spec.
    expect((await git(work, "rev-parse", "origin/covergen/20260909-rv^")).trim()).toBe(proved);
    expect(await git(work, "show", "origin/covergen/20260909-rv:src/a.test.ts")).toBe("// generated\n");
    await expectSwept(work, proved);
  });

  it("opens the PR as needs rebase and names the spec that failed on the moved base", async () => {
    const { tmp, work } = await fixture();
    const moved = await moveOrigin(tmp, "src/theirs.ts");
    for (const name of ["a", "b"]) await writeFile(join(work, "src", `${name}.test.ts`), "// generated\n", "utf8");
    const runSpec = async (spec: string): Promise<RunResult> =>
      spec === "src/b.test.ts"
        ? { ...passed, ok: false, exitCode: 1, stdout: " FAIL src/b.test.ts\nAssertionError: expected 1 to be 2\n" }
        : passed;

    const { url, seen, results } = await open(work, ["src/a.test.ts", "src/b.test.ts"], runSpec);

    expect(url).toBe("https://github.com/example/repo/pull/7");
    expect(seen.title).toBe("needs rebase: covergen: tests accepted in fixture");
    expect(seen.body).toContain("- `src/b.test.ts`: FAIL src/b.test.ts");
    expect(results).toEqual([{ base: moved, failed: [{ spec: "src/b.test.ts", line: "FAIL src/b.test.ts" }] }]);
    // Both specs are still in the PR: a failure on the new base loses nothing.
    const committed = await git(work, "show", "--name-only", "--format=", "origin/covergen/20260909-rv");
    expect(committed.trim().split("\n").sort()).toEqual(["src/a.test.ts", "src/b.test.ts"]);
  });

  it("quotes a failure without the paths of this machine", async () => {
    const { tmp, work } = await fixture();
    await moveOrigin(tmp, "src/theirs.ts");
    await writeFile(join(work, "src", "a.test.ts"), "// generated\n", "utf8");
    const { seen } = await open(work, ["src/a.test.ts"], async () => ({ ...passed, ok: false, exitCode: 1, stderr: `Error: cannot read ${work}/notes.txt` }));
    expect(seen.body).toContain("- `src/a.test.ts`: Error: cannot read [path]");
    expect(seen.body).not.toContain("notes.txt");
  });

  it("counts a spec whose change conflicts with the moved base as failed and still runs the rest", async () => {
    const { tmp, work } = await fixture();
    const proved = (await git(work, "rev-parse", "HEAD")).trim();
    await moveOrigin(tmp, "src/a.test.ts");
    for (const name of ["a", "b"]) await writeFile(join(work, "src", `${name}.test.ts`), "// generated\n", "utf8");
    const runSpec = vi.fn(async () => passed);

    const { seen, results } = await open(work, ["src/a.test.ts", "src/b.test.ts"], runSpec);

    expect(runSpec.mock.calls).toEqual([["src/b.test.ts"]]);
    expect(results[0]?.failed).toEqual([{ spec: "src/a.test.ts", line: expect.stringContaining("rebase conflict") }]);
    expect(seen.title.startsWith("needs rebase: ")).toBe(true);
    await expectSwept(work, proved);
  });

  it("skips the re-run and says why when the base moved further than the cap", async () => {
    const { tmp, work } = await fixture();
    await moveOrigin(tmp, "src/theirs.ts");
    await writeFile(join(work, "src", "a.test.ts"), "// generated\n", "utf8");
    const runSpec = vi.fn(async () => passed);

    const { seen, results } = await open(work, ["src/a.test.ts"], runSpec, 0);

    expect(runSpec).not.toHaveBeenCalled();
    expect(results[0]?.skipped).toContain("over sweep.reverify_max_commits (0)");
    const swept = (await git(work, "rev-parse", "--short=7", "HEAD")).trim();
    expect(seen.body).toContain(
      "Not re-verified on the moved base: the base moved 1 commits, over sweep.reverify_max_commits (0). " +
        `These tests passed on ${swept}. They were not run on the current main, so run them there before merging.`,
    );
    expect(seen.title).toBe("covergen: tests accepted in fixture");
  });

  it("names the default branch the repo has", async () => {
    const { tmp, work } = await fixture();
    const other = await moveOrigin(tmp, "src/theirs.ts");
    await git(join(tmp, "remote.git"), "update-ref", "refs/heads/trunk", other);
    await git(work, "fetch", "-q", "origin");
    await git(work, "remote", "set-head", "origin", "trunk");
    await writeFile(join(work, "src", "a.test.ts"), "// generated\n", "utf8");
    const { seen } = await open(work, ["src/a.test.ts"], async () => passed, 0);
    expect(seen.body).toContain("They were not run on the current trunk, so run them there before merging.");
  });

  it("skips the re-run when the run is past its wall-clock ceiling", async () => {
    const { tmp, work } = await fixture();
    await moveOrigin(tmp, "src/theirs.ts");
    await writeFile(join(work, "src", "a.test.ts"), "// generated\n", "utf8");
    const runSpec = vi.fn(async () => passed);

    const { results } = await open(work, ["src/a.test.ts"], runSpec, 200, true);

    expect(runSpec).not.toHaveBeenCalled();
    expect(results[0]?.skipped).toBe("the run is past its wall-clock ceiling");
  });

  it("still opens the PR, with a note, when the re-run throws", async () => {
    const { tmp, work } = await fixture();
    const proved = (await git(work, "rev-parse", "HEAD")).trim();
    await moveOrigin(tmp, "src/theirs.ts");
    await writeFile(join(work, "src", "a.test.ts"), "// generated\n", "utf8");

    const { url, seen, results } = await open(work, ["src/a.test.ts"], async () => {
      throw new Error("runner died");
    });

    expect(url).toBe("https://github.com/example/repo/pull/7");
    expect(results[0]?.skipped).toBe("the re-run stopped: runner died");
    expect(seen.body).toContain("Not re-verified on the moved base: the re-run stopped on an error. These tests passed on");
    expect(seen.body).not.toContain("runner died");
    expect(await git(work, "show", "origin/covergen/20260909-rv:src/a.test.ts")).toBe("// generated\n");
    await expectSwept(work, proved);
  });

  describe("while a person works in the checkout", () => {
    /** notes.txt is tracked, `theirs` is what the moved base makes of it, if anything. The spec is what the run accepted. */
    async function atWork(theirs?: string, onBase = "src/theirs.ts") {
      const { tmp, work } = await fixture();
      await writeFile(join(work, "notes.txt"), `${LINES.join("\n")}\n`);
      await git(work, "add", "--", "notes.txt");
      await git(work, "commit", "-q", "-m", "notes");
      await git(work, "push", "-q", "origin", "main");
      const proved = (await git(work, "rev-parse", "HEAD")).trim();
      const other = join(tmp, "other");
      await git(tmp, "clone", "-q", join(tmp, "remote.git"), other);
      await writeFile(join(other, onBase), "// someone else\n");
      if (theirs) await writeFile(join(other, "notes.txt"), theirs);
      await git(other, "add", "-A");
      await git(other, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "theirs");
      await git(other, "push", "-q", "origin", "main");
      await writeFile(join(work, "src", "a.test.ts"), "// generated\n");
      return { tmp, work, proved };
    }
    const LINES = ["1", "2", "3", "4", "5", "6", "7", "8", "9"];
    const MINE = `${[...LINES, "mine"].join("\n")}\n`;
    const edits: Record<string, [string, (work: string) => Promise<unknown>]> = {
      edited: [" M notes.txt\n", (work) => writeFile(join(work, "notes.txt"), MINE)],
      staged: ["M  notes.txt\n", async (work) => (await writeFile(join(work, "notes.txt"), MINE), git(work, "add", "--", "notes.txt"))],
      "staged and edited again": ["MM notes.txt\n", async (work) => (await writeFile(join(work, "notes.txt"), "first\n"), await git(work, "add", "--", "notes.txt"), writeFile(join(work, "notes.txt"), MINE))],
    };
    const SKIPPED = "the specs were not re-run there, because notes.txt is changed or staged in the checkout";

    /** Opens the PR with `act` done right before the first git command that holds `step`, or while a spec runs. */
    async function meanwhile(work: string, step: string, act: () => Promise<unknown>, files = ["src/a.test.ts"]) {
      const gh = watcher();
      const results: Reverify[] = [];
      let done = false;
      const once = async (hit: boolean): Promise<void> => {
        if (!hit || done) return;
        done = true;
        await act();
      };
      const runSpec = vi.fn(async () => (await once(step === "a spec"), passed));
      const ran: string[] = [];
      const exec: CmdExec = async (command, args, cwd) => (ran.push(args.join(" ")), await once(args.join(" ").includes(step)), gh.exec(command, args, cwd));
      const opened = await openDraftPr({
        repo: repoAt(work),
        files,
        title: "t",
        body: "# body\n",
        now: new Date(2026, 8, 9),
        suffix: "rv",
        baseSha: (await git(work, "rev-parse", "HEAD")).trim(),
        exec,
        reverify: { runSpec, maxCommits: 200, pastDeadline: () => false, results },
      }).catch((e: unknown) => e as PrNotOpened);
      expect(done).toBe(true);
      return { opened, seen: gh.seen, results, runSpec, ran };
    }

    for (const [how, [status, edit]] of Object.entries(edits)) {
      it.each([
        ["before the re-run", "fetch"],
        ["once the first check has passed", "commit -q --no-verify -m covergen: accepted specs"],
        ["right before the rebase", "rebase -q"],
        ["while a spec runs", "a spec"],
      ])(`keeps a file ${how} %s, and says the specs were not re-run`, async (_when, step) => {
        const { work, proved } = await atWork();
        // A stash would take the edit out of the checkout for a while.
        await git(work, "config", "rebase.autoStash", "true");
        const { opened, seen, results, ran } = await meanwhile(work, step, () => edit(work));
        expect(opened).toBe("https://github.com/example/repo/pull/7");
        expect(await readFile(join(work, "notes.txt"), "utf8")).toBe(MINE);
        expect(await git(work, "status", "--porcelain")).toBe(status);
        expect(results).toMatchObject([{ failed: [], skipped: SKIPPED }]);
        expect(seen.body).toContain(
          "Not re-verified on the moved base: the specs were not re-run there, because another file in the checkout had uncommitted changes. " +
            `These tests passed on ${proved.slice(0, 7)}. They were not run on the current main, so run them there before merging.`,
        );
        expect(seen.body).not.toContain("notes.txt");
        expect(seen.title).toBe("t");
        if (step === "fetch") expect(ran.filter((line) => line.includes("--detach"))).toEqual([]);
        expect(await git(work, "stash", "list")).toBe("");
        await expectSwept(work, proved);
      });
    }

    it("keeps an edit made while a spec conflicts with the new base", async () => {
      const { work, proved } = await atWork(undefined, "src/a.test.ts");
      const { opened } = await meanwhile(work, "rebase --quit", () => edits.edited?.[1](work) as Promise<unknown>);
      expect(opened).toBe("https://github.com/example/repo/pull/7");
      expect(await readFile(join(work, "notes.txt"), "utf8")).toBe(MINE);
      await expectSwept(work, proved);
    });

    it("stays on the new base when going back would lose the edit, and prints commands that work", async () => {
      const { work, proved } = await atWork(`${["theirs", ...LINES].join("\n")}\n`);
      const mine = `${["theirs", ...LINES, "mine"].join("\n")}\n`;
      const { opened } = await meanwhile(work, "a spec", () => writeFile(join(work, "notes.txt"), mine));
      const err = opened as PrNotOpened;
      expect(err.message).toMatch(/could not go back after the tests were re-run on the new base: .*notes\.txt.* git stash pop --index after it\. HEAD is detached at \w{12}\. Nothing was pushed/s);
      expect(await readFile(join(work, "notes.txt"), "utf8")).toBe(mine);
      const [back, tests] = err.steps as [string, string];
      expect((await runCmd("sh", ["-c", back], work)).stderr).toContain("would be overwritten");
      await git(work, "stash");
      for (const line of [back, "git stash pop --index", tests]) expect(await runCmd("sh", ["-c", line], work)).toMatchObject({ exitCode: 0 });
      expect(await readFile(join(work, "notes.txt"), "utf8")).toBe(MINE);
      expect(await readFile(join(work, "src", "a.test.ts"), "utf8")).toBe("// generated\n");
      expect(await git(work, "status", "--porcelain")).toBe(" M notes.txt\n?? src/a.test.ts\n");
      await expectSwept(work, proved);
    });

    it("leaves a commit the person made during the re-run where it is, and names it", async () => {
      const { work } = await atWork();
      const { opened } = await meanwhile(work, "a spec", async () => {
        await writeFile(join(work, "notes.txt"), MINE);
        await git(work, "commit", "-q", "-m", "mine", "--", "notes.txt");
      });
      const err = opened as PrNotOpened;
      const at = (await git(work, "rev-parse", "HEAD")).trim();
      expect(await git(work, "log", "-1", "--format=%s")).toBe("mine\n");
      expect(err.message).toContain(`keep what you committed with: git branch <name> ${at.slice(0, 12)}. Nothing was pushed`);
      for (const line of err.steps) expect(await runCmd("sh", ["-c", line], work)).toMatchObject({ exitCode: 0 });
      expect(await git(work, "status", "--porcelain")).toBe("?? src/a.test.ts\n");
    });

    it("leaves a branch the person switched to during the re-run", async () => {
      const { work } = await atWork();
      const { opened } = await meanwhile(work, "a spec", () => git(work, "checkout", "-q", "-b", "mine"));
      expect((opened as PrNotOpened).message).toMatch(/you moved the checkout to \w{12} while the tests were re-run on the new base, so it was left there\. Nothing/);
      expect(await git(work, "rev-parse", "--abbrev-ref", "HEAD")).toBe("mine\n");
      expect((opened as PrNotOpened).steps).toEqual([expect.stringContaining(" restore ")]);
    });

    it("does not re-run when the new base brings a file that is here untracked and ignored", async () => {
      const { work } = await atWork(undefined, "local.env");
      await writeFile(join(work, ".git", "info", "exclude"), "local.env\n");
      await writeFile(join(work, "local.env"), "mine\n");
      const { results, runSpec } = await meanwhile(work, "fetch", async () => undefined);
      expect(runSpec).not.toHaveBeenCalled();
      expect(results[0]?.skipped).toBe("the specs were not re-run there, because local.env is untracked in the checkout, where the new base adds a file");
      expect(await readFile(join(work, "local.env"), "utf8")).toBe("mine\n");
    });

    /** Commits `swept` as the commit a run starts from, and what `theirs` does to it as the new base. */
    async function moves(swept: Record<string, string>, theirs: (other: string) => Promise<unknown>) {
      const { tmp, work } = await atWork();
      const other = join(tmp, "other");
      for (const [path, text] of Object.entries(swept)) await put(other, path, text);
      const commit = async (): Promise<void> => {
        await git(other, "add", "-A");
        await git(other, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "theirs");
        await git(other, "push", "-q", "origin", "main");
      };
      await commit();
      await git(work, "pull", "-q", "--ff-only", "origin", "main");
      await theirs(other);
      await commit();
      return work;
    }
    async function put(root: string, path: string, text: string): Promise<void> {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await writeFile(join(root, path), text);
    }
    const drop = (root: string, path: string) => rm(join(root, path), { recursive: true });

    it.each([
      ["a file where the new base has a folder", {}, (o: string) => put(o, "private/deep/x.txt", "x\n"), "private", "private is"],
      ["a folder where the new base has a file", {}, (o: string) => put(o, "private", "x\n"), "private/deep/mine.txt", "private/ is"],
      ["a file in a tracked folder the new base makes a file", { "kept/t.txt": "t\n" }, async (o: string) => (await drop(o, "kept"), put(o, "kept", "x\n")), "kept/private", "kept/private is"],
    ] as const)("does not re-run over %s, ignored or not", async (_what, swept, theirs, mine, named) => {
      for (const exclude of ["private\n", ""]) {
        const work = await moves(swept, theirs);
        await writeFile(join(work, ".git", "info", "exclude"), exclude);
        await put(work, mine, "mine\n");
        const { results, runSpec, seen } = await meanwhile(work, "fetch", async () => undefined);
        expect(results[0]?.skipped).toBe(`the specs were not re-run there, because ${named} untracked in the checkout, where the new base adds a file`);
        expect(runSpec).not.toHaveBeenCalled();
        expect(seen.body).toContain("because an untracked file in the checkout is where the new base adds one. These tests passed on");
        expect(seen.body).not.toContain("private");
        expect(await readFile(join(work, mine), "utf8")).toBe("mine\n");
      }
    });

    it("does not re-run over an ignored link where the new base has a folder", async () => {
      const work = await moves({}, (o) => put(o, "private/x.txt", "x\n"));
      await writeFile(join(work, ".git", "info", "exclude"), "private\n");
      await symlink("src", join(work, "private"));
      const { results } = await meanwhile(work, "fetch", async () => undefined);
      expect(results[0]?.skipped).toContain("because private is untracked");
      expect(await readlink(join(work, "private"))).toBe("src");
    });

    it.each([
      ["a tracked file becomes a folder", "kept", "kept/x.txt"],
      ["a tracked folder becomes a file", "kept/x.txt", "kept"],
    ])("re-runs when %s", async (_what, before, after) => {
      const work = await moves({ [before]: "t\n" }, async (o) => (await drop(o, "kept"), put(o, after, "x\n")));
      const { results, runSpec } = await meanwhile(work, "fetch", async () => undefined);
      expect(results).toMatchObject([{ failed: [] }]);
      expect(results[0]?.skipped).toBeUndefined();
      expect(runSpec).toHaveBeenCalled();
      expect(await readFile(join(work, before), "utf8")).toBe("t\n");
    });

    it("names a commit made as git refused the way back", async () => {
      const { work } = await atWork(`${["theirs", ...LINES].join("\n")}\n`);
      const mine = `${["theirs", ...LINES, "mine"].join("\n")}\n`;
      // The spec run edits notes.txt, so git refuses. The commit comes between the look at HEAD and that refusal.
      let edited = false;
      const gh = watcher();
      const exec: CmdExec = async (command, args, cwd) => {
        const res = await gh.exec(command, args, cwd);
        if (edited && args.includes("--detach") && res.exitCode !== 0) {
          await writeFile(join(work, "new.txt"), "new\n");
          await git(work, "add", "--", "new.txt");
          await git(work, "commit", "-q", "-m", "mine", "--", "new.txt");
        }
        return res;
      };
      const runSpec = async () => ((edited = true), await writeFile(join(work, "notes.txt"), mine), passed);
      await git(work, "fetch", "-q", "origin");
      const err = (await reverifyOnBase({ root: work, cwd: work, files: ["src/a.test.ts"], baseRef: "origin/main", exec, runSpec }).catch((e: unknown) => e)) as NotBack;
      expect(await git(work, "log", "-1", "--format=%s")).toBe("mine\n");
      expect(err.message).toContain(`HEAD is detached there, so keep what you committed with: git branch <name> ${(await git(work, "rev-parse", "HEAD")).slice(0, 12)}`);
    });

    it("moves no branch of the person's when the default branch was rewritten", async () => {
      const { tmp, work, proved } = await atWork();
      await git(join(tmp, "other"), "reset", "-q", "--hard", "HEAD~2");
      await writeFile(join(tmp, "other", "src", "theirs.ts"), "// rewritten\n");
      await git(join(tmp, "other"), "add", "-A");
      await git(join(tmp, "other"), "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "rewritten");
      await git(join(tmp, "other"), "push", "-q", "-f", "origin", "main");
      await git(work, "config", "rebase.updateRefs", "true");
      const { results } = await meanwhile(work, "fetch", async () => undefined);
      expect(results[0]?.skipped).toBeUndefined();
      await expectSwept(work, proved);
    });

    it("runs none of the person's checkout hooks", async () => {
      const { tmp, work, proved } = await atWork();
      await git(work, "config", "core.hooksPath", join(work, ".git", "hooks"));
      await mkdir(join(work, ".git", "hooks"), { recursive: true });
      await writeFile(join(work, ".git", "hooks", "post-checkout"), `#!/bin/sh\necho x >> ${join(tmp, "hooked")}\nexit 1\n`, { mode: 0o755 });
      const run = { root: work, cwd: work, files: ["src/a.test.ts"], baseRef: "origin/main", exec: runCmd, runSpec: async () => passed };
      await git(work, "fetch", "-q", "origin");
      expect(await reverifyOnBase(run)).toMatchObject({ failed: [] });
      expect(existsSync(join(tmp, "hooked"))).toBe(false);
      await expectSwept(work, proved);
    });

    it("goes back to the commit of a checkout that was on no branch", async () => {
      const { work, proved } = await atWork(`${["theirs", ...LINES].join("\n")}\n`);
      await git(work, "fetch", "-q", "origin");
      await git(work, "checkout", "-q", "--detach");
      const mine = async () => (await writeFile(join(work, "notes.txt"), "mine\n"), passed);
      const err = await reverifyOnBase({ root: work, cwd: work, files: ["src/a.test.ts"], baseRef: "origin/main", exec: runCmd, runSpec: mine }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NotBack);
      expect((err as NotBack).steps[0]).toContain(`checkout --detach ${proved}`);
    });
  });

  it("ends on the swept commit with the specs in the working tree when the re-run throws", async () => {
    const { tmp, work } = await fixture();
    const proved = (await git(work, "rev-parse", "HEAD")).trim();
    await moveOrigin(tmp, "src/theirs.ts");
    await git(work, "fetch", "origin");
    await writeFile(join(work, "src", "a.test.ts"), "// generated\n", "utf8");

    await expect(
      reverifyOnBase({
        root: work,
        cwd: work,
        files: ["src/a.test.ts"],
        baseRef: "origin/main",
        exec: runCmd,
        runSpec: async () => {
          throw new Error("runner died");
        },
      }),
    ).rejects.toThrow("runner died");

    await expectSwept(work, proved);
    expect(await readFile(join(work, "src", "a.test.ts"), "utf8")).toBe("// generated\n");
    expect(await dirtyPaths(work)).toEqual(["src/a.test.ts"]);
  });
});

describe("runCmd", () => {
  it("runs in a process group of its own, which a cut ends as a whole", async () => {
    const cut = new AbortController();
    const started = Date.now();
    const dir = await mkdtemp(join(tmpdir(), "covergen-group-"));
    const printed = join(dir, "printed");
    const run = runCmd("sh", ["-c", 'ps -o pgid= -p $$; echo $$; : > "$0"; sleep 30 & wait', printed], tmpdir(), cut.signal);
    // Cut once it has printed: on a busy machine a fixed wait can end it before that.
    while (!existsSync(printed)) await new Promise((done) => setTimeout(done, 20));
    cut.abort();
    const res = await run;
    const [group, pid] = res.stdout.trim().split(/\s+/);
    expect(group).toBe(pid);
    expect(res).toMatchObject({ exitCode: 1, stderr: "ended by SIGTERM" });
    expect(Date.now() - started).toBeLessThan(20_000);
  });

  it("reports a command that is not there as a failure", async () => {
    expect(await runCmd("covergen-no-such-command", [], tmpdir())).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("ENOENT") });
  });
});

/**
 * A PR that does not open leaves the checkout as it was found: same branch, same
 * index, same files. The new local branch is kept and named.
 */
describe("a PR that does not open", () => {
  /** Two specs to commit, one of them a deletion, beside an edit of the person's own that is half staged. */
  async function checkout() {
    const { tmp, work, bodyLog, ghLog } = await fixture();
    await writeFile(join(work, "src", "old.test.ts"), "// old\n");
    await writeFile(join(work, "notes.txt"), "one\n");
    await git(work, "add", "--", "src/old.test.ts", "notes.txt");
    await git(work, "commit", "-m", "more");
    await git(work, "push", "origin", "main");
    await writeFile(join(work, "notes.txt"), "two\n");
    await git(work, "add", "--", "notes.txt");
    await writeFile(join(work, "notes.txt"), "three\n");
    await rm(join(work, "src", "old.test.ts"));
    await writeFile(join(work, "src", "a.test.ts"), "// caf\xe9\r\n", "latin1");
    await chmod(join(work, "src", "a.test.ts"), 0o640);
    const look = async () => ({
      head: await git(work, "rev-parse", "HEAD"),
      on: await git(work, "rev-parse", "--abbrev-ref", "HEAD"),
      index: await git(work, "ls-files", "-s"),
      status: await git(work, "status", "--porcelain"),
      spec: await readFile(join(work, "src", "a.test.ts"), "latin1"),
      notes: await readFile(join(work, "notes.txt"), "utf8"),
    });
    const branches = async () => [await git(work, "branch", "--list", "covergen/*"), await git(work, "ls-remote", "--heads", "origin", "covergen/*")].map((s) => s.trim() !== "");
    return { tmp, work, bodyLog, ghLog, look, branches };
  }

  const KEPT = " The local branch covergen/20260909-u1 is kept. Once you need nothing on it, remove it with: git branch -D covergen/20260909-u1.";
  const HOLDS_TESTS = KEPT.replace("kept.", "kept and holds the tests.");
  const FILES = ["src/a.test.ts", "src/old.test.ts"];
  const open = (work: string, over: Partial<Parameters<typeof openDraftPrs>[0]> = {}) =>
    openDraftPrs({ repo: repoAt(work), files: FILES, title: "t", body: "# body\n", maxLines: 0, now: new Date(2026, 8, 9), suffixes: ["u1", "u2"], ...over });

  /** A watch whose signals the test sends, counting how often the process would have ended. */
  function person() {
    let handler: ((signal: NodeJS.Signals) => void) | undefined;
    const abort = watchForAbort({ on: (_signal, h) => (handler = h), off: () => undefined });
    return { abort, stop: () => handler?.("SIGINT") };
  }
  /** The real commands, with something done as the one that starts like this runs. */
  const during =
    (step: string, then: () => void, times = 1): CmdExec =>
    (command, args, cwd, cut) => {
      const run = runCmd(command, args, cwd, cut);
      if (times > 0 && [command, ...args].join(" ").startsWith(step)) {
        times -= 1;
        then();
      }
      return run;
    };

  for (const [step, next, pushed] of [
    ["git fetch", "git checkout -b", false],
    ["git checkout -b", "git commit", false],
    ["git commit", "git push", false],
    ["git push", "gh", true],
  ] as const) {
    it(`puts everything back after a signal during ${step}`, async () => {
      const { work, look, branches } = await checkout();
      const before = await look();
      const { abort, stop } = person();
      const baseSha = before.head.trim();
      const ran: string[] = [];
      const signalled = during(step, stop);
      const exec: CmdExec = (command, args, cwd, cut) => (ran.push([command, ...args].join(" ")), signalled(command, args, cwd, cut));
      const err = await open(work, { abort, baseSha, exec }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PrNotOpened);
      expect((err as Error).message).toBe(
        `stopped by SIGINT. ${pushed ? "Branch covergen/20260909-u1 is pushed" : "Nothing was pushed"}, and no pull request was opened.${step === "git fetch" ? "" : KEPT}`,
      );
      expect(await look()).toEqual(before);
      expect(await branches()).toEqual([step !== "git fetch", pushed]);
      expect(ran.filter((line) => line.startsWith(next))).toEqual([]);
    });
  }

  for (const step of ["git fetch", "git commit", "gh pr create"]) {
    it(`ends a ${step} that hangs on a second signal, and puts everything back`, async () => {
      const { work, look } = await checkout();
      const before = await look();
      const { abort, stop } = person();
      const started = Date.now();
      const exec: CmdExec = (command, args, cwd, cut) => {
        if (![command, ...args].join(" ").startsWith(step)) return runCmd(command, args, cwd, cut);
        stop();
        setTimeout(stop, 100);
        return runCmd("sleep", ["5"], cwd, cut);
      };
      await expect(open(work, { abort, baseSha: before.head.trim(), exec })).rejects.toBeInstanceOf(PrNotOpened);
      expect(Date.now() - started).toBeLessThan(4_000);
      expect(await look()).toEqual(before);
    });
  }

  it("ends a push that hangs on a second signal, and says the branch may be there", async () => {
    const { work, look, branches } = await checkout();
    const before = await look();
    await git(work, "config", "core.hooksPath", join(work, ".git", "hooks"));
    await mkdir(join(work, ".git", "hooks"), { recursive: true });
    await writeFile(join(work, ".git", "hooks", "pre-push"), "#!/bin/sh\nsleep 60\n", { mode: 0o755 });
    const { abort, stop } = person();
    const twice = during("git push", () => {
      stop();
      setTimeout(stop, 300);
    });
    await expect(open(work, { abort, exec: twice })).rejects.toThrow(/The push was cut short, so branch covergen\/20260909-u1 may be on the remote, and no pull request was opened\. The local/);
    expect(await look()).toEqual(before);
    expect(await branches()).toEqual([true, false]);
  }, 20_000);

  it("puts everything back in a checkout that was on no branch", async () => {
    const { work, look } = await checkout();
    await git(work, "checkout", "--detach");
    const before = await look();
    const { abort, stop } = person();
    await expect(open(work, { abort, exec: during("git commit", stop) })).rejects.toThrow("stopped by SIGINT");
    expect(await look()).toEqual(before);
  });

  it("says so when a checkout that was on no branch could not go back to its commit", async () => {
    const { work } = await checkout();
    await git(work, "reset", "-q", "--hard");
    await git(work, "checkout", "--detach");
    const { abort, stop } = person();
    const exec: CmdExec = async (command, args, cwd, cut) =>
      args.join(" ").startsWith("checkout -q --detach ") ? { stdout: "", stderr: "disk full", exitCode: 1 } : during("git commit", stop)(command, args, cwd, cut);
    const baseSha = (await git(work, "rev-parse", "HEAD~1")).trim();
    await expect(open(work, { abort, files: ["src/a.test.ts"], baseSha, exec })).rejects.toThrow(/could not be put back.*disk full/s);
  });

  it("goes back to the commit it was on after opening the PR, in a checkout that was on no branch", async () => {
    const { work, look } = await checkout();
    await git(work, "checkout", "--detach");
    const before = await look();
    expect(await open(work)).toEqual(["https://github.com/example/repo/pull/1"]);
    expect(existsSync(join(work, "src", "a.test.ts"))).toBe(false);
    expect(await git(work, "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD\n");
    expect(await git(work, "rev-parse", "HEAD")).toBe(before.head);
  });

  it("puts everything back when the push is refused, so the same PR can be opened later", async () => {
    const { tmp, work, look, branches } = await checkout();
    const before = await look();
    const hook = join(tmp, "remote.git", "hooks", "pre-receive");
    await git(join(tmp, "remote.git"), "config", "core.hooksPath", join(tmp, "remote.git", "hooks"));
    await writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    await expect(open(work)).rejects.toThrow(/git push .*origin .* failed .*\. Nothing was pushed, and no pull request was opened\. The local branch/s);
    expect(await look()).toEqual(before);
    expect(await branches()).toEqual([true, false]);
    await rm(hook);
    // The kept branch is no obstacle: a real run draws a new name each time.
    expect(await open(work, { suffixes: undefined })).toEqual(["https://github.com/example/repo/pull/1"]);
  });

  /** Hooks of this checkout alone, whatever the machine has configured. */
  async function hook(work: string, name: string, script: string): Promise<void> {
    await git(work, "config", "core.hooksPath", join(work, ".git", "hooks"));
    await mkdir(join(work, ".git", "hooks"), { recursive: true });
    await writeFile(join(work, ".git", "hooks", name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  }
  /** What covergen printed on stderr, one line per entry. */
  function printed(): string[] {
    const lines: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((text) => (lines.push(String(text)), true));
    return lines;
  }

  describe("while a person works in the checkout during a slow pre-push hook", () => {
    const LEFT = "Changed meanwhile and left as it is now: src/a.test.ts.";

    /** Opens the PR and does `work` while the hook of the push waits for it. */
    async function meanwhile(edits: (work: string) => Promise<void>, end: "opened" | "one signal" | "push failed") {
      const c = await checkout();
      const [started, go] = [join(c.tmp, "started"), join(c.tmp, "go")];
      await hook(c.work, "pre-push", `touch ${started}; while [ -d ${c.tmp} ] && [ ! -f ${go} ]; do sleep 0.05; done; exit ${end === "push failed" ? 1 : 0}`);
      const lines = printed();
      const { abort, stop } = person();
      const opening = open(c.work, { abort }).catch((e: unknown) => e as Error);
      await vi.waitFor(() => expect(existsSync(started)).toBe(true), 20_000);
      await edits(c.work);
      if (end === "one signal") stop();
      await writeFile(go, "");
      const result = await opening;
      return { ...c, said: result instanceof Error ? result.message : lines.join(""), steps: (result as unknown as PrNotOpened).steps, index: await git(c.work, "ls-files", "-s") };
    }
    const edited = (work: string) => writeFile(join(work, "src", "a.test.ts"), "// mine\n");
    const staged = async (work: string) => {
      await writeFile(join(work, "new.txt"), "new\n");
      await git(work, "add", "--", "new.txt");
    };

    for (const end of ["opened", "one signal", "push failed"] as const) {
      it(`${end}: keeps an edit of a spec and says so, and staged work stays staged`, async () => {
        const { work, said } = await meanwhile(async (w) => (await edited(w), await staged(w)), end);
        expect(await readFile(join(work, "src", "a.test.ts"), "utf8")).toBe("// mine\n");
        // The deleted spec was not touched: it is deleted as before, or back once a PR deletes it.
        expect(await git(work, "status", "--porcelain")).toBe(`A  new.txt\nMM notes.txt\n${end === "opened" ? "" : " D src/old.test.ts\n"}?? src/a.test.ts\n`);
        expect(await git(work, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main\n");
        expect(said).toContain(LEFT);
        expect(said.includes(KEPT)).toBe(end !== "opened");
      }, 30_000);

      it(`${end}: keeps an edit of a spec that was staged`, async () => {
        const { work, said } = await meanwhile(async (w) => (await edited(w), void (await git(w, "add", "--", "src/a.test.ts"))), end);
        expect(await git(work, "show", ":src/a.test.ts")).toBe("// mine\n");
        expect(await readFile(join(work, "src", "a.test.ts"), "utf8")).toBe("// mine\n");
        expect(said).toContain(LEFT);
      }, 30_000);

      it(`${end}: keeps staged work and says nothing when no spec was touched`, async () => {
        const { work, said } = await meanwhile(staged, end);
        expect(await git(work, "status", "--porcelain")).toBe(end === "opened" ? "A  new.txt\nMM notes.txt\n" : "A  new.txt\nMM notes.txt\n D src/old.test.ts\n?? src/a.test.ts\n");
        expect(said).not.toContain("meanwhile");
      }, 30_000);
    }

    it("push failed: keeps the branch and stays put when the person switched to another", async () => {
      const { work, said, steps } = await meanwhile(async (w) => void (await git(w, "checkout", "-q", "main")), "push failed");
      expect(await git(work, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main\n");
      expect(await git(work, "status", "--porcelain")).toBe("MM notes.txt\n");
      expect(said).toContain("The checkout was switched to main meanwhile and is left as it is.");
      expect(said).toContain(HOLDS_TESTS);
      expect(await git(work, "show", "covergen/20260909-u1:src/a.test.ts")).toContain("// caf");
      expect(steps).toHaveLength(1);
      await runCmd("sh", ["-c", steps[0] as string], work);
      expect(await readFile(join(work, "src", "a.test.ts"), "latin1")).toBe("// caf\xe9\r\n");
    }, 30_000);

    it.each([true, false])("push failed: says how to keep a commit the person made on no branch, if there is one: %s", async (commits) => {
      const { work, said } = await meanwhile(async (w) => {
        await git(w, "checkout", "-q", "--detach");
        await staged(w);
        if (commits) await git(w, "commit", "-q", "-m", "mine", "--", "new.txt");
      }, "push failed");
      const at = (await git(work, "rev-parse", "HEAD")).slice(0, 12);
      const left = ` The checkout was switched to ${at} meanwhile and is left as it is.`;
      expect(said).toContain(`${left}${commits ? ` HEAD is detached there, so keep what you committed with: git branch <name> ${at}.` : ""} The local branch`);
    }, 30_000);

    it("push failed: keeps the branch when the person committed on it", async () => {
      const { work, said } = await meanwhile(async (w) => (await staged(w), void (await git(w, "commit", "-q", "-m", "mine", "--", "new.txt"))), "push failed");
      expect(said).toContain(KEPT);
      expect(await git(work, "show", "covergen/20260909-u1:new.txt")).toBe("new\n");
      expect(await git(work, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main\n");
    }, 30_000);

    it("push failed: keeps the branch when the person amended covergen's commit", async () => {
      const { work, said } = await meanwhile(async (w) => (await staged(w), void (await git(w, "commit", "-q", "--amend", "-m", "mine"))), "push failed");
      expect(said).toContain(KEPT);
      expect(await git(work, "log", "-1", "--format=%s", "covergen/20260909-u1")).toBe("mine\n");
    }, 30_000);

    it("push failed: says nothing of the branch when the person renamed it", async () => {
      const { work, said } = await meanwhile(async (w) => void (await git(w, "branch", "-m", "mine")), "push failed");
      expect(await git(work, "rev-parse", "--abbrev-ref", "HEAD")).toBe("mine\n");
      expect(said).toMatch(/switched to mine meanwhile and is left as it is\.$/);
    }, 30_000);
  });

  describe("when a person commits during a slow post-checkout hook", () => {
    for (const [end, step] of [
      ["a signal before the commit", "git checkout -b"],
      ["a signal after the commit", "git commit"],
      ["no signal, and pushes nothing", "nothing"],
    ] as const) {
      it(`keeps the branch that holds it after ${end}`, async () => {
        const { tmp, work } = await checkout();
        const started = join(tmp, "started");
        const go = join(tmp, "go");
        await hook(work, "post-checkout", `touch ${started}; while [ -d ${tmp} ] && [ ! -f ${go} ]; do sleep 0.05; done`);
        const { abort, stop } = person();
        const opening = open(work, { abort, exec: during(step, stop) }).catch((e: unknown) => e as Error);
        await vi.waitFor(() => expect(existsSync(started)).toBe(true), 20_000);
        await writeFile(join(work, "new.txt"), "new\n");
        await git(work, "add", "--", "new.txt");
        await git(work, "commit", "-q", "-m", "mine", "--", "new.txt");
        await writeFile(go, "");
        const { message } = (await opening) as Error;
        expect(message).toContain(KEPT);
        if (step === "nothing") expect(message).toContain("covergen/20260909-u1 also holds a commit that is not covergen's, so it was not pushed. Nothing was pushed");
        expect(await git(work, "ls-remote", "--heads", "origin", "covergen/*")).toBe("");
        expect(await git(work, "show", "covergen/20260909-u1:new.txt")).toBe("new\n");
        expect(await git(work, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main\n");
        expect(await readFile(join(work, "src", "a.test.ts"), "latin1")).toBe("// caf\xe9\r\n");
      }, 30_000);
    }
  });

  it("keeps the commit on the branch when HEAD could not leave it", async () => {
    const { work } = await checkout();
    const { abort, stop } = person();
    const exec: CmdExec = async (command, args, cwd, cut) =>
      args.join(" ") === "checkout -q --detach" ? { stdout: "", stderr: "disk full", exitCode: 1 } : during("git commit", stop)(command, args, cwd, cut);
    await expect(open(work, { abort, exec })).rejects.toThrow(/disk full\. It is on covergen\/20260909-u1\. To get back, run: git checkout main\. .* is kept and holds the tests\./);
    expect(await git(work, "log", "-1", "--format=%s", "covergen/20260909-u1")).toBe("t\n");
  });

  it("puts everything back when the branch was cut from HEAD because the base was refused", async () => {
    const { work, look, branches } = await checkout();
    const before = await look();
    const { abort, stop } = person();
    await expect(open(work, { abort, baseSha: "0".repeat(40), exec: during("git commit", stop) })).rejects.toThrow(KEPT);
    expect(await look()).toEqual(before);
    expect(await branches()).toEqual([true, false]);
  });

  describe("while a person's own commit has its editor open and holds the index", () => {
    /** A real `git commit` of notes.txt that waits in its editor, holding .git/index.lock, until `finish` or until the folder is gone. */
    async function editing(tmp: string, work: string) {
      const saved = join(tmp, "saved");
      const editor = join(tmp, "editor.sh");
      await writeFile(editor, `#!/bin/sh\nwhile [ -d ${tmp} ] && [ ! -f ${saved} ]; do sleep 0.05; done\necho mine > "$1"\n`, { mode: 0o755 });
      const done = runCmd("env", [`GIT_EDITOR=${editor}`, "git", "commit", "-q", "notes.txt"], work);
      await vi.waitFor(() => expect(existsSync(join(work, ".git", "index.lock"))).toBe(true), 20_000);
      return async () => (await writeFile(saved, ""), expect(await done).toMatchObject({ exitCode: 0 }));
    }

    for (const [when, step] of [
      ["before covergen starts", "git rev-parse"],
      ["once the branch is cut", "git checkout -b"],
    ] as const) {
      it(`leaves HEAD, branch and files as they were when it began ${when}`, async () => {
        const { tmp, work, look, branches } = await checkout();
        const main = await git(work, "rev-parse", "main");
        let before: Awaited<ReturnType<typeof look>> | undefined;
        let finish = async (): Promise<unknown> => undefined;
        const exec: CmdExec = async (command, args, cwd, cut) => {
          const hit = !before && [command, ...args].join(" ").startsWith(step);
          const after = hit && step === "git checkout -b" ? await runCmd(command, args, cwd, cut) : undefined;
          if (hit) {
            finish = await editing(tmp, work);
            before = { ...(await look()), on: "main\n" };
          }
          return after ?? runCmd(command, args, cwd, cut);
        };
        const err = (await open(work, { exec }).catch((e: unknown) => e)) as Error;
        expect(err.message).toContain("index.lock");
        expect(err.message).toContain(`Nothing was pushed, and no pull request was opened.${KEPT}`);
        expect(await look()).toEqual(before);
        expect(await branches()).toEqual([true, false]);
        expect(await git(work, "rev-parse", "main", "covergen/20260909-u1")).toBe(main + main);
        // Their commit lands where they began it, and a second try works with the old branch there.
        await finish();
        expect(await git(work, "log", "-2", "--format=%s", "main")).toBe("mine\nmore\n");
        expect(await open(work, { suffixes: undefined })).toEqual(["https://github.com/example/repo/pull/1"]);
      });
    }

    it("says that the specs stay staged when it began between covergen's add and commit", async () => {
      const { tmp, work } = await checkout();
      let finish = async (): Promise<unknown> => undefined;
      const exec: CmdExec = async (command, args, cwd, cut) => {
        if (args[0] === "commit") finish = await editing(tmp, work);
        return runCmd(command, args, cwd, cut);
      };
      const err = (await open(work, { exec }).catch((e: unknown) => e)) as Error;
      expect(err.message).toContain("Still staged, because something else held git's index: src/a.test.ts, src/old.test.ts.");
      expect(await git(work, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main\n");
      await finish();
      expect(await git(work, "show", "--name-only", "--format=%s", "main")).toBe("mine\n\nnotes.txt\n");
      expect(await git(work, "status", "--porcelain")).toBe("A  src/a.test.ts\nD  src/old.test.ts\n");
    });

    it("goes back to the commit when the checkout was on no branch", async () => {
      const { tmp, work, look } = await checkout();
      await git(work, "checkout", "--detach");
      const finish = await editing(tmp, work);
      const before = await look();
      await expect(open(work)).rejects.toThrow("index.lock");
      expect(await look()).toEqual(before);
      await finish();
    });

    it("stays on the branch when covergen had committed, where their commit then lands", async () => {
      const { tmp, work } = await checkout();
      let finish = async (): Promise<unknown> => undefined;
      const exec: CmdExec = async (command, args, cwd, cut) => {
        if (args[0] !== "push") return runCmd(command, args, cwd, cut);
        finish = await editing(tmp, work);
        return { stdout: "", stderr: "no network", exitCode: 1 };
      };
      const err = (await open(work, { exec }).catch((e: unknown) => e)) as Error;
      expect(err.message).toMatch(/could not be put back: .*index\.lock.* It is on covergen\/20260909-u1\. To get back, run: git checkout main\./s);
      expect(err.message).toContain(HOLDS_TESTS);
      await finish();
      expect(await git(work, "log", "-3", "--format=%s", "covergen/20260909-u1")).toBe("mine\nt\nmore\n");
      // The printed commands bring back what the PR would have held, the deletion too.
      for (const line of (err as PrNotOpened).steps) expect(await runCmd("sh", ["-c", line], work)).toMatchObject({ exitCode: 0 });
      expect(await git(work, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main\n");
      expect(await git(work, "status", "--porcelain")).toBe(" D src/old.test.ts\n?? src/a.test.ts\n");
      expect(await readFile(join(work, "src", "a.test.ts"), "latin1")).toBe("// caf\xe9\r\n");
    });
  });

  it("goes back by a real checkout when the branch it started on moved meanwhile", async () => {
    const { work } = await checkout();
    const exec: CmdExec = async (command, args, cwd, cut) => {
      if (args[0] !== "add") return runCmd(command, args, cwd, cut);
      const later = await git(work, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit-tree", "-m", "later", "-p", "main", "main~1^{tree}");
      await git(work, "update-ref", "refs/heads/main", later.trim());
      return { stdout: "", stderr: "refused", exitCode: 1 };
    };
    await git(work, "checkout", "HEAD", "--", ".");
    await expect(open(work, { files: ["src/a.test.ts"], exec })).rejects.toThrow(KEPT);
    expect(await git(work, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main\n");
    // The files follow the branch, so what it changed does not show as the person's own work.
    expect(await git(work, "status", "--porcelain")).toBe("?? src/a.test.ts\n");
  });

  it("names the branch when the person switched away while it was being cut", async () => {
    const { work } = await checkout();
    const exec: CmdExec = async (command, args, cwd, cut) => {
      const res = await runCmd(command, args, cwd, cut);
      if (args[0] === "checkout" && args[1] === "-b") await git(work, "checkout", "-q", "main");
      return res;
    };
    await expect(open(work, { exec })).rejects.toThrow(`Nothing was pushed, and no pull request was opened.${KEPT}`);
  });

  it.each(["on another branch", "on the covergen branch"])("pushes its own commit alone when a person commits %s before the push", async (where) => {
    const { work } = await checkout();
    const lines = printed();
    const exec: CmdExec = async (command, args, cwd, cut) => {
      if (args[0] === "push") {
        if (where === "on another branch") await git(work, "checkout", "-q", "-b", "mine");
        await git(work, "commit", "-q", "-m", "mine", "--", "notes.txt");
      }
      return runCmd(command, args, cwd, cut);
    };
    expect(await open(work, { exec })).toHaveLength(1);
    expect(await git(work, "log", "-2", "--format=%s", "origin/covergen/20260909-u1")).toBe("t\nmore\n");
    expect(await git(work, "log", "-1", "--format=%s", where === "on another branch" ? "mine" : "covergen/20260909-u1")).toBe("mine\n");
    const mine = (await git(work, "log", "-1", "--format=%h", "covergen/20260909-u1")).trim();
    expect(lines.join("")).toBe(
      where === "on another branch" ? "" : `https://github.com/example/repo/pull/1 is open. You committed ${mine} (mine) on the local branch covergen/20260909-u1 meanwhile. That is not in the pull request.\n`,
    );
  });

  it.each([
    ["on the branch", "checkout -q --detach"],
    ["off it, before the step back", "reset -q --soft"],
    ["off it, after the step back", "nothing"],
  ])("prints a way back that works when git refuses because of a changed file: %s", async (_where, failing) => {
    const { work, look } = await checkout();
    // main is one commit ahead of the base, and that commit changed notes.txt.
    const lines = ["1", "2", "3", "4", "5", "6", "7", "8", "9"];
    await writeFile(join(work, "notes.txt"), `${lines.join("\n")}\n`);
    await git(work, "commit", "-q", "-m", "long", "--", "notes.txt");
    const baseSha = (await git(work, "rev-parse", "HEAD")).trim();
    await writeFile(join(work, "notes.txt"), `${["main", ...lines].join("\n")}\n`);
    await git(work, "commit", "-q", "-m", "ahead", "--", "notes.txt");
    const { spec } = await look();
    const exec: CmdExec = async (command, args, cwd, cut) => {
      if (args.join(" ").startsWith(failing)) return { stdout: "", stderr: "disk full", exitCode: 1 };
      if (args[0] !== "push") return runCmd(command, args, cwd, cut);
      await writeFile(join(work, "notes.txt"), `${[...lines, "mine"].join("\n")}\n`);
      await git(work, "add", "--", "notes.txt");
      return { stdout: "", stderr: "no network", exitCode: 1 };
    };
    const { message } = (await open(work, { baseSha, exec }).catch((e: unknown) => e)) as Error;
    const said = /To get back, run: git (checkout main)\. If git refuses because of a file you changed, run git (stash) before it and git (stash pop --index) after it\./.exec(message);
    const [back, before, after] = (said?.slice(1) ?? []).map((command) => command.split(" ")) as [string[], string[], string[]];
    await expect(git(work, ...back)).rejects.toThrow(/would be overwritten/);
    for (const command of [before, back, after]) await git(work, ...command);
    expect(await git(work, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main\n");
    expect(await readFile(join(work, "notes.txt"), "utf8")).toBe(`${["main", ...lines, "mine"].join("\n")}\n`);
    // The branch the message names holds the specs, and they come along once HEAD had stepped back.
    expect(message).toContain(HOLDS_TESTS);
    if (failing === "nothing") expect(await readFile(join(work, "src", "a.test.ts"), "latin1")).toBe(spec);
  });

  it.each([
    ["the PR did not open", "update-index"],
    ["the PR opened", "reset"],
  ])("leaves a spec staged while the one before it is put back after %s", async (_when, step) => {
    const { work } = await checkout();
    const lines = printed();
    const exec: CmdExec = async (command, args, cwd, cut) => {
      if (args[0] === "--literal-pathspecs" && args[1] === step && args.at(-1) === FILES[0]) {
        await writeFile(join(work, "src", "old.test.ts"), "// mine\n");
        await git(work, "add", "--", "src/old.test.ts");
        // On disk it is as covergen left it, so only the index tells.
        await rm(join(work, "src", "old.test.ts"));
      }
      if (command === "gh" && step === "update-index") return { stdout: "", stderr: "no network", exitCode: 1 };
      // Something has to keep git from switching back by itself once the PR is open.
      if (args.join(" ") === "checkout main") return { stdout: "", stderr: "refused", exitCode: 1 };
      return runCmd(command, args, cwd, cut);
    };
    const said = await open(work, { exec }).then(() => lines.join(""), (e: Error) => e.message);
    expect(await git(work, "show", ":src/old.test.ts")).toBe("// mine\n");
    expect(said).toContain("left as it is now: src/old.test.ts");
  });

  it("names no version when the person staged another after the hook", async () => {
    const { work } = await checkout();
    await hook(work, "post-commit", "echo one > src/a.test.ts; git add src/a.test.ts");
    const exec: CmdExec = async (command, args, cwd, cut) => {
      if (command !== "gh") return runCmd(command, args, cwd, cut);
      await writeFile(join(work, "src", "a.test.ts"), "// mine\n");
      await git(work, "add", "--", "src/a.test.ts");
      return { stdout: "", stderr: "no network", exitCode: 1 };
    };
    await expect(open(work, { exec })).rejects.toThrow(/left as it is now: src\/a\.test\.ts\. The local/);
    expect(await git(work, "show", ":src/a.test.ts")).toBe("// mine\n");
  });

  it("leaves the checkout alone after opening the PR when the person switched and it cannot go back", async () => {
    const { work } = await checkout();
    const lines = printed();
    const exec: CmdExec = async (command, args, cwd, cut) => {
      if (command === "gh") await git(work, "checkout", "-q", "-b", "mine");
      return args.join(" ") === "checkout main" ? { stdout: "", stderr: "refused", exitCode: 1 } : runCmd(command, args, cwd, cut);
    };
    expect(await open(work, { exec })).toHaveLength(1);
    expect(await git(work, "rev-parse", "--abbrev-ref", "HEAD")).toBe("mine\n");
    expect(lines.join("")).toMatch(/is open\. The checkout was switched to mine meanwhile and is left as it is\.\n$/);
  });

  it("names the version a commit hook staged when it was edited again after that", async () => {
    const { work, look } = await checkout();
    const before = await look();
    await hook(work, "post-commit", "echo one > src/a.test.ts; git add src/a.test.ts; echo two > src/a.test.ts");
    const { abort, stop } = person();
    const err = (await open(work, { abort, exec: during("git commit", stop) }).catch((e: unknown) => e)) as Error;
    const named = [...err.message.matchAll(/git show (\w+)/g)].map((m) => m[1] as string);
    expect(await Promise.all(named.map((object) => git(work, "show", object)))).toEqual(["two\n", "one\n"]);
    expect(await look()).toEqual(before);
  });

  it.each([
    ["the PR did not open", "update-index", "git commit"],
    ["the PR opened", "reset", "nothing"],
  ])("keeps an edit made while the files are put back after %s", async (_when, step, signalAt) => {
    const { work } = await checkout();
    const lines = printed();
    const { abort, stop } = person();
    const exec: CmdExec = async (command, args, cwd, cut) => {
      // Something has to keep git from switching back by itself once the PR is open.
      if (command === "gh") await writeFile(join(work, "src", "old.test.ts"), "// back\n");
      if (args[0] === "--literal-pathspecs" && args[1] === step) await writeFile(join(work, "src", "a.test.ts"), "// mine\n");
      return during(signalAt, stop)(command, args, cwd, cut);
    };
    const said = await open(work, { abort, exec }).then(() => lines.join(""), (e: Error) => e.message);
    expect(await readFile(join(work, "src", "a.test.ts"), "utf8")).toBe("// mine\n");
    expect(said).toContain("left as it is now: src/a.test.ts");
  });

  it("says so when a person took a spec out of the index and the PR did not open", async () => {
    const { work } = await checkout();
    const exec: CmdExec = async (command, args, cwd, cut) => {
      if (command !== "gh") return runCmd(command, args, cwd, cut);
      await git(work, "rm", "-q", "--cached", "--", "src/a.test.ts");
      return { stdout: "", stderr: "no network", exitCode: 1 };
    };
    await expect(open(work, { exec })).rejects.toThrow(/left as it is now: src\/a\.test\.ts\. The local/);
    expect(existsSync(join(work, "src", "a.test.ts"))).toBe(true);
  });

  it("leaves a spec on disk that a person took out of the index meanwhile", async () => {
    const { work } = await checkout();
    const lines = printed();
    const exec: CmdExec = async (command, args, cwd, cut) => {
      if (command === "gh") {
        await writeFile(join(work, "src", "old.test.ts"), "// back\n");
        await git(work, "rm", "-q", "--cached", "--", "src/a.test.ts");
      }
      return runCmd(command, args, cwd, cut);
    };
    expect(await open(work, { exec })).toHaveLength(1);
    expect(existsSync(join(work, "src", "a.test.ts"))).toBe(true);
    expect(await readFile(join(work, "src", "old.test.ts"), "utf8")).toBe("// back\n");
    expect(lines.join("")).toContain("left as it is now: src/a.test.ts, src/old.test.ts.");
  });

  it("keeps an edit made before the commit step when the PR does not open", async () => {
    const { work } = await checkout();
    const { abort, stop } = person();
    const exec: CmdExec = async (command, args, cwd, cut) => {
      if (args[0] === "fetch") await writeFile(join(work, "src", "a.test.ts"), "// mine\n");
      return during("git commit", stop)(command, args, cwd, cut);
    };
    await expect(open(work, { abort, baseSha: (await git(work, "rev-parse", "HEAD")).trim(), exec })).rejects.toThrow("Nothing was pushed");
    expect(await readFile(join(work, "src", "a.test.ts"), "utf8")).toBe("// mine\n");
  });

  it("puts a staged and an announced spec back in the index, from a package below the root", async () => {
    const { work, look } = await checkout();
    await writeFile(join(work, "src", "b.test.ts"), "// b1\n");
    await git(work, "add", "--", "src/b.test.ts");
    await writeFile(join(work, "src", "b.test.ts"), "// b2\n");
    await git(work, "add", "-N", "--", "src/a.test.ts");
    const before = await look();
    const { abort, stop } = person();
    const repo = { ...repoAt(work), cwd: join(work, "src") };
    await expect(open(work, { repo, files: ["a.test.ts", "./b.test.ts"], abort, exec: during("git commit", stop) })).rejects.toThrow("Nothing was pushed");
    expect(await look()).toEqual(before);
    expect(before.status).toContain(" A src/a.test.ts\nAM src/b.test.ts\n");
  });

  describe("with a post-checkout hook that fails", () => {
    it("opens the PR and goes back to the branch", async () => {
      const { work, bodyLog } = await checkout();
      await hook(work, "post-checkout", "exit 1");
      const lines = printed();
      expect(await open(work)).toEqual(["https://github.com/example/repo/pull/1"]);
      expect(await git(work, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main\n");
      expect(await git(work, "status", "--porcelain")).toBe("MM notes.txt\n");
      expect(lines).toEqual([]);
      expect(await readFile(bodyLog, "utf8")).not.toContain("Branched from HEAD");
    });

    it("opens the PR from HEAD when the base cannot be checked out", async () => {
      const { work, bodyLog } = await checkout();
      await hook(work, "post-checkout", "exit 1");
      expect(await open(work, { baseSha: "0".repeat(40) })).toHaveLength(1);
      expect(await readFile(bodyLog, "utf8")).toContain("Branched from HEAD");
    });

    it("puts everything back after a signal", async () => {
      const { work, look, branches } = await checkout();
      await hook(work, "post-checkout", "exit 1");
      const before = await look();
      const { abort, stop } = person();
      await expect(open(work, { abort, exec: during("git commit", stop) })).rejects.toThrow(KEPT);
      expect(await look()).toEqual(before);
      expect(await branches()).toEqual([true, false]);
    });
  });

  it("says once a PR is open that the checkout could not be put back", async () => {
    const { work } = await checkout();
    const lines = printed();
    const exec: CmdExec = async (command, args, cwd, cut) =>
      args[0] === "checkout" && args.at(-1) === "main" ? { stdout: "", stderr: "disk full", exitCode: 1 } : runCmd(command, args, cwd, cut);
    expect(await open(work, { exec })).toEqual(["https://github.com/example/repo/pull/1"]);
    expect(lines.join("")).toMatch(/pull\/1 is open\. The checkout could not be put back: git checkout -q main failed .*disk full\. HEAD is detached\. To get back, run: git checkout main\. If git refuses .* git stash pop --index after it\.\n$/);
  });

  it.each([
    ["push", "fatal: could not read Username for 'https://github.com': No such device or address"],
    ["push", "git@github.com: Permission denied (publickey)."],
    ["pr", "To get started with GitHub CLI, please run:  gh auth login"],
  ])("says what to load first when %s cannot ask for a password: %s", async (step, stderr) => {
    const { work } = await checkout();
    const exec: CmdExec = async (command, args, cwd, cut) => (args[0] === step ? { stdout: "", stderr, exitCode: 1 } : runCmd(command, args, cwd, cut));
    await expect(open(work, { exec })).rejects.toThrow(/cannot ask for a password here, so first load your key into the ssh agent \(ssh-add\), set up a git credential helper, or run gh auth login\.$/);
  });

  it("puts back a spec that a commit hook rewrote", async () => {
    const { work, look } = await checkout();
    const before = await look();
    await git(work, "config", "core.hooksPath", join(work, ".git", "hooks"));
    await mkdir(join(work, ".git", "hooks"), { recursive: true });
    await writeFile(join(work, ".git", "hooks", "pre-commit"), "#!/bin/sh\necho changed > src/a.test.ts\nexit 1\n", { mode: 0o755 });
    const err = (await open(work).catch((e: unknown) => e)) as Error;
    expect(await look()).toEqual(before);
    // A person's edit during the hook looks the same, so the replaced version can be had back.
    const object = /Rewritten during the commit and put back, that version is in git show (\w+) \(src\/a\.test\.ts\)\. The local/.exec(err.message)?.[1] ?? "";
    expect(await git(work, "show", object)).toBe("changed\n");
  });

  describe("with a hook that rewrites a spec once it is committed", () => {
    async function hooked() {
      const c = await checkout();
      await git(c.work, "config", "core.hooksPath", join(c.work, ".git", "hooks"));
      await mkdir(join(c.work, ".git", "hooks"), { recursive: true });
      await writeFile(join(c.work, ".git", "hooks", "post-commit"), "#!/bin/sh\necho changed > src/a.test.ts\n", { mode: 0o755 });
      return c;
    }

    it("still puts everything back after a signal", async () => {
      const { work, look, branches } = await hooked();
      const before = await look();
      const { abort, stop } = person();
      await expect(open(work, { abort, exec: during("git commit", stop) })).rejects.toThrow(/no pull request was opened\. Rewritten during the commit/);
      expect(await look()).toEqual(before);
      expect(await branches()).toEqual([true, false]);
    });

    it("keeps an edit made after the hook, and does not call it put back", async () => {
      const { work } = await hooked();
      const exec: CmdExec = async (command, args, cwd, cut) => {
        if (command !== "gh") return runCmd(command, args, cwd, cut);
        await writeFile(join(work, "src", "a.test.ts"), "// mine\n");
        return { stdout: "", stderr: "no network", exitCode: 1 };
      };
      const err = (await open(work, { exec }).catch((e: unknown) => e)) as Error;
      expect(err.message).toMatch(/left as it is now: src\/a\.test\.ts\. The local/);
      expect(await readFile(join(work, "src", "a.test.ts"), "utf8")).toBe("// mine\n");
    });

    it("still goes back to the branch after opening the PR", async () => {
      const { work } = await hooked();
      const lines = printed();
      expect(await open(work)).toEqual(["https://github.com/example/repo/pull/1"]);
      expect(await git(work, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main\n");
      expect(await git(work, "status", "--porcelain")).toBe("MM notes.txt\n");
      expect(lines.join("")).toMatch(/pull\/1 is open\. Rewritten during the commit and put back, that version is in git show \w+ \(src\/a\.test\.ts\)\.\n$/);
    });
  });

  it("keeps the pushed branch and says to look first when gh fails", async () => {
    const { work, look, branches } = await checkout();
    const before = await look();
    const exec: CmdExec = async (command, args, cwd, cut) => (command === "gh" ? { stdout: "", stderr: "no network", exitCode: 1 } : runCmd(command, args, cwd, cut));
    await expect(open(work, { exec })).rejects.toThrow(/no network\. Branch covergen\/20260909-u1 is pushed, but gh reported no pull request for it, so look for one before you open another\. The local/);
    expect(await look()).toEqual(before);
    expect(await branches()).toEqual([true, true]);
  });

  it("says so when the checkout could not be put back", async () => {
    const { work } = await checkout();
    const { abort, stop } = person();
    const exec: CmdExec = async (command, args, cwd, cut) =>
      args.join(" ") === "checkout -q main" ? { stdout: "", stderr: "disk full", exitCode: 1 } : during("git commit", stop)(command, args, cwd, cut);
    await expect(open(work, { abort, exec })).rejects.toThrow(/The checkout could not be put back: git checkout -q main failed .*disk full\. HEAD is detached\. To get back, run: git checkout main\. .* is kept and holds the tests\./s);
  });

  it("says how to keep a commit the person made while the checkout could not be put back", async () => {
    const { work } = await checkout();
    const { abort, stop } = person();
    const exec: CmdExec = async (command, args, cwd, cut) => {
      if (args.join(" ") !== "checkout -q main") return during("git commit", stop)(command, args, cwd, cut);
      await writeFile(join(work, "new.txt"), "new\n");
      await git(work, "add", "--", "new.txt");
      await git(work, "commit", "-q", "-m", "mine", "--", "new.txt");
      return { stdout: "", stderr: "disk full", exitCode: 1 };
    };
    const { message } = (await open(work, { abort, exec }).catch((e: unknown) => e)) as Error;
    expect(message).toContain(
      `disk full. HEAD is detached there, so keep what you committed with: git branch <name> ${(await git(work, "rev-parse", "HEAD")).slice(0, 12)}. To get back, run: git checkout main.`,
    );
  });

  describe("what is published", () => {
    it("holds no path of this machine, in the body, the commit and the sibling edit", async () => {
      const { work, bodyLog } = await checkout();
      const body = `# body\n\n- failed: Cannot find module '${work}/my notes.ts' from ${work}/src/a.ts:3:1\n`;
      await open(work, { body, maxLines: 5, sizes: FILES.map((path) => ({ path, lines: 5 })) });
      const said = "- failed: Cannot find module '[path]' from [path]:3:1\n";
      const bodies = await readFile(bodyLog, "utf8");
      expect(bodies.split(said)).toHaveLength(4);
      const commits = await git(work, "log", "--format=%B", "origin/covergen/20260909-u1", "origin/covergen/20260909-u2");
      expect(commits.split(said)).toHaveLength(3);
      for (const text of [bodies, commits]) expect(text).not.toContain(work);
    });

    it("holds none of git's own words when the base cannot be checked out, which the terminal has", async () => {
      const { work, bodyLog } = await checkout();
      const lines = printed();
      const exec: CmdExec = async (command, args, cwd, cut) =>
        args[1] === "-b" && args.length === 4 ? { stdout: "", stderr: "error: would be overwritten:\n\tnotes.txt", exitCode: 1 } : runCmd(command, args, cwd, cut);
      expect(await open(work, { exec })).toHaveLength(1);
      expect(await readFile(bodyLog, "utf8")).toContain("Branched from HEAD rather than origin/main");
      expect(await readFile(bodyLog, "utf8")).not.toContain("notes.txt");
      expect(lines.join("")).toContain("is open. Its branch was cut from HEAD, because git refused origin/main: error: would be overwritten:\n\tnotes.txt.");
    });

    it.each([
      ["at /work/app/src/a.ts:3:1", "at [path]:3:1"],
      ["(file:///work/app/src/a.ts)", "([path])"],
      [`in ${homedir()}/notes and ${tmpdir()}`, "in [path] and [path]"],
      ['"/work/app/my notes.txt" is', '"[path]" is'],
      ["/work/apple, src/work/app/a.ts and /api/items", "/work/apple, src/work/app/a.ts and /api/items"],
    ])("turns %s into %s", (text, out) => {
      expect(withoutLocalPaths(text, "/work/app")).toBe(out);
    });
  });

  describe("when told to finish on a signal", () => {
    it("opens the PR after one", async () => {
      const { work } = await checkout();
      const { abort, stop } = person();
      expect(await open(work, { abort, finishOnSignal: true, exec: during("git commit", stop) })).toEqual(["https://github.com/example/repo/pull/1"]);
      // The person's own edit is as it was, half staged, and not in the PR.
      expect(await git(work, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main\n");
      expect(await git(work, "status", "--porcelain")).toBe("MM notes.txt\n");
      expect(await git(work, "show", "--name-only", "--format=", "origin/covergen/20260909-u1")).toBe("src/a.test.ts\nsrc/old.test.ts\n");
    });

    it("stops after a second", async () => {
      const { work, look, branches } = await checkout();
      const before = await look();
      const { abort, stop } = person();
      stop();
      await expect(open(work, { abort, finishOnSignal: true, exec: during("git checkout -b", stop) })).rejects.toThrow("stopped by SIGINT. Nothing was pushed");
      expect(await look()).toEqual(before);
      expect(await branches()).toEqual([true, false]);
    });
  });

  it("starts no further spec on a moved base after a signal, and opens nothing", async () => {
    const { tmp, work, look } = await checkout();
    // A sweep starts clean and only adds specs.
    await git(work, "checkout", "HEAD", "--", "notes.txt", "src/old.test.ts");
    await writeFile(join(work, "src", "b.test.ts"), "// b\n");
    const before = await look();
    const other = join(tmp, "other");
    await git(tmp, "clone", "--quiet", join(tmp, "remote.git"), other);
    await writeFile(join(other, "theirs.txt"), "x\n");
    await git(other, "add", "--", "theirs.txt");
    await git(other, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-m", "theirs");
    await git(other, "push", "origin", "main");
    const { abort, stop } = person();
    const runSpec = vi.fn(async (): Promise<RunResult> => (stop(), { ok: true, exitCode: 0, stdout: "", stderr: "", durationMs: 1 }));
    const reverify = { runSpec, maxCommits: 9, pastDeadline: () => false, results: [] };
    await expect(open(work, { abort, files: ["src/a.test.ts", "src/b.test.ts"], baseSha: before.head.trim(), reverify })).rejects.toThrow("Nothing was pushed");
    expect(runSpec).toHaveBeenCalledTimes(1);
    expect(await look()).toEqual(before);
  });

  describe("in a split run", () => {
    const sizes = FILES.map((path) => ({ path, lines: 400 }));

    it("names what did open, and leaves the rest in the checkout", async () => {
      const { work } = await checkout();
      const { abort, stop } = person();
      const err = (await open(work, { abort, maxLines: 600, sizes, exec: during("gh pr create", stop) }).catch((e: unknown) => e)) as PrNotOpened;
      expect(err).toMatchObject({ urls: ["https://github.com/example/repo/pull/1"], opened: [FILES[0]] });
      expect(err.message).toBe("stopped by SIGINT. Nothing was pushed, and no pull request was opened. Opened before that: https://github.com/example/repo/pull/1.");
      expect(existsSync(join(work, "src", "old.test.ts"))).toBe(false);
      expect(await git(work, "status", "--porcelain", "--", ...FILES)).toBe(" D src/old.test.ts\n");
    });

    it("skips the sibling links once every PR is open", async () => {
      const { work, ghLog } = await checkout();
      const { abort, stop } = person();
      let created = 0;
      const exec: CmdExec = (command, args, cwd, cut) => {
        if (command === "gh" && (created += 1) === 2) stop();
        return runCmd(command, args, cwd, cut);
      };
      expect(await open(work, { abort, maxLines: 600, sizes, exec })).toHaveLength(2);
      expect((await readFile(ghLog, "utf8")).split("\n")).not.toContain("edit");
    });
  });
});
