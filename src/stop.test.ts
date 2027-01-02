/**
 * Real signals, sent to the real command on a throwaway repo: whenever the
 * command had a bug planted, the files are afterwards what they were, byte for
 * byte and with the same mode. Both files are Latin-1 with CRLF line ends, so one
 * put back from decoded text, with its line ends changed or half written, shows. A
 * local server replays the model's answers.
 *
 * The second half does the same for the steps that open a pull request, against a
 * bare repository on disk and a stand-in for `gh`.
 */

import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "..");
const TSX = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

const latin1Crlf = (lines: string[]): Buffer => Buffer.from(`${lines.join("\r\n")}\r\n`, "latin1");
const SOURCE = latin1Crlf([
  "// caf\xe9 prices",
  "export function fee(amount: number): number {",
  "  if (amount > 20) return 20;",
  "  return amount;",
  "}",
  "",
  "export function ship(grams: number): number {",
  "  if (grams > 2000) {",
  "    return 800;",
  "  }",
  "  return 400;",
  "}",
]);
const SPEC = [
  "// caf\xe9",
  'import assert from "node:assert/strict";',
  'import { it } from "node:test";',
  'import { fee, ship } from "./price.js";',
  // Long enough for a signal to land in a run, short enough for the next bug to be due before the later second signal.
  "await new Promise((r) => setTimeout(r, 100));",
  'it("caps the fee", () => {',
  "  assert.equal(fee(30), 20);",
  "  assert.equal(fee(5), 5);",
  "});",
];
const WEAK = ['it("ships", () => {', "  ship(2001);", "  ship(1);", "});"];
/** Checks nothing and covers nothing the first case does not, so `audit --pr` cuts it. */
const REDUNDANT = ['it("again", () => {', "  fee(30);", "  fee(5);", "});"];
const STRONG = `it("ships", () => {
  assert.equal(ship(2001), 800);
  assert.equal(ship(2000), 400);
});`;

type Signals = [delayMs: number, signal: NodeJS.Signals][];

async function until(done: () => boolean): Promise<void> {
  while (!done()) await new Promise((r) => setTimeout(r, 5));
}

/** A committed repo with these cases added to its spec, a config for it, and a server that answers for the model. */
async function workspace(cases: string[]) {
  const root = mkdtempSync(join(tmpdir(), "covergen-stop-"));
  const repo = join(root, "app");
  const files = { "src/price.ts": SOURCE, "src/price.test.ts": latin1Crlf([...SPEC, ...cases]) };
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "package.json"), '{"name":"app","private":true,"type":"module"}\n');
  writeFileSync(join(repo, ".gitignore"), "node_modules\n.covergen/\n");
  symlinkSync(join(ROOT, "node_modules"), join(repo, "node_modules"), "dir");
  for (const [rel, bytes] of Object.entries(files)) {
    writeFileSync(join(repo, rel), bytes);
    chmodSync(join(repo, rel), 0o640);
  }
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { cwd: repo });
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "--no-verify", "-m", "start");

  let calls = 0;
  const server = createServer((req, res) => {
    req.resume().on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url?.endsWith("/models")) return res.end('{"data":[{"id":"m"}]}');
      calls += 1;
      const content = `\`\`\`ts\n${STRONG}\n\`\`\``;
      res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const config = join(root, "covergen.yaml");
  writeFileSync(
    config,
    `generator: openai-compatible
openai_compatible:
  base_url: http://127.0.0.1:${(server.address() as AddressInfo).port}/v1
  model: m
refresh_base: false
gate:
  k: 2
repos:
  - name: app
    root: ./app
    runner: node-test
    sources: ["src/**/*.ts"]
    exclude: ["**/*.test.ts"]
`,
  );
  const { NODE_OPTIONS: _options, ...env } = process.env;
  /** Start covergen as the leader of its own process group, as a shell does. */
  const start = (args: string[], extra: Record<string, string> = {}) => {
    const child = spawn(process.execPath, ["--import", TSX, join(ROOT, "src/cli.ts"), "--config", config, "--log-level", "silent", ...args], {
      cwd: root,
      env: { ...env, ...extra },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const seen = { output: "", end: undefined as { code: number | null; signal: NodeJS.Signals | null } | undefined };
    child.stdout.on("data", (d: Buffer) => (seen.output += d.toString()));
    child.stderr.on("data", (d: Buffer) => (seen.output += d.toString()));
    const closed = new Promise<void>((r) => child.on("close", (code, signal) => ((seen.end = { code, signal }), r())));
    return { child, seen, closed };
  };
  const close = (): void => {
    server.closeAllConnections();
    server.close();
    killUnder(root);
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  };
  return { root, repo, files, git, start, close, calls: () => calls };
}

/** Run the command, send the signals from the moment a bug is planted, and read what is left. */
async function stopped(args: string[], signals: Signals, afterModelCall: boolean) {
  const { repo, files, git, start, close, calls } = await workspace(args[0] === "audit" ? WEAK : []);
  const { child, seen, closed } = start(args);
  try {
    const source = join(repo, "src/price.ts");
    await until(() => seen.end !== undefined || ((!afterModelCall || calls() > 0) && !readFileSync(source).equals(SOURCE)));
    if (seen.end) throw new Error(`the command ended before a bug was planted:\n${seen.output}`);
    const callsBefore = calls();
    for (const [delay, signal] of signals) {
      await new Promise((r) => setTimeout(r, delay));
      child.kill(signal);
    }
    await closed;
    const runs = join(repo, ".covergen/runs");
    const journals = existsSync(runs) ? readdirSync(runs).filter((f) => !f.endsWith(".audit.json")) : [];
    return {
      end: seen.end,
      exact: Object.fromEntries(Object.entries(files).map(([rel, bytes]) => [rel, readFileSync(join(repo, rel)).equals(bytes)])),
      modes: Object.keys(files).map((rel) => (statSync(join(repo, rel)).mode & 0o777).toString(8)),
      status: git("status", "--porcelain").toString(),
      moreCalls: calls() - callsBefore,
      journals: journals.map((f) => (JSON.parse(readFileSync(join(runs, f), "utf8")) as { status: string }).status),
    };
  } finally {
    child.kill("SIGKILL");
    close();
  }
}

/** A second signal ends the command, not the test run it had started. Those started here, by their folder. */
function killUnder(root: string): void {
  if (!existsSync("/proc")) return;
  for (const pid of readdirSync("/proc").filter((p) => /^\d+$/.test(p))) {
    try {
      if (readlinkSync(`/proc/${pid}/cwd`).startsWith(root)) process.kill(Number(pid), "SIGKILL");
    } catch {
      // Gone already, or not ours to read.
    }
  }
}

const one: Signals = [[0, "SIGINT"]];
const PATTERNS: [string, Signals][] = [
  ["one signal", one],
  ["two signals 50 ms apart", [...one, [50, "SIGINT"]]],
  ["two signals 400 ms apart", [...one, [400, "SIGINT"]]],
];

/** Each command, the journal one signal leaves, and whether the bug to wait for comes after the first model call. */
const COMMANDS: [args: string[], journals: string[], afterModelCall: boolean][] = [
  [["run", "--repo", "app", "--file", "src/price.ts"], ["aborted"], true],
  [["sweep", "--all"], ["aborted"], true],
  [["sweep", "--repo", "app"], ["aborted"], true],
  [["compare", "--repo", "app", "--file", "src/price.ts", "--generators", "openai-compatible,openai-compatible"], [], true],
  [["audit", "--repo", "app"], [], false],
  [["audit", "--repo", "app", "--pr"], [], false],
  [["audit", "--repo", "app", "--gaps"], [], false],
  [["audit", "--repo", "app", "--fix"], ["aborted"], true],
];

describe.concurrent("a signal while a bug is planted", () => {
  for (const [args, journals, afterModelCall] of COMMANDS) {
    for (const [name, signals] of PATTERNS) {
      it(`${args.join(" ")}: every file is as it was after ${name}`, { timeout: 180_000 }, async () => {
        const left = await stopped(args, signals, afterModelCall);
        expect(left).toMatchObject({ exact: { "src/price.ts": true, "src/price.test.ts": true }, modes: ["640", "640"], status: "", moreCalls: 0 });
        if (signals.length === 1) expect(left).toMatchObject({ end: { code: 130 }, journals });
        // The second one ends the process, unless the work in hand was done first.
        else expect([{ code: null, signal: "SIGINT" }, { code: 130, signal: null }]).toContainEqual(left.end);
      });
    }
  }

  it.each([
    ["SIGTERM", 143],
    ["SIGHUP", 129],
    ["SIGQUIT", 131],
  ] as const)("plain audit exits by the signal's own code on %s", { timeout: 180_000 }, async (signal, code) => {
    expect(await stopped(["audit", "--repo", "app"], [[0, signal]], false)).toMatchObject({ end: { code }, exact: { "src/price.ts": true }, status: "" });
  });
});

/** The steps that change something, by how their command line starts. */
const STEPS = { checkout: "git checkout -b", commit: "git commit -F", push: "git push --no-follow-tags", gh: "gh pr create", back: "git checkout main" } as const;
type Step = keyof typeof STEPS;

/**
 * Stands in front of git and gh. The first command that starts with $STOP_AT sends
 * the signal from inside the step, to covergen or to its whole group, and then goes
 * on with the work, if it is still alive to do it. The first that starts with $DO_AT
 * runs $DO before it, and fails when $DO_FAIL is set.
 */
const SHIM = `#!/bin/sh
name=$(basename "$0")
case "$name $*" in
"$STOP_AT"*)
  if mkdir "$STOP_DIR/fired" 2>/dev/null; then
    kill -INT "$STOP_WHO$PPID"
    sleep 0.2
    if [ -n "$STOP_AGAIN" ]; then
      kill -INT "$STOP_WHO$PPID"
      sleep 30
    fi
    if [ -n "$STOP_FAIL" ]; then exit 7; fi
  fi ;;
esac
case "$name $*" in
"$DO_AT"*)
  if mkdir "$STOP_DIR/did" 2>/dev/null; then
    sh -c "$DO"
    if [ -n "$DO_FAIL" ]; then exit 7; fi
  fi ;;
esac
if [ "$name" = git ]; then exec "$REAL_GIT" "$@"; fi
last=
for a in "$@"; do if [ "$last" = --body-file ]; then cat "$a" >> "$STOP_DIR/body"; fi; last=$a; done
echo "$*" >> "$STOP_DIR/gh"
if [ "$2" = create ]; then echo https://example.test/pr/1; else echo "[]"; fi
`;

const OPENERS = {
  "audit --pr": { args: ["audit", "--repo", "app", "--pr"], cases: REDUNDANT },
  "audit --fix --pr": { args: ["audit", "--repo", "app", "--fix", "--pr"], cases: WEAK },
  "pr --from": { args: ["pr", "--from", "app/.covergen/runs/run.json"], cases: [] },
  "sweep --pr": { args: ["sweep", "--repo", "app", "--pr"], cases: [] },
} as const;

/** A repo with a remote, the stand-ins for git and gh in front, and what a command that opens a PR needs. */
async function opener(command: keyof typeof OPENERS) {
  const { cases } = OPENERS[command];
  const w = await workspace([...cases]);
  const git = (...a: string[]): string => w.git(...a).toString().trim();
  const remote = join(w.root, "remote.git");
  git("init", "-q", "--bare", "-b", "main", remote);
  git("remote", "add", "origin", remote);
  git("push", "-q", "--no-verify", "origin", "main");
  if (command === "pr --from") {
    writeFileSync(join(w.repo, "src/price.test.ts"), latin1Crlf([...SPEC, ...WEAK]));
    mkdirSync(join(w.repo, ".covergen/runs"), { recursive: true });
    const accepted = [{ spec: "src/price.test.ts", hash: "h", source: "src/price.ts", newlyCovered: 1 }];
    const at = "2026-01-01T00:00:00.000Z";
    writeFileSync(join(w.repo, ".covergen/runs/run.json"), JSON.stringify({ version: 1, id: "run", repo: "app", startedAt: at, updatedAt: at, status: "finished", tokens: 0, accepted }));
  }
  const bin = join(w.root, "bin");
  mkdirSync(bin);
  for (const name of ["git", "gh"]) writeFileSync(join(bin, name), SHIM, { mode: 0o755 });
  const identity = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
  const env = { ...identity, PATH: `${bin}:${process.env.PATH}`, REAL_GIT: execFileSync("which", ["git"]).toString().trim(), STOP_DIR: w.root, STOP_AT: "nothing", DO_AT: "nothing" };
  const run = async (args: readonly string[], extra: Record<string, string>) => {
    const { seen, closed } = w.start([...args], { ...env, ...extra });
    await closed;
    return seen;
  };
  return { ...w, git, remote, env, run };
}

async function openingStopped(command: keyof typeof OPENERS, step: Step, who: "covergen alone" | "its whole group", then: "" | "again" | "fail" = "") {
  const { args } = OPENERS[command];
  const w = await opener(command);
  const { git, remote, run } = w;
  const status = (): string => execFileSync("git", ["status", "--porcelain"], { cwd: w.repo }).toString();
  try {
    const seen = await run(args, { STOP_AT: STEPS[step], STOP_WHO: who === "covergen alone" ? "" : "-", STOP_AGAIN: then === "again" ? "1" : "", STOP_FAIL: then === "fail" ? "1" : "" });
    if (!existsSync(join(w.root, "fired"))) throw new Error(`the command never got to ${step}:\n${seen.output}`);
    const left = {
      end: seen.end,
      output: seen.output,
      on: git("rev-parse", "--abbrev-ref", "HEAD"),
      // Untrimmed: a leading space is what says the change is not staged.
      status: status(),
      branches: git("branch", "--list", "covergen/*").split("\n").filter(Boolean).length,
      pushed: git("ls-remote", "--heads", remote, "covergen/*").split("\n").filter(Boolean).length,
      opened: existsSync(join(w.root, "gh")) ? readFileSync(join(w.root, "gh"), "utf8").split("\n").filter((l) => l.startsWith("pr create")).length : 0,
    };
    const later = /covergen pr --from (\S+)/.exec(seen.output.slice(seen.output.lastIndexOf("Open the draft PR")))?.[1];
    // Finishing is what the printed line promises, so it is run as printed.
    const finished = left.opened === 0 && later ? await run(["pr", "--from", later], {}) : undefined;
    return { ...left, finished: finished && { end: finished.end, output: finished.output, status: git("status", "--porcelain") } };
  } finally {
    w.close();
  }
}

const CHANGED = " M src/price.test.ts\n";
// The branch is kept, so the printed `pr --from` line is run with it there.
const NOT_PUSHED = { on: "main", status: CHANGED, branches: 1, pushed: 0, opened: 0, output: expect.stringContaining("Nothing was pushed, and no pull request was opened.") as string };
const PUSHED = { on: "main", status: CHANGED, branches: 1, pushed: 1, opened: 0, output: expect.stringMatching(/Branch covergen\/\S+ is pushed, and no pull request was opened\./) as string };
const OPENED = { on: "main", status: "", branches: 1, pushed: 1, opened: 1, output: expect.stringContaining("https://example.test/pr/1") as string };
const FINISHED = { end: { code: 0, signal: null }, output: "https://example.test/pr/1\n", status: "" };
const FINISHED_RUN = { end: FINISHED.end, output: FINISHED.output };
const AFTER: Record<Step, object> = { checkout: NOT_PUSHED, commit: NOT_PUSHED, push: PUSHED, gh: OPENED, back: OPENED };

describe.concurrent("a signal while a pull request is opened", () => {
  for (const who of ["covergen alone", "its whole group"] as const) {
    for (const step of Object.keys(STEPS) as Step[]) {
      it.each(["audit --pr", "audit --fix --pr", "pr --from"] as const)(`%s, at ${step}, to ${who}: stops at the next safe point`, { timeout: 180_000 }, async (command) => {
        const left = await openingStopped(command, step, who);
        expect(left).toMatchObject({ end: { code: 130 }, ...AFTER[step] });
        if (left.opened === 0) expect(left.finished).toEqual(FINISHED);
      });

      it(`sweep --pr, at ${step}, to ${who}: opens it all the same`, { timeout: 180_000 }, async () => {
        expect(await openingStopped("sweep --pr", step, who)).toMatchObject({ end: { code: 130 }, ...OPENED });
      });
    }
  }

  for (const command of Object.keys(OPENERS) as (keyof typeof OPENERS)[]) {
    it.each(["push", "gh"] as const)(`${command}: exits by the signal when %s fails after it, with everything put back`, { timeout: 180_000 }, async (step) => {
      const left = await openingStopped(command, step, "its whole group", "fail");
      expect(left).toMatchObject({ ...(step === "push" ? NOT_PUSHED : { ...PUSHED, output: expect.stringMatching(/is pushed, but gh reported no pull request for it/) as string }), end: { code: 130 }, finished: FINISHED });
    });
  }

  it.each(["pr --from", "sweep --pr"] as const)("%s: a second signal ends a push that hangs, and the checkout still goes back", { timeout: 180_000 }, async (command) => {
    const left = await openingStopped(command, "push", "its whole group", "again");
    expect(left).toMatchObject({ end: { code: 130 }, on: "main", status: CHANGED, branches: 1, pushed: 0, opened: 0, finished: FINISHED });
    expect(left.output).toMatch(/The push was cut short, so branch covergen\/\S+ may be on the remote, and no pull request was opened\./);
  });
});

describe.concurrent("a person at work while a pull request is opened", () => {
  const MINE = "one\nmine\n";
  const EDITS = {
    edited: [" M notes.txt\n", "printf 'one\\nmine\\n' > notes.txt"],
    staged: ["M  notes.txt\n", "printf 'one\\nmine\\n' > notes.txt; git add notes.txt"],
    "staged and edited again": ["MM notes.txt\n", "echo first > notes.txt; git add notes.txt; printf 'one\\nmine\\n' > notes.txt"],
  } as const;

  type Opener = Awaited<ReturnType<typeof opener>>;
  /** The command that lands what someone else merges during the run. */
  const merging = (w: Opener, change = (): void => undefined): string => {
    change();
    w.git("add", "-A");
    w.git("commit", "-q", "--no-verify", "--allow-empty", "-m", "theirs");
    w.git("push", "-q", "--no-verify", "origin", "main:refs/heads/theirs");
    w.git("reset", "-q", "--hard", "HEAD~1");
    return `git --git-dir=${w.remote} update-ref refs/heads/main refs/heads/theirs`;
  };
  /** Everything that left the checkout: the body, what gh was asked, and the branch with its commit message. */
  const published = (w: Opener): string =>
    [
      readFileSync(join(w.root, "body"), "utf8"),
      readFileSync(join(w.root, "gh"), "utf8").replace(/--body-file \S+/g, ""),
      w.git(`--git-dir=${w.remote}`, "for-each-ref", "--format=%(refname) %(contents)", "refs/heads/covergen"),
    ].join("\n");
  const notRun = (w: Opener, why: string): string =>
    `Not re-verified on the moved base: the specs were not re-run there, because ${why}. These tests passed on ${w.git("rev-parse", "--short=7", "main")}. ` +
    "They were not run on the current main, so run them there before merging.";

  it.each(Object.keys(EDITS) as (keyof typeof EDITS)[])("sweep --pr keeps a file that was %s when the default branch moved, and does not re-run the tests there", { timeout: 180_000 }, async (how) => {
    const [status, edit] = EDITS[how];
    const w = await opener("sweep --pr");
    try {
      writeFileSync(join(w.repo, "notes.txt"), "one\n");
      w.git("add", "notes.txt");
      w.git("commit", "-q", "--no-verify", "-m", "notes");
      w.git("push", "-q", "--no-verify", "origin", "main");
      const merged = merging(w);
      const seen = await w.run(OPENERS["sweep --pr"].args, { DO_AT: "git fetch", DO: `${merged}; ${edit}` });
      expect(seen).toMatchObject({ end: { code: 0 }, output: expect.stringContaining("https://example.test/pr/1") as string });
      expect(readFileSync(join(w.repo, "notes.txt"), "utf8")).toBe(MINE);
      expect(execFileSync("git", ["status", "--porcelain"], { cwd: w.repo }).toString()).toBe(status);
      expect(w.git("rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
      const why = "the specs were not re-run there, because notes.txt is changed or staged in the checkout";
      expect(seen.output).toMatch(new RegExp(`tests not checked on the new base \\w{7}: ${why}\n`));
      expect(published(w)).toContain(notRun(w, "another file in the checkout had uncommitted changes"));
      for (const name of ["notes.txt", w.root]) expect(published(w)).not.toContain(name);
    } finally {
      w.close();
    }
  });

  it.each([
    ["a file where the new base has a folder", "private/x.txt", "private", "private"],
    ["a folder where the new base has a file", "private", "private/mine.txt", "private/"],
  ])("sweep --pr keeps %s, which git ignores", { timeout: 180_000 }, async (_what, theirs, mine, named) => {
    const w = await opener("sweep --pr");
    try {
      const put = (path: string, text: string): void => {
        mkdirSync(dirname(join(w.repo, path)), { recursive: true });
        writeFileSync(join(w.repo, path), text);
      };
      const merged = merging(w, () => put(theirs, "theirs\n"));
      writeFileSync(join(w.repo, ".git/info/exclude"), "private\n");
      put(mine, "mine\n");
      const seen = await w.run(OPENERS["sweep --pr"].args, { DO_AT: "git fetch", DO: merged });
      expect(seen).toMatchObject({ end: { code: 0 }, output: expect.stringContaining("https://example.test/pr/1") as string });
      expect(readFileSync(join(w.repo, mine), "utf8")).toBe("mine\n");
      expect(seen.output).toContain(`the specs were not re-run there, because ${named} is untracked in the checkout, where the new base adds a file\n`);
      expect(published(w)).toContain(notRun(w, "an untracked file in the checkout is where the new base adds one"));
      for (const name of ["private", w.root]) expect(published(w)).not.toContain(name);
    } finally {
      w.close();
    }
  });

  it.each(["audit --pr", "audit --fix --pr", "pr --from", "sweep --pr"] as const)("%s: the printed lines work in order when the index was held too late to go back", { timeout: 180_000 }, async (command) => {
    const w = await opener(command);
    try {
      const lock = join(w.repo, ".git/index.lock");
      const seen = await w.run(OPENERS[command].args, { DO_AT: "git push", DO: `touch ${lock}`, DO_FAIL: "1" });
      expect(seen.output).toMatch(/could not be put back: .*index\.lock.*and holds the tests/s);
      expect(w.git("rev-parse", "--abbrev-ref", "HEAD")).toMatch(/^covergen\//);
      rmSync(lock);
      const printed = seen.output.slice(seen.output.lastIndexOf("First bring the tests back")).split("\n").filter((l) => l.startsWith("  ")).map((l) => l.trim());
      expect(printed).toEqual([expect.stringMatching(/^git -C \S+ checkout main$/), expect.stringMatching(/^git -C \S+ restore --source=\w{40} -- src\/price\.test\.ts$/), expect.stringMatching(/^covergen pr --from \S+$/)]);
      const [back, tests, from] = printed as [string, string, string];
      for (const line of [back, tests]) execFileSync("sh", ["-c", line], { cwd: w.root });
      expect(await w.run(from.split(" ").slice(1), {})).toMatchObject(FINISHED_RUN);
      expect(execFileSync("git", ["status", "--porcelain"], { cwd: w.repo }).toString()).toBe("");
    } finally {
      w.close();
    }
  });
});
