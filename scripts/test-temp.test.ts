import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

it.each([
  ["when a test fails", undefined, "the runner alone", 1],
  ["after Ctrl-C", "SIGINT", "its whole group", 130],
  ["after SIGINT", "SIGINT", "the runner alone", 130],
  ["after SIGTERM", "SIGTERM", "the runner alone", 143],
] as const)("a test run leaves nothing in the temp folder %s", { timeout: 120_000 }, async (_when, signal, who, code) => {
  const project = mkdtempSync(join(tmpdir(), "covergen-test-temp-"));
  const temp = join(project, "temp");
  const made = join(project, "made");
  mkdirSync(temp);
  mkdirSync(join(project, "src"));
  symlinkSync(join(ROOT, "node_modules"), join(project, "node_modules"), "dir");
  writeFileSync(
    join(project, "src", "leaves.test.ts"),
    `import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "vitest";
it("leaves a folder and fails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "left-"));
  writeFileSync(join(dir, "file"), "x");
  writeFileSync(${JSON.stringify(made)}, dir);
  ${signal ? "await new Promise(() => setInterval(() => undefined, 1000));" : 'throw new Error("on purpose");'}
});
`,
  );
  const run = spawn(process.execPath, [join(ROOT, "node_modules/vitest/vitest.mjs"), "run", "--root", project, "--config", join(ROOT, "vitest.config.ts")], {
    env: { ...process.env, TMPDIR: temp },
    detached: true,
  });
  let output = "";
  let errors = "";
  run.stdout.on("data", (d: Buffer) => (output += d.toString()));
  run.stderr.on("data", (d: Buffer) => (errors += d.toString()));
  const closed = new Promise<number | null>((r) => run.on("close", (exitCode) => r(exitCode)));
  if (signal) {
    await vi.waitFor(() => expect(existsSync(made)).toBe(true), 60_000);
    process.kill(who === "its whole group" ? -(run.pid as number) : (run.pid as number), signal);
  }
  const exitCode = await closed;
  if (who === "its whole group") {
    // Killing the group also kills Vitest's pool worker; under load tinypool can
    // report the worker exit before the signal handler exits, yielding 1.
    expect(exitCode === code || (exitCode === 1 && /Worker exited unexpectedly/.test(errors))).toBe(true);
  } else {
    expect(exitCode).toBe(code);
  }
  if (!signal) expect(output).toContain("on purpose");
  expect(readFileSync(made, "utf8").startsWith(temp)).toBe(true);
  // A signal ends Vitest before it removes its own small folder, named by a random id.
  expect(readdirSync(temp).filter((name) => !signal || name.startsWith("covergen-tests-"))).toEqual([]);
});
