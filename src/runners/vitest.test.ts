import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { RepoConfig } from "../types.js";
import { runCommand, type ExecOptions, type ExecResult } from "./exec.js";
import { componentEnvironmentWarning, configuredEnvironment, createVitestRunner } from "./vitest.js";

interface Call {
  cmd: string[];
  opts: ExecOptions;
}

function fakeExec(opts?: { exitCode?: number; writeLcov?: boolean }) {
  const calls: Call[] = [];
  const exec = async (cmd: string[], o: ExecOptions): Promise<ExecResult> => {
    calls.push({ cmd, opts: o });
    if (opts?.writeLcov !== false) {
      const dirArg = cmd.find((a) => a.startsWith("--coverage.reportsDirectory="));
      if (dirArg) {
        const dir = dirArg.slice("--coverage.reportsDirectory=".length);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "lcov.info"), "TN:\nend_of_record\n");
      }
    }
    return { exitCode: opts?.exitCode ?? 0, stdout: "", stderr: "", durationMs: 5 };
  };
  return { calls, exec };
}

let root: string;

function makeRepo(over: Partial<RepoConfig> = {}): RepoConfig {
  return {
    name: "next-app",
    root,
    runner: "vitest",
    cwd: root,
    sources: ["src/**/*.ts"],
    specPath: (rel) => rel.replace(/\.ts$/, ".test.ts"),
    ...over,
  };
}

/**
 * A vitest install under `base` as npx finds one: the package, and unless left
 * out the node_modules/.bin/vitest entry that decides which install runs.
 */
function installVitest(base: string, version?: string, opts: { entry?: boolean } = {}): string {
  const modules = join(base, "node_modules");
  const dir = join(modules, "vitest");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "vitest.mjs"), "");
  if (version !== undefined) writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "vitest", version }));
  if (opts.entry !== false) {
    mkdirSync(join(modules, ".bin"), { recursive: true });
    writeFileSync(join(modules, ".bin", "vitest"), "");
  }
  return dir;
}

function writeSpec(rel = "src/a.test.ts", base = root): void {
  mkdirSync(dirname(join(base, rel)), { recursive: true });
  writeFileSync(join(base, rel), "");
}

const ONE_FILE = { files: ["src/a.test.ts"], coverage: false, timeoutMs: 1000 };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "covergen-vitest-"));
  mkdirSync(join(root, "node_modules"), { recursive: true });
});

describe("vitest runner preflight", () => {
  it("passes when @vitest/coverage-v8 is installed under cwd", async () => {
    mkdirSync(join(root, "node_modules", "@vitest", "coverage-v8"), { recursive: true });
    const { exec } = fakeExec();
    await expect(createVitestRunner(exec).preflight(makeRepo())).resolves.toBeUndefined();
  });

  it("passes when coverage-istanbul is installed at the repo root of a monorepo", async () => {
    const cwd = join(root, "apps", "web");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(join(root, "node_modules", "@vitest", "coverage-istanbul"), { recursive: true });
    const { exec } = fakeExec();
    await expect(createVitestRunner(exec).preflight(makeRepo({ cwd }))).resolves.toBeUndefined();
  });

  it("throws with an install hint when no provider is present", async () => {
    const { exec } = fakeExec();
    await expect(createVitestRunner(exec).preflight(makeRepo())).rejects.toThrow(
      /no coverage provider installed for next-app[\s\S]*npm i -D @vitest\/coverage-v8/,
    );
  });
});

describe("configuredEnvironment", () => {
  it("defaults to node when nothing sets one", () => {
    expect(configuredEnvironment(undefined)).toBe("node");
    expect(configuredEnvironment("export default defineConfig({ test: { globals: true } })")).toBe("node");
  });

  it("reads the configured environment whatever quotes it uses", () => {
    expect(configuredEnvironment(`export default { test: { environment: 'jsdom' } }`)).toBe("jsdom");
    expect(configuredEnvironment(`export default { test: { environment: "happy-dom" } }`)).toBe("happy-dom");
  });
});

describe("vitest runner warnings", () => {
  const componentRepo = (): RepoConfig => makeRepo({ sources: ["src/**/*.ts", "src/**/*.tsx"] });

  it("warns that component targets cannot pass with no DOM environment", async () => {
    writeFileSync(join(root, "vitest.config.ts"), `export default { test: { environment: "node" } }\n`);
    const warnings = await createVitestRunner(fakeExec().exec).warnings!(componentRepo());
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/environment "node"/);
    expect(warnings[0]).toMatch(/exclude: \["src\/\*\*\/\*\.tsx"\]/);
  });

  it("warns when there is no vitest config at all, because node is the default", () => {
    expect(componentEnvironmentWarning(componentRepo())).toMatch(/environment "node"/);
  });

  it("stays quiet when the config asks for a DOM environment", () => {
    writeFileSync(join(root, "vitest.config.ts"), `export default { test: { environment: "jsdom" } }\n`);
    expect(componentEnvironmentWarning(componentRepo())).toBeUndefined();
  });

  it("stays quiet when a DOM environment is installed, since a config may set it per file", () => {
    writeFileSync(join(root, "vitest.config.ts"), `export default { test: { environment: "node" } }\n`);
    mkdirSync(join(root, "node_modules", "happy-dom"), { recursive: true });
    expect(componentEnvironmentWarning(componentRepo())).toBeUndefined();
  });

  it("stays quiet when the source globs match no component files", () => {
    writeFileSync(join(root, "vitest.config.ts"), `export default { test: { environment: "node" } }\n`);
    expect(componentEnvironmentWarning(makeRepo({ sources: ["src/**/*.ts"] }))).toBeUndefined();
  });
});

describe("vitest runner run", () => {
  it("builds the coverage command with a per-run reports directory", async () => {
    const { calls, exec } = fakeExec();
    const res = await createVitestRunner(exec).run(makeRepo(), {
      files: ["src/a.test.ts"],
      coverage: true,
      timeoutMs: 1000,
    });
    const cmd = calls[0]!.cmd;
    expect(cmd.slice(0, 4)).toEqual(["npx", "vitest", "run", "src/a.test.ts"]);
    expect(cmd).not.toContain("--no-file-parallelism");
    expect(cmd).toContain("--coverage");
    expect(cmd).toContain("--coverage.reporter=lcov");
    expect(cmd).toContain("--coverage.all=false");
    const dirArg = cmd.find((a) => a.startsWith("--coverage.reportsDirectory="))!;
    expect(dirArg).toMatch(new RegExp(`${root}/\\.covergen/coverage/[^/]+$`));
    expect(res.lcovPath).toBe(join(dirArg.slice("--coverage.reportsDirectory=".length), "lcov.info"));
    expect(res.ok).toBe(true);
  });

  it("uses a distinct output dir for every run", async () => {
    const { calls, exec } = fakeExec();
    const runner = createVitestRunner(exec);
    const opts = { files: ["src/a.test.ts"], coverage: true, timeoutMs: 1000 };
    const a = await runner.run(makeRepo(), opts);
    const b = await runner.run(makeRepo(), opts);
    expect(a.lcovPath).not.toBe(b.lcovPath);
    expect(calls).toHaveLength(2);
  });

  it("omits coverage flags when coverage is false", async () => {
    const { calls, exec } = fakeExec();
    const res = await createVitestRunner(exec).run(makeRepo(), {
      files: ["src/a.test.ts"],
      coverage: false,
      timeoutMs: 1000,
    });
    expect(calls[0]!.cmd).toEqual(["npx", "vitest", "run", "src/a.test.ts"]);
    expect(res.lcovPath).toBeUndefined();
  });

  it("keeps npx and the caller's env untouched when one file runs", async () => {
    installVitest(root, "2.1.9");
    writeSpec();
    const env = { CI: "1", PATH: "/opt/tools/bin" };
    const { calls, exec } = fakeExec();
    await createVitestRunner(exec).run(makeRepo(), { ...ONE_FILE, env });

    expect(calls[0]!.cmd).toEqual(["npx", "vitest", "run", "src/a.test.ts", "--no-file-parallelism"]);
    expect(calls[0]!.opts.env).toBe(env);
    expect(calls[0]!.opts.env!.PATH).toBe("/opt/tools/bin");
  });

  it("keeps npx and leaves env unset when the caller sets none", async () => {
    installVitest(root, "2.1.9");
    writeSpec();
    const { calls, exec } = fakeExec();
    await createVitestRunner(exec).run(makeRepo(), ONE_FILE);

    expect(calls[0]!.cmd).toEqual(["npx", "vitest", "run", "src/a.test.ts", "--no-file-parallelism"]);
    expect(calls[0]!.opts.env).toBeUndefined();
  });

  it("keeps npx and adds no flag when a commandPrefix runs in another environment", async () => {
    installVitest(root, "2.1.9");
    writeSpec();
    const { calls, exec } = fakeExec();
    await createVitestRunner(exec).run(makeRepo({ commandPrefix: ["docker", "exec", "web"] }), ONE_FILE);
    expect(calls[0]!.cmd).toEqual(["docker", "exec", "web", "npx", "vitest", "run", "src/a.test.ts"]);
    expect(calls[0]!.opts.env).toBeUndefined();
  });

  it.each(["1.1.0", "1.10.0", "1.6.1", "2.1.9", "3.2.7"])("keeps a one file run on vitest %s to one worker", async (version) => {
    installVitest(root, version);
    writeSpec();
    const { calls, exec } = fakeExec();
    await createVitestRunner(exec).run(makeRepo(), ONE_FILE);
    expect(calls[0]!.cmd).toEqual(["npx", "vitest", "run", "src/a.test.ts", "--no-file-parallelism"]);
  });

  // 0.x and 1.0 reject the flag, 4 and later size the pool by the files in the run, and a
  // release nobody has tried is not guessed at.
  it.each(["0.34.6", "1.0.4", "4.0.0", "5.1.2", "6.0.0", "12.3.0", "3.0.0-beta.4", "v2.1.9"])(
    "adds no worker flag on vitest %s",
    async (version) => {
      installVitest(root, version);
      writeSpec();
      const { calls, exec } = fakeExec();
      await createVitestRunner(exec).run(makeRepo(), ONE_FILE);
      expect(calls[0]!.cmd).toEqual(["npx", "vitest", "run", "src/a.test.ts"]);
    },
  );

  it("adds no worker flag when the installed version cannot be read", async () => {
    const dir = installVitest(root);
    writeSpec();
    const { calls, exec } = fakeExec();
    const runner = createVitestRunner(exec);
    await runner.run(makeRepo(), ONE_FILE);
    writeFileSync(join(dir, "package.json"), "{ not json");
    await runner.run(makeRepo(), ONE_FILE);
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "vitest" }));
    await runner.run(makeRepo(), ONE_FILE);
    expect(calls.map((c) => c.cmd)).toEqual(Array(3).fill(["npx", "vitest", "run", "src/a.test.ts"]));
  });

  it("finds the repo root vitest from a nested cwd", async () => {
    installVitest(root, "2.1.9");
    const cwd = join(root, "apps", "web");
    writeSpec("src/a.test.ts", cwd);
    const { calls, exec } = fakeExec();
    await createVitestRunner(exec).run(makeRepo({ cwd }), ONE_FILE);
    expect(calls[0]!.cmd).toContain("--no-file-parallelism");
  });

  it("uses the nearest .bin walking up from cwd, not the repo root", async () => {
    installVitest(root, "2.1.9");
    installVitest(join(root, "apps"), "4.1.12");
    const cwd = join(root, "apps", "web");
    writeSpec("src/a.test.ts", cwd);
    const { calls, exec } = fakeExec();
    await createVitestRunner(exec).run(makeRepo({ cwd }), ONE_FILE);
    expect(calls[0]!.cmd).toEqual(["npx", "vitest", "run", "src/a.test.ts"]);
  });

  it("finds a vitest hoisted above both cwd and root", async () => {
    installVitest(root, "2.1.9");
    const repoRoot = join(root, "checkout");
    const cwd = join(repoRoot, "apps", "web");
    writeSpec("src/a.test.ts", cwd);
    const { calls, exec } = fakeExec();
    await createVitestRunner(exec).run(makeRepo({ root: repoRoot, cwd }), ONE_FILE);
    expect(calls[0]!.cmd).toContain("--no-file-parallelism");
  });

  it("reads the version beside the .bin entry npx runs, not beside cwd", async () => {
    installVitest(root, "2.1.9");
    const repoRoot = join(root, "checkout");
    const cwd = join(repoRoot, "apps", "web");
    installVitest(cwd, "4.1.12", { entry: false });
    writeSpec("src/a.test.ts", cwd);
    const { calls, exec } = fakeExec();
    await createVitestRunner(exec).run(makeRepo({ root: repoRoot, cwd }), ONE_FILE);
    expect(calls[0]!.cmd).toContain("--no-file-parallelism");
  });

  it("ignores a vitest folder with no .bin entry when no ancestor has one", async () => {
    installVitest(root, "2.1.9", { entry: false });
    writeSpec();
    const { calls, exec } = fakeExec();
    await createVitestRunner(exec).run(makeRepo(), ONE_FILE);
    expect(calls[0]!.cmd).toEqual(["npx", "vitest", "run", "src/a.test.ts"]);
  });

  it("leaves the pool alone when the run names more than one file", async () => {
    installVitest(root, "2.1.9");
    writeSpec("src/a.test.ts");
    writeSpec("src/b.test.ts");
    const { calls, exec } = fakeExec();
    await createVitestRunner(exec).run(makeRepo(), { ...ONE_FILE, files: ["src/a.test.ts", "src/b.test.ts"] });
    expect(calls[0]!.cmd).toEqual(["npx", "vitest", "run", "src/a.test.ts", "src/b.test.ts"]);
  });

  it("leaves the pool alone when the file argument matches two spec files", async () => {
    installVitest(root, "2.1.9");
    writeSpec("src/a.test.ts");
    writeSpec("src/a.test.tsx");
    const { calls, exec } = fakeExec();
    await createVitestRunner(exec).run(makeRepo(), ONE_FILE);
    expect(calls[0]!.cmd).toEqual(["npx", "vitest", "run", "src/a.test.ts"]);
  });

  it("leaves the pool alone when the file argument matches a spec in another folder too", async () => {
    installVitest(root, "2.1.9");
    writeSpec("src/a.test.ts");
    writeSpec("lib/src/a.test.ts");
    const { calls, exec } = fakeExec();
    await createVitestRunner(exec).run(makeRepo(), ONE_FILE);
    expect(calls[0]!.cmd).toEqual(["npx", "vitest", "run", "src/a.test.ts"]);
  });

  // The whole path for real: npx runs the project's vitest, the one worker flag
  // is passed on the installed version, and a test calls a project tool by name.
  it.skipIf(process.platform === "win32")("lets a test call a tool from node_modules/.bin by its bare name", async () => {
    const installed = dirname(createRequire(import.meta.url).resolve("vitest/package.json"));
    symlinkSync(installed, join(root, "node_modules", "vitest"), "dir");
    mkdirSync(join(root, "node_modules", ".bin"));
    symlinkSync(join(root, "node_modules", "vitest", "vitest.mjs"), join(root, "node_modules", ".bin", "vitest"));
    const tool = join(root, "node_modules", ".bin", "covergen-fixture-tool");
    writeFileSync(tool, "#!/bin/sh\necho from-the-project\n");
    chmodSync(tool, 0o755);
    mkdirSync(join(root, "src"));
    writeFileSync(
      join(root, "src", "tool.test.ts"),
      [
        `import { execFileSync } from "node:child_process";`,
        `import { expect, it } from "vitest";`,
        `it("calls the tool", () => {`,
        `  expect(execFileSync("covergen-fixture-tool", { encoding: "utf8" })).toBe("from-the-project\\n");`,
        `});`,
        "",
      ].join("\n"),
    );
    const calls: Call[] = [];
    const res = await createVitestRunner((cmd, opts) => {
      calls.push({ cmd, opts });
      return runCommand(cmd, opts);
    }).run(makeRepo(), { files: ["src/tool.test.ts"], coverage: false, timeoutMs: 60_000 });
    expect(calls[0]!.cmd[0]).toBe("npx");
    expect(calls[0]!.cmd).toContain("--no-file-parallelism");
    expect(res.stdout + res.stderr).toMatch(/1 passed/);
    expect(res.ok).toBe(true);
  });

  it("reports every matched file when wholeProject is set", async () => {
    const { calls, exec } = fakeExec();
    await createVitestRunner(exec).run(makeRepo(), {
      files: [],
      coverage: true,
      timeoutMs: 1000,
      wholeProject: true,
    });
    expect(calls[0]!.cmd).toContain("--coverage.all=true");
    expect(calls[0]!.cmd).not.toContain("--coverage.all=false");
  });

  it("leaves the pool alone for a whole project run", async () => {
    installVitest(root, "2.1.9");
    const { calls, exec } = fakeExec();
    await createVitestRunner(exec).run(makeRepo(), { files: [], coverage: false, timeoutMs: 1000, wholeProject: true });
    expect(calls[0]!.cmd).toEqual(["npx", "vitest", "run"]);
  });

  it("restricts coverage to COVERGEN_SOURCE when set", async () => {
    const { calls, exec } = fakeExec();
    await createVitestRunner(exec).run(makeRepo(), {
      files: ["src/a.test.ts"],
      coverage: true,
      timeoutMs: 1000,
      env: { COVERGEN_SOURCE: "src/a.ts" },
    });
    expect(calls[0]!.cmd).toContain("--coverage.include=src/a.ts");
  });

  it("escapes glob metacharacters in the COVERGEN_SOURCE include", async () => {
    const { calls, exec } = fakeExec();
    await createVitestRunner(exec).run(makeRepo(), {
      files: ["src/app/api/items/[id]/route.test.ts"],
      coverage: true,
      timeoutMs: 1000,
      env: { COVERGEN_SOURCE: "src/app/api/items/[id]/route.ts" },
    });
    expect(calls[0]!.cmd).toContain("--coverage.include=src/app/api/items/\\[id\\]/route.ts");
  });

  it("passes env and cwd through and honors commandPrefix", async () => {
    const { calls, exec } = fakeExec();
    await createVitestRunner(exec).run(makeRepo({ commandPrefix: ["docker", "compose", "exec", "-T", "web"] }), {
      files: [],
      coverage: false,
      timeoutMs: 4242,
      env: { CI: "1" },
    });
    expect(calls[0]!.cmd.slice(0, 7)).toEqual(["docker", "compose", "exec", "-T", "web", "npx", "vitest"]);
    expect(calls[0]!.opts).toEqual({ cwd: root, timeoutMs: 4242, env: { CI: "1" } });
  });

  it("reports a missing lcov as a note, not a failed run", async () => {
    const { exec } = fakeExec({ writeLcov: false });
    const res = await createVitestRunner(exec).run(makeRepo(), {
      files: ["src/a.test.ts"],
      coverage: true,
      timeoutMs: 1000,
    });
    expect(res.ok).toBe(true);
    expect(res.lcovPath).toBeUndefined();
    expect(res.stderr).toContain("expected lcov at");
  });

  it("sets ok false on a non-zero exit code but still resolves lcov", async () => {
    const { exec } = fakeExec({ exitCode: 1 });
    const res = await createVitestRunner(exec).run(makeRepo(), {
      files: ["src/a.test.ts"],
      coverage: true,
      timeoutMs: 1000,
    });
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(1);
    expect(res.lcovPath).toBeDefined();
  });
});

describe("vitest specPathFor", () => {
  it("delegates to repo.specPath", () => {
    const { exec } = fakeExec();
    expect(createVitestRunner(exec).specPathFor(makeRepo(), "src/a.ts")).toBe("src/a.test.ts");
  });
});

it("treats an unreadable vitest config as no config and stops looking at later ones", () => {
  mkdirSync(join(root, "vitest.config.ts"), { recursive: true });
  writeFileSync(join(root, "vite.config.ts"), `export default { test: { environment: "jsdom" } }\n`);
  const warning = componentEnvironmentWarning(makeRepo({ sources: ["src/**/*.ts", "src/**/*.tsx"] }));
  expect(warning).toMatch(/environment "node"/);
  expect(warning).toMatch(/exclude: \["src\/\*\*\/\*\.tsx"\]/);
});
