import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { requireProvenBun } from "./require-proven-bun.js";

const ROOT = resolve(import.meta.dirname, "..");
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeBun(output: string): string {
  const dir = mkdtempSync(join(tmpdir(), "covergen-fake-bun-"));
  dirs.push(dir);
  const bin = join(dir, "bun");
  writeFileSync(bin, `#!/bin/sh\necho ${JSON.stringify(output)}\n`);
  chmodSync(bin, 0o755);
  return dir;
}

function runScript(path: string): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, ["--import", "tsx", join(ROOT, "scripts", "require-proven-bun.ts")], {
    cwd: ROOT,
    env: { ...process.env, PATH: path },
    encoding: "utf8",
  });
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

describe("requireProvenBun", () => {
  it("accepts the proven version and newer, wherever the version sits in the output", () => {
    for (const version of ["1.4.5\n", "v1.4.5\n", "bun 1.5.0\n", "banner\n1.10.0\n"]) {
      expect(requireProvenBun(version)).toBeUndefined();
    }
  });

  it("rejects an older version and a missing bun", () => {
    expect(requireProvenBun("1.3.7\n")).toMatch(/^bun 1\.3\.7 is older than 1\.4\.5/);
    expect(requireProvenBun(undefined)).toContain("bun is not on PATH");
  });
});

describe.skipIf(process.platform === "win32")("the prepublish check", () => {
  it("fails on an old bun first on PATH and passes on a proven one", () => {
    const old = runScript(fakeBun("1.3.7"));
    expect(old.status).toBe(1);
    expect(old.stderr).toContain("bun 1.3.7 is older than 1.4.5");

    const good = runScript(fakeBun("1.5.0"));
    expect(good.status).toBe(0);
  });

  it("fails when bun is not on PATH", () => {
    const dir = mkdtempSync(join(tmpdir(), "covergen-empty-bin-"));
    dirs.push(dir);
    const res = runScript(dir);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("bun is not on PATH");
  });
});
