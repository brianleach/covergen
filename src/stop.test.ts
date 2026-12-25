/**
 * Real signals, sent to the real command on a throwaway repo: whenever the
 * command had a bug planted, the files are afterwards what they were, byte for
 * byte and with the same mode. Both files are Latin-1 with CRLF line ends, so one
 * put back from decoded text, with its line ends changed or half written, shows. A
 * local server replays the model's answers.
 */

import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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
const STRONG = `it("ships", () => {
  assert.equal(ship(2001), 800);
  assert.equal(ship(2000), 400);
});`;

type Signals = [delayMs: number, signal: NodeJS.Signals][];

async function until(done: () => boolean): Promise<void> {
  while (!done()) await new Promise((r) => setTimeout(r, 5));
}

/** Run the command, send the signals from the moment a bug is planted, and read what is left. */
async function stopped(args: string[], signals: Signals, afterModelCall: boolean) {
  const root = mkdtempSync(join(tmpdir(), "covergen-stop-"));
  const repo = join(root, "app");
  const files = { "src/price.ts": SOURCE, "src/price.test.ts": latin1Crlf([...SPEC, ...(args[0] === "audit" ? WEAK : [])]) };
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "package.json"), '{"name":"app","private":true,"type":"module"}\n');
  writeFileSync(join(repo, ".gitignore"), "node_modules\n.covergen/\n");
  symlinkSync(join(ROOT, "node_modules"), join(repo, "node_modules"), "dir");
  for (const [rel, bytes] of Object.entries(files)) {
    writeFileSync(join(repo, rel), bytes);
    chmodSync(join(repo, rel), 0o640);
  }
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { cwd: repo });
  git("init", "-q");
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
  const child = spawn(process.execPath, ["--import", TSX, join(ROOT, "src/cli.ts"), "--config", config, "--log-level", "silent", ...args], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (d: Buffer) => (output += d.toString()));
  child.stderr.on("data", (d: Buffer) => (output += d.toString()));
  let end: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  const closed = new Promise<void>((r) => child.on("exit", (code, signal) => ((end = { code, signal }), r())));
  try {
    const source = join(repo, "src/price.ts");
    await until(() => end !== undefined || ((!afterModelCall || calls > 0) && !readFileSync(source).equals(SOURCE)));
    if (end) throw new Error(`the command ended before a bug was planted:\n${output}`);
    const callsBefore = calls;
    for (const [delay, signal] of signals) {
      await new Promise((r) => setTimeout(r, delay));
      child.kill(signal);
    }
    await closed;
    const runs = join(repo, ".covergen/runs");
    const journals = existsSync(runs) ? readdirSync(runs).filter((f) => !f.endsWith(".audit.json")) : [];
    return {
      end,
      exact: Object.fromEntries(Object.entries(files).map(([rel, bytes]) => [rel, readFileSync(join(repo, rel)).equals(bytes)])),
      modes: Object.keys(files).map((rel) => (statSync(join(repo, rel)).mode & 0o777).toString(8)),
      status: git("status", "--porcelain").toString(),
      moreCalls: calls - callsBefore,
      journals: journals.map((f) => (JSON.parse(readFileSync(join(runs, f), "utf8")) as { status: string }).status),
    };
  } finally {
    child.kill("SIGKILL");
    server.closeAllConnections();
    server.close();
    killUnder(root);
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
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
  ] as const)("plain audit exits by the signal's own code on %s", { timeout: 180_000 }, async (signal, code) => {
    expect(await stopped(["audit", "--repo", "app"], [[0, signal]], false)).toMatchObject({ end: { code }, exact: { "src/price.ts": true }, status: "" });
  });
});
