import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

it("a test run leaves nothing in the temp folder, also when a test fails", { timeout: 120_000 }, () => {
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
it("leaves a folder and fails", () => {
  const dir = mkdtempSync(join(tmpdir(), "left-"));
  writeFileSync(join(dir, "file"), "x");
  writeFileSync(${JSON.stringify(made)}, dir);
  throw new Error("on purpose");
});
`,
  );
  const run = spawnSync(process.execPath, [join(ROOT, "node_modules/vitest/vitest.mjs"), "run", "--root", project, "--config", join(ROOT, "vitest.config.ts")], {
    env: { ...process.env, TMPDIR: temp },
    encoding: "utf8",
  });
  expect(run.stdout).toContain("on purpose");
  expect(run.status).toBe(1);
  expect(readFileSync(made, "utf8").startsWith(temp)).toBe(true);
  expect(readdirSync(temp)).toEqual([]);
});
