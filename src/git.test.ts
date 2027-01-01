import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  changedFiles,
  changedLines,
  globToRegExp,
  isExcluded,
  isTestFile,
  listSources,
  matchesSources,
  toCwdRelative,
  treeFingerprint, gitLine } from "./git.js";
import type { GitExec } from "./git.js";
import type { RepoConfig } from "./types.js";

function repoAt(root: string, over: Partial<RepoConfig> = {}): RepoConfig {
  return {
    name: "fixture",
    root,
    runner: "rspec",
    cwd: root,
    sources: ["app/**/*.rb"],
    specPath: (rel) => `spec/${rel}`,
    ...over,
  };
}

function fakeExec(stdout: string, exitCode = 0, stderr = ""): { exec: GitExec; calls: Array<{ args: string[]; cwd: string }> } {
  const calls: Array<{ args: string[]; cwd: string }> = [];
  const exec: GitExec = async (args, cwd) => {
    calls.push({ args, cwd });
    return { stdout, stderr, exitCode };
  };
  return { exec, calls };
}

/** A committed checkout of one twelve-line file, with lines 2 and 5 then edited. */
async function edited(): Promise<{ root: string; git: (...args: string[]) => void }> {
  const root = await mkdtemp(join(tmpdir(), "covergen-changed-lines-"));
  const git = (...args: string[]): void => void execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: root, stdio: "ignore" });
  const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
  await mkdir(join(root, "app"));
  await writeFile(join(root, "app/a.rb"), `${lines.join("\n")}\n`);
  git("init", "-q");
  git("add", ".");
  git("commit", "-q", "-m", "first");
  lines[1] = "edited";
  lines[4] = "edited";
  await writeFile(join(root, "app/a.rb"), `${lines.join("\n")}\n`);
  return { root, git };
}

describe("changedFiles", () => {
  it("calls git diff --name-only with the ref in the repo root", async () => {
    const { exec, calls } = fakeExec("app/a.rb\n");
    await changedFiles("/repo", "origin/main", { exec, exists: () => true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args).toEqual(["diff", "--name-only", "--relative", "--end-of-options", "origin/main", "--"]);
    expect(calls[0]?.cwd).toBe("/repo");
  });

  it("returns one path per line, trimmed", async () => {
    const { exec } = fakeExec("app/a.rb\napp/b.rb\n\n");
    const out = await changedFiles("/repo", "HEAD~3", { exec, exists: () => true });
    expect(out).toEqual(["app/a.rb", "app/b.rb"]);
  });

  it("filters out files that no longer exist", async () => {
    const { exec } = fakeExec("app/a.rb\napp/gone.rb\n");
    const out = await changedFiles("/repo", "HEAD~1", {
      exec,
      exists: (abs) => !abs.endsWith("gone.rb"),
    });
    expect(out).toEqual(["app/a.rb"]);
  });

  it("dedupes repeated paths", async () => {
    const { exec } = fakeExec("app/a.rb\napp/a.rb\n");
    const out = await changedFiles("/repo", "HEAD", { exec, exists: () => true });
    expect(out).toEqual(["app/a.rb"]);
  });

  it("throws with the git stderr when the diff fails", async () => {
    const { exec } = fakeExec("", 128, "fatal: bad revision 'nope'");
    await expect(changedFiles("/repo", "nope", { exec, exists: () => true })).rejects.toThrow(/bad revision/);
  });

  it("lists the same files as a plain git diff for a branch, a commit and a tag", async () => {
    const { root, git } = await edited();
    git("tag", "v1");
    await writeFile(join(root, "app/b.rb"), "new\n");
    await writeFile(join(root, "top.rb"), "new\n");
    await writeFile(join(root, "untracked.rb"), "new\n");
    git("add", "app/b.rb", "top.rb");
    git("commit", "-q", "-m", "second");
    const plain = (ref: string): string[] => execFileSync("git", ["diff", "--name-only", ref], { cwd: root }).toString().trim().split("\n");
    for (const ref of ["v1", "HEAD~1", "HEAD~1..HEAD"]) expect(await changedFiles(root, ref)).toEqual(plain(ref));
    expect(await changedFiles(root, "v1")).toEqual(["app/a.rb", "app/b.rb", "top.rb"]);
    expect(await changedFiles(root, "HEAD")).toEqual(["app/a.rb"]);
    await rm(root, { recursive: true, force: true });
  });

  it.each(["--output=app/a.rb", "--cached", "--stat", "--", "", "nope", "app"])("refuses %j as a ref, and changes no file", async (ref) => {
    const { root } = await edited();
    const before = await readFile(join(root, "app/a.rb"), "utf8");
    await expect(changedFiles(root, ref)).rejects.toThrow(`git diff --name-only ${ref} failed`);
    expect(await readFile(join(root, "app/a.rb"), "utf8")).toBe(before);
    await rm(root, { recursive: true, force: true });
  });

  it("gives paths from the folder it was asked about when that is inside a larger checkout", async () => {
    const { root, git } = await edited();
    // Changed outside the folder, and named like an unchanged file inside it.
    await mkdir(join(root, "app/app"));
    await writeFile(join(root, "app/app/a.rb"), "same\n");
    git("add", "app/app");
    git("commit", "-q", "-m", "second");
    expect(await changedFiles(join(root, "app"), "HEAD")).toEqual(["a.rb"]);
    await rm(root, { recursive: true, force: true });
  });
});

describe("changedLines", () => {
  const lines = async (stdout: string): Promise<Record<string, number[]>> => Object.fromEntries(await changedLines("/repo", "main", { exec: fakeExec(stdout).exec }));

  it("asks git for a zero-context diff against the ref in the repo root, with every option pinned", async () => {
    const { exec, calls } = fakeExec("");
    expect((await changedLines("/repo", "origin/main", { exec })).size).toBe(0);
    expect(calls).toEqual([{ args: ["-c", "core.quotePath=false", "diff", "--unified=0", "--no-color", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", "--relative", "--find-renames", "-l1000", "--ignore-submodules=all", "--no-textconv", "--text", "--end-of-options", "origin/main", "--"], cwd: "/repo" }]);
  });

  it("gives the new-side line numbers of added and modified hunks, and merges the hunks of one file", async () => {
    const diff = [
      "diff --git a/app/a.rb b/app/a.rb",
      "index 1111111..2222222 100644",
      "--- a/app/a.rb",
      "+++ b/app/a.rb",
      "@@ -3 +3 @@ def a",
      "-old",
      "+new",
      "@@ -10,0 +11,2 @@",
      "+one",
      "+two",
      "",
    ].join("\n");
    expect(await lines(diff)).toEqual({ "app/a.rb": [3, 11, 12] });
  });

  it("adds nothing for a hunk that only deletes", async () => {
    const diff = ["--- a/app/a.rb", "+++ b/app/a.rb", "@@ -4,2 +3,0 @@", "-gone", "-gone too", "@@ -9 +7 @@", "-was", "+is", ""].join("\n");
    expect(await lines(diff)).toEqual({ "app/a.rb": [7] });
    const only = ["--- a/app/b.rb", "+++ b/app/b.rb", "@@ -4,2 +3,0 @@", "-gone", "-gone too", ""].join("\n");
    expect(await lines(only)).toEqual({});
  });

  it("gives every line of a new file, and ignores a deleted one", async () => {
    const diff = [
      "diff --git a/app/new.rb b/app/new.rb",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/app/new.rb",
      "@@ -0,0 +1,3 @@",
      "+a",
      "+b",
      "+c",
      "diff --git a/app/gone.rb b/app/gone.rb",
      "deleted file mode 100644",
      "--- a/app/gone.rb",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-a",
      "-b",
      "",
    ].join("\n");
    expect(await lines(diff)).toEqual({ "app/new.rb": [1, 2, 3] });
    // Whatever follows a header that names no file in the checkout belongs to no file.
    expect(await lines(["--- a/app/gone.rb", "+++ /dev/null", "@@ -1 +1 @@", "-a", "+b", ""].join("\n"))).toEqual({});
  });

  it("does not take an added line that reads like a header for one", async () => {
    const diff = ["--- a/app/a.rb", "+++ b/app/a.rb", "@@ -1,0 +2,2 @@", "+++ b/app/fake.rb", "+@@ -1 +50 @@", "\\ No newline at end of file", "@@ -9 +11 @@", "-was", "+is", ""].join("\n");
    expect(await lines(diff)).toEqual({ "app/a.rb": [2, 3, 11] });
    // The note after an old last line sits inside the hunk and is not one of its counted lines.
    const noted = ["--- a/app/a.rb", "+++ b/app/a.rb", "@@ -1 +1 @@", "-was", "\\ No newline at end of file", "+++ b/app/fake.rb", "@@ -9 +11 @@", "-was", "+is", ""].join("\n");
    expect(await lines(noted)).toEqual({ "app/a.rb": [1, 11] });
  });

  it("reads a path git quoted, and one that ends in a tab because it holds a space", async () => {
    const diff = ['--- "a/app/caf\\303\\251 \\"x\\".rb"', '+++ "b/app/caf\\303\\251 \\"x\\".rb"', "@@ -1 +1 @@", "-a", "+b", "--- a/app/my file.rb\t", "+++ b/app/my file.rb\t", "@@ -2 +2 @@", "-a", "+b", ""].join("\n");
    expect(await lines(diff)).toEqual({ 'app/caf\u00e9 "x".rb': [1], "app/my file.rb": [2] });
  });

  it("throws with the git stderr when the diff fails", async () => {
    const { exec } = fakeExec("", 128, "fatal: bad revision 'nope'");
    await expect(changedLines("/repo", "nope", { exec })).rejects.toThrow(/git diff --unified=0 nope failed in \/repo: fatal: bad revision 'nope'/);
  });

  it("reads a real repo: an edit, an added line, a deleted line, a new tracked file and a deleted one", async () => {
    const root = await mkdtemp(join(tmpdir(), "covergen-changed-lines-"));
    const git = (...args: string[]): void => void execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: root, stdio: "ignore" });
    await mkdir(join(root, "app"), { recursive: true });
    await writeFile(join(root, "app/a.rb"), "one\ntwo\nthree\nfour\n");
    await writeFile(join(root, "app/gone.rb"), "x\n");
    git("init", "-q");
    // A user's own prefix setting must not change what is parsed.
    git("config", "diff.mnemonicPrefix", "true");
    git("add", ".");
    git("commit", "-q", "-m", "first");
    await writeFile(join(root, "app/a.rb"), "one\nTWO\nfour\nfive\n");
    await rm(join(root, "app/gone.rb"));
    await writeFile(join(root, "app/new file.rb"), "n\n");
    await writeFile(join(root, "app/untracked.rb"), "u\n");
    git("add", "app/new file.rb");
    expect(Object.fromEntries(await changedLines(root, "HEAD"))).toEqual({ "app/a.rb": [2, 4], "app/new file.rb": [1] });
    await expect(changedLines(root, "no-such-ref")).rejects.toThrow(/no-such-ref/);
    await rm(root, { recursive: true, force: true });
  });

  it("does not count the unchanged lines between two hunks a user's git setting joins", async () => {
    const { root, git } = await edited();
    git("config", "diff.interHunkContext", "5");
    expect(Object.fromEntries(await changedLines(root, "HEAD"))).toEqual({ "app/a.rb": [2, 5] });
    await rm(root, { recursive: true, force: true });
  });

  it("numbers the lines of the file itself, not of a text conversion the checkout sets up", async () => {
    const { root, git } = await edited();
    git("config", "diff.shifted.textconv", "sed 1d");
    await writeFile(join(root, ".git/info/attributes"), "*.rb diff=shifted\n");
    expect(Object.fromEntries(await changedLines(root, "HEAD"))).toEqual({ "app/a.rb": [2, 5] });
    await rm(root, { recursive: true, force: true });
  });

  it("refuses a folder given where a ref belongs, instead of comparing with the index", async () => {
    const { root } = await edited();
    await expect(changedLines(root, "app")).rejects.toThrow(/git diff --unified=0 app failed/);
    await rm(root, { recursive: true, force: true });
  });

  it.each(["--output=app/a.rb", "--cached", "--stat", "--", ""])("refuses %j as a ref, and changes no file", async (ref) => {
    const { root } = await edited();
    const before = await readFile(join(root, "app/a.rb"), "utf8");
    await expect(changedLines(root, ref)).rejects.toThrow(`git diff --unified=0 ${ref} failed`);
    expect(await readFile(join(root, "app/a.rb"), "utf8")).toBe(before);
    await rm(root, { recursive: true, force: true });
  });

  it("counts only the changed lines when the environment asks git for lines around them, blank ones included", async () => {
    const { root, git } = await edited();
    await writeFile(join(root, "app/b.rb"), "one\n\nthree\n");
    git("add", ".");
    git("commit", "-q", "-m", "second");
    await writeFile(join(root, "app/b.rb"), "one\n\nTHREE\n");
    git("config", "diff.suppressBlankEmpty", "true");
    vi.stubEnv("GIT_DIFF_OPTS", "-u5");
    try {
      expect(Object.fromEntries(await changedLines(root, "HEAD"))).toEqual({ "app/b.rb": [3] });
      expect(Object.fromEntries(await changedLines(root, "HEAD~1"))).toEqual({ "app/a.rb": [2, 5], "app/b.rb": [1, 2, 3] });
    } finally {
      vi.unstubAllEnvs();
    }
    await rm(root, { recursive: true, force: true });
  });

  it.each([
    ["diff.renames", "false"],
    ["diff.renames", "copies"],
    ["diff.renameLimit", "1"],
  ])("counts the edited lines of a renamed file and every line of a copy, with %s set to %s", async (key, value) => {
    const { root, git } = await edited();
    const other = Array.from({ length: 12 }, (_, i) => `other ${i + 1}`);
    await writeFile(join(root, "app/b.rb"), `${other.join("\n")}\n`);
    git("add", ".");
    git("commit", "-q", "-m", "second");
    git("config", key, value);
    const a = (await readFile(join(root, "app/a.rb"), "utf8")).replace("line 9\n", "moved\n");
    other[2] = "moved";
    git("mv", "app/a.rb", "app/a2.rb");
    git("mv", "app/b.rb", "app/b2.rb");
    await writeFile(join(root, "app/a2.rb"), a);
    await writeFile(join(root, "app/b2.rb"), `${other.join("\n")}\n`);
    git("add", ".");
    expect(Object.fromEntries(await changedLines(root, "HEAD"))).toEqual({ "app/a2.rb": [9], "app/b2.rb": [3] });
    git("commit", "-q", "-m", "third");
    // The original changes too, which is when git looks for a copy of it.
    await writeFile(join(root, "app/copy.rb"), a);
    await writeFile(join(root, "app/a2.rb"), a.replace("line 1\n", "first\n"));
    git("add", ".");
    expect(Object.fromEntries(await changedLines(root, "HEAD"))).toEqual({ "app/a2.rb": [1], "app/copy.rb": Array.from({ length: 12 }, (_, i) => i + 1) });
    await rm(root, { recursive: true, force: true });
  });

  it.each(["short", "log", "diff"])("counts nothing in a submodule, with diff.submodule set to %s", async (value) => {
    const { root, git } = await edited();
    const inner = await edited();
    git("-c", "protocol.file.allow=always", "submodule", "add", "-q", inner.root, "lib");
    git("commit", "-q", "-m", "second", "--", "lib", ".gitmodules");
    git("config", "diff.submodule", value);
    await writeFile(join(root, "lib/app/a.rb"), "changed\n");
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "commit", "-qam", "inside"], { cwd: join(root, "lib"), stdio: "ignore" });
    expect(Object.fromEntries(await changedLines(root, "HEAD"))).toEqual({ "app/a.rb": [2, 5] });
    await rm(root, { recursive: true, force: true });
    await rm(inner.root, { recursive: true, force: true });
  });

  it("reads a path that holds both a quote and an emoji", async () => {
    const { root, git } = await edited();
    await writeFile(join(root, 'app/"🚗" café.rb'), "n\n");
    git("add", ".");
    expect((await changedLines(root, "HEAD")).get('app/"🚗" café.rb')).toEqual([1]);
    await rm(root, { recursive: true, force: true });
  });

  it("gives paths from the folder it was asked about when that is inside a larger checkout", async () => {
    const { root, git } = await edited();
    await writeFile(join(root, "outside.rb"), "n\n");
    git("add", ".");
    expect(Object.fromEntries(await changedLines(join(root, "app"), "HEAD"))).toEqual({ "a.rb": [2, 5] });
    await rm(root, { recursive: true, force: true });
  });

  it("counts the lines of a file the checkout marks as not to be diffed", async () => {
    const { root } = await edited();
    await writeFile(join(root, ".git/info/attributes"), "*.rb -diff\n");
    expect(Object.fromEntries(await changedLines(root, "HEAD"))).toEqual({ "app/a.rb": [2, 5] });
    await rm(root, { recursive: true, force: true });
  });
});

describe("treeFingerprint", () => {
  it("changes when dirty file contents change without changing porcelain status", async () => {
    let contents = Buffer.from("first");
    const exec: GitExec = async (args) => {
      const command = args.join(" ");
      if (command === "rev-parse HEAD") return { stdout: "abc123\n", stderr: "", exitCode: 0 };
      if (command === "status --porcelain=v1 -z --untracked-files=all") {
        return { stdout: " M app/a.rb\0", stderr: "", exitCode: 0 };
      }
      if (command === "diff --name-only -z --ignore-submodules=none") {
        return { stdout: "app/a.rb\0", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    };
    const deps = { exec, readFile: async () => contents };

    const first = await treeFingerprint("/repo", deps);
    contents = Buffer.from("second");
    const second = await treeFingerprint("/repo", deps);

    expect(second).not.toBe(first);
  });

  it("ignores generated state directories", async () => {
    const exec: GitExec = async (args) => {
      const command = args.join(" ");
      if (command === "rev-parse HEAD") return { stdout: "abc123\n", stderr: "", exitCode: 0 };
      if (command === "diff --name-only -z --ignore-submodules=none") {
        return { stdout: "app/a.rb\0.covergen/state.json\0cache/state.json\0", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    };
    const readFile = vi.fn(async (_path: string) => Buffer.from("contents"));

    await treeFingerprint("/repo", { exec, readFile, exclude: ["/cache"] });

    expect(readFile.mock.calls.map(([path]) => path)).toEqual(["/repo/app/a.rb"]);
  });

  it("fingerprints dirty submodule contents instead of failing on the directory", async () => {
    let nestedContents = Buffer.from("first");
    const exec: GitExec = async (args, cwd) => {
      const command = args.join(" ");
      if (command === "rev-parse HEAD") {
        return { stdout: cwd === "/repo" ? "parent\n" : "nested\n", stderr: "", exitCode: 0 };
      }
      if (command === "diff --name-only -z --ignore-submodules=none") {
        return { stdout: cwd === "/repo" ? "vendor/pkg\0" : "src/a.ts\0", stderr: "", exitCode: 0 };
      }
      if (command === "ls-files --stage -- vendor/pkg") {
        return { stdout: "160000 abcdef 0\tvendor/pkg\n", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    };
    const readFile = async (path: string): Promise<Buffer> => {
      if (path === "/repo/vendor/pkg") {
        throw Object.assign(new Error("directory"), { code: "EISDIR" });
      }
      return nestedContents;
    };

    const first = await treeFingerprint("/repo", { exec, readFile });
    nestedContents = Buffer.from("second");
    const second = await treeFingerprint("/repo", { exec, readFile });

    expect(second).not.toBe(first);
  });

  it("fingerprints a symlink by its destination", async () => {
    let target = "first.ts";
    const exec: GitExec = async (args) => {
      const command = args.join(" ");
      if (command === "rev-parse HEAD") return { stdout: "abc123\n", stderr: "", exitCode: 0 };
      if (command === "diff --name-only -z --ignore-submodules=none") {
        return { stdout: "src/current.ts\0", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    };
    const opts = {
      exec,
      readFile: async () => Buffer.from("same contents"),
      lstat: async () => ({ isSymbolicLink: () => true }),
      readlink: async () => target,
    };

    const first = await treeFingerprint("/repo", opts);
    target = "second.ts";
    const second = await treeFingerprint("/repo", opts);

    expect(second).not.toBe(first);
  });
});

describe("isTestFile", () => {
  it("recognizes the shapes each runner uses", () => {
    expect(isTestFile("spec/services/foo_spec.rb")).toBe(true);
    expect(isTestFile("test/foo_test.rb")).toBe(true);
    expect(isTestFile("src/__tests__/foo.ts")).toBe(true);
    expect(isTestFile("src/foo.test.ts")).toBe(true);
    expect(isTestFile("src/foo.spec.tsx")).toBe(true);
    expect(isTestFile("app/services/foo.rb")).toBe(false);
    expect(isTestFile("src/latest.ts")).toBe(false);
  });
});

describe("globToRegExp", () => {
  it("matches ** across directories and * within one segment", () => {
    expect(globToRegExp("app/**/*.rb").test("app/services/foo.rb")).toBe(true);
    expect(globToRegExp("app/**/*.rb").test("app/foo.rb")).toBe(true);
    expect(globToRegExp("app/**/*.rb").test("lib/foo.rb")).toBe(false);
    expect(globToRegExp("src/*.ts").test("src/a/b.ts")).toBe(false);
  });

  it("supports brace alternation", () => {
    const re = globToRegExp("src/**/*.{ts,tsx}");
    expect(re.test("src/a/b.tsx")).toBe(true);
    expect(re.test("src/a/b.js")).toBe(false);
  });
});

describe("matchesSources", () => {
  const repo = repoAt("/repo", { sources: ["app/**/*.rb", "lib/**/*.rb"] });

  it("matches any configured glob", () => {
    expect(matchesSources(repo, "app/services/foo.rb")).toBe(true);
    expect(matchesSources(repo, "lib/tasks/x.rb")).toBe(true);
    expect(matchesSources(repo, "config/routes.rb")).toBe(false);
  });

  it("never matches a test file", () => {
    expect(matchesSources(repo, "app/services/foo_spec.rb")).toBe(false);
  });

  it("lets exclude win over sources", () => {
    const narrowed = repoAt("/repo", { sources: ["src/**/*.ts", "src/**/*.tsx"], exclude: ["**/*.tsx"] });
    expect(matchesSources(narrowed, "src/lib/a.ts")).toBe(true);
    expect(matchesSources(narrowed, "src/ui/Button.tsx")).toBe(false);
  });
});

describe("isExcluded", () => {
  it("is false when nothing is configured", () => {
    expect(isExcluded(repoAt("/repo"), "app/a.rb")).toBe(false);
  });

  it("matches directories as well as extensions", () => {
    const repo = repoAt("/repo", { exclude: ["src/generated/**", "**/*.tsx"] });
    expect(isExcluded(repo, "src/generated/schema.ts")).toBe(true);
    expect(isExcluded(repo, "src/ui/Button.tsx")).toBe(true);
    expect(isExcluded(repo, "src/lib/a.ts")).toBe(false);
  });
});

describe("toCwdRelative", () => {
  it("rebases repo root paths onto a monorepo cwd and drops the rest", () => {
    const repo = repoAt("/repo", { cwd: "/repo/apps/web" });
    expect(toCwdRelative(repo, ["apps/web/src/a.ts", "apps/api/src/b.ts", "README.md"])).toEqual(["src/a.ts"]);
  });

  it("is a no-op when cwd is the root", () => {
    const repo = repoAt("/repo");
    expect(toCwdRelative(repo, ["app/a.rb"])).toEqual(["app/a.rb"]);
  });
});

describe("listSources", () => {
  it("expands globs relative to cwd and excludes test files", async () => {
    const root = await mkdtemp(join(tmpdir(), "covergen-git-"));
    await mkdir(join(root, "app/services"), { recursive: true });
    await mkdir(join(root, "spec/services"), { recursive: true });
    await mkdir(join(root, "node_modules/pkg"), { recursive: true });
    await writeFile(join(root, "app/services/foo.rb"), "class Foo; end\n");
    await writeFile(join(root, "app/services/bar.rb"), "class Bar; end\n");
    await writeFile(join(root, "app/services/foo_spec.rb"), "# spec\n");
    await writeFile(join(root, "spec/services/foo_spec.rb"), "# spec\n");
    await writeFile(join(root, "node_modules/pkg/index.rb"), "# vendored\n");

    const repo = repoAt(root, { sources: ["app/**/*.rb", "**/*.rb"] });
    const out = await listSources(repo);
    expect(out).toContain("app/services/foo.rb");
    expect(out).toContain("app/services/bar.rb");
    expect(out).not.toContain("app/services/foo_spec.rb");
    expect(out).not.toContain("spec/services/foo_spec.rb");
    expect(out.some((p) => p.startsWith("node_modules/"))).toBe(false);
  });

  it("drops paths matched by exclude", async () => {
    const root = await mkdtemp(join(tmpdir(), "covergen-git-"));
    await mkdir(join(root, "src/ui"), { recursive: true });
    await writeFile(join(root, "src/ui/Button.tsx"), "export const Button = () => null;\n");
    await writeFile(join(root, "src/ui/format.ts"), "export const f = () => 1;\n");
    const repo = repoAt(root, { sources: ["src/**/*.ts", "src/**/*.tsx"], exclude: ["**/*.tsx"] });
    expect(await listSources(repo)).toEqual(["src/ui/format.ts"]);
  });

  it("returns a sorted deduped list even when globs overlap", async () => {
    const root = await mkdtemp(join(tmpdir(), "covergen-git-"));
    await mkdir(join(root, "app"), { recursive: true });
    await writeFile(join(root, "app/b.rb"), "\n");
    await writeFile(join(root, "app/a.rb"), "\n");
    const repo = repoAt(root, { sources: ["app/*.rb", "app/**/*.rb"] });
    expect(await listSources(repo)).toEqual(["app/a.rb", "app/b.rb"]);
  });
});

it("runs git and maps success, git failure, and spawn failure to exit codes", async () => {
  const { runGit } = await import("./git.js");
  const root = await mkdtemp(join(tmpdir(), "covergen-git-"));

  const ok = await runGit(["--version"], root);
  expect(ok.exitCode).toBe(0);
  expect(ok.stdout).toMatch(/^git version/);

  const failed = await runGit(["rev-parse", "--verify", "refs/heads/covergen-missing-ref"], root);
  expect(failed.exitCode).toBe(128);
  expect(failed.stderr).toMatch(/fatal/);

  const unspawnable = await runGit(["--version"], join(root, "does-not-exist"));
  expect(unspawnable.exitCode).toBe(1);
  expect(unspawnable.stdout).toBe("");
});

  it("throws with the git stderr when a fingerprint command fails", async () => {
    const { exec } = fakeExec("", 128, "fatal: not a git repository\n");
    await expect(treeFingerprint("/repo", { exec, readFile: async () => Buffer.from("") })).rejects.toThrow(
      /^git .+ failed in \/repo: fatal: not a git repository$/,
    );
  });

  it("records a deleted dirty file with a missing marker after its path", async () => {
    const lstat = async () => ({ isSymbolicLink: () => false });
    const readFile = async (): Promise<Buffer> => {
      throw Object.assign(new Error("gone"), { code: "ENOENT" });
    };
    const deleted: GitExec = async (args) => {
      const command = args.join(" ");
      if (command === "rev-parse HEAD") return { stdout: "abc123\n", stderr: "", exitCode: 0 };
      if (command === "diff --name-only -z --ignore-submodules=none") {
        return { stdout: "app/gone.rb\0", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    };
    // A clean tree whose HEAD already spells out the same path-then-missing record.
    const clean: GitExec = async (args) =>
      args.join(" ") === "rev-parse HEAD"
        ? { stdout: "abc123\0path\0app/gone.rb\0missing\n", stderr: "", exitCode: 0 }
        : { stdout: "", stderr: "", exitCode: 0 };

    const fromDeleted = await treeFingerprint("/repo", { exec: deleted, readFile, lstat });
    const fromClean = await treeFingerprint("/repo", { exec: clean, readFile, lstat });

    expect(fromDeleted).toBe(fromClean);
  });

  it("rethrows read errors other than missing files and submodule directories", async () => {
    const exec: GitExec = async (args) => {
      const command = args.join(" ");
      if (command === "rev-parse HEAD") return { stdout: "abc123\n", stderr: "", exitCode: 0 };
      if (command === "diff --name-only -z --ignore-submodules=none") {
        return { stdout: "app/secret.rb\0", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    };
    const readFile = async (): Promise<Buffer> => {
      throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    };

    await expect(
      treeFingerprint("/repo", { exec, readFile, lstat: async () => ({ isSymbolicLink: () => false }) }),
    ).rejects.toMatchObject({ code: "EACCES" });
  });

it("matches ? as exactly one character within a segment", () => {
  const re = globToRegExp("src/a?.ts");
  expect(re.test("src/ab.ts")).toBe(true);
  expect(re.test("src/a.ts")).toBe(false);
  expect(re.test("src/abc.ts")).toBe(false);
  expect(re.test("src/a/.ts")).toBe(false);
});

it("rethrows lstat failures other than a missing file", async () => {
  const exec: GitExec = async (args) => {
    const command = args.join(" ");
    if (command === "rev-parse HEAD") return { stdout: "abc123\n", stderr: "", exitCode: 0 };
    if (command === "diff --name-only -z --ignore-submodules=none") {
      return { stdout: "app/a.rb\0", stderr: "", exitCode: 0 };
    }
    return { stdout: "", stderr: "", exitCode: 0 };
  };
  const opts = {
    exec,
    readFile: async () => Buffer.from("contents"),
    lstat: async () => {
      throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    },
  };

  await expect(treeFingerprint("/repo", opts)).rejects.toMatchObject({ code: "EACCES", message: "permission denied" });
});

describe("gitLine", () => {
  it("prints a line a shell reads back word for word", () => {
    const words = ["restore", "--source=abc", "--", "src/a b's.test.ts", "src/$x.test.ts"];
    const line = gitLine("/tmp/my repo", ...words);
    expect(execFileSync("sh", ["-c", `git() { printf '%s\\n' "$@"; }; ${line}`]).toString().trimEnd().split("\n")).toEqual(["-C", "/tmp/my repo", ...words]);
  });
});
