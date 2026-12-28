import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { RepoConfig, RunOptions } from "../types.js";
import type { ExecOptions, ExecResult } from "./exec.js";
import { parseLcov } from "../lcov.js";
import { createBunRunner } from "./bun.js";

interface Call {
  cmd: string[];
  opts: ExecOptions;
}

function fakeExec(opts?: { exitCode?: number; stderr?: string; writeLcov?: boolean; lcov?: string; timedOut?: boolean }) {
  const calls: Call[] = [];
  const exec = async (cmd: string[], o: ExecOptions): Promise<ExecResult> => {
    calls.push({ cmd, opts: o });
    const dirArg = cmd.find((a) => a.startsWith("--coverage-dir="));
    if (dirArg && opts?.writeLcov !== false) {
      const dir = dirArg.slice("--coverage-dir=".length);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "lcov.info"), opts?.lcov ?? "TN:\nend_of_record\n");
    }
    return { exitCode: opts?.exitCode ?? 0, stdout: "", stderr: opts?.stderr ?? "", durationMs: 3, ...(opts?.timedOut ? { timedOut: true } : {}) };
  };
  return { calls, exec };
}

let root: string;

function makeRepo(over: Partial<RepoConfig> = {}): RepoConfig {
  return {
    name: "react-app",
    root,
    runner: "bun",
    cwd: root,
    sources: ["src/**/*.ts"],
    specPath: (rel) => rel.replace(/\.tsx?$/, ".test.ts"),
    ...over,
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "covergen-bun-"));
});

describe("bun preflight", () => {
  it("probes bun --version", async () => {
    const { calls, exec } = fakeExec();
    await expect(createBunRunner(exec).preflight(makeRepo())).resolves.toBeUndefined();
    expect(calls[0]!.cmd).toEqual(["bun", "--version"]);
    expect(calls[0]!.opts.cwd).toBe(root);
  });

  it("honors commandPrefix on the probe", async () => {
    const { calls, exec } = fakeExec();
    await createBunRunner(exec).preflight(makeRepo({ commandPrefix: ["docker", "exec", "fe"] }));
    expect(calls[0]!.cmd).toEqual(["docker", "exec", "fe", "bun", "--version"]);
  });

  it("throws an install hint when bun is missing", async () => {
    const { exec } = fakeExec({ exitCode: 127, stderr: "command not found: bun" });
    await expect(createBunRunner(exec).preflight(makeRepo())).rejects.toThrow(
      /bun --version` exited 127[\s\S]*Install bun/,
    );
  });
});

describe("bun warnings", () => {
  const printing = (stdout: string) => async (): Promise<ExecResult> => ({ exitCode: 0, stdout, stderr: "", durationMs: 3 });

  it("warns on a bun older than the one its line coverage is proven on, wherever the version sits", async () => {
    for (const output of ["1.3.7\n", "v1.3.7\n", "bun 1.3.7\n", "some wrapper line\n1.3.7\n"]) {
      const warnings = await createBunRunner(printing(output)).warnings!(makeRepo());
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatch(/^bun 1\.3\.7 is older than 1\.4\.5, /);
    }
  });

  it("reports the same reason for editing commands to refuse on", async () => {
    expect(await createBunRunner(printing("v1.3.7\n")).unprovenCoverage!(makeRepo())).toMatch(/^bun 1\.3\.7 is older than 1\.4\.5/);
    expect(await createBunRunner(printing("1.5.0\n")).unprovenCoverage!(makeRepo())).toBeUndefined();
  });

  it("says nothing from that version on, comparing numbers and not text", async () => {
    for (const version of ["1.4.5\n", "1.4.6-canary.2\n", "1.10.0\n", "2.0.0\n"]) {
      expect(await createBunRunner(printing(version)).warnings!(makeRepo())).toEqual([]);
    }
  });

  it("says nothing when the probe printed no version", async () => {
    expect(await createBunRunner(printing("")).warnings!(makeRepo())).toEqual([]);
  });

  it("honors commandPrefix on the probe", async () => {
    const { calls, exec } = fakeExec();
    await createBunRunner(exec).warnings!(makeRepo({ commandPrefix: ["docker", "exec", "fe"] }));
    expect(calls[0]!.cmd).toEqual(["docker", "exec", "fe", "bun", "--version"]);
  });
});

describe("bun run", () => {
  it("builds the coverage command with a per-run coverage dir", async () => {
    const { calls, exec } = fakeExec();
    const res = await createBunRunner(exec).run(makeRepo(), {
      files: ["src/a.test.ts"],
      coverage: true,
      timeoutMs: 1000,
    });
    const cmd = calls[0]!.cmd;
    expect(cmd.slice(0, 3)).toEqual(["bun", "test", "src/a.test.ts"]);
    expect(cmd).toContain("--coverage");
    expect(cmd).toContain("--coverage-reporter=lcov");
    const dirArg = cmd.find((a) => a.startsWith("--coverage-dir="))!;
    expect(dirArg).toMatch(new RegExp(`${root}/\\.covergen/coverage/[^/]+$`));
    expect(res.lcovPath).toBe(join(dirArg.slice("--coverage-dir=".length), "lcov.info"));
  });

  it("omits coverage flags when coverage is false", async () => {
    const { calls, exec } = fakeExec();
    const res = await createBunRunner(exec).run(makeRepo(), {
      files: ["src/a.test.ts"],
      coverage: false,
      timeoutMs: 1000,
    });
    expect(calls[0]!.cmd).toEqual(["bun", "test", "src/a.test.ts"]);
    expect(res.lcovPath).toBeUndefined();
  });

  it("forwards env, cwd, timeout and commandPrefix", async () => {
    const { calls, exec } = fakeExec();
    await createBunRunner(exec).run(makeRepo({ commandPrefix: ["docker", "exec", "fe"] }), {
      files: [],
      coverage: false,
      timeoutMs: 1234,
      env: { NODE_ENV: "test" },
    });
    expect(calls[0]!.cmd).toEqual(["docker", "exec", "fe", "bun", "test"]);
    expect(calls[0]!.opts).toEqual({ cwd: root, timeoutMs: 1234, env: { NODE_ENV: "test" } });
  });

  it("uses a fresh dir per run", async () => {
    const { exec } = fakeExec();
    const runner = createBunRunner(exec);
    const opts = { files: [], coverage: true, timeoutMs: 1000 };
    const a = await runner.run(makeRepo(), opts);
    const b = await runner.run(makeRepo(), opts);
    expect(a.lcovPath).not.toBe(b.lcovPath);
  });

  it("notes a missing lcov without failing the run", async () => {
    const { exec } = fakeExec({ writeLcov: false });
    const res = await createBunRunner(exec).run(makeRepo(), { files: [], coverage: true, timeoutMs: 1000 });
    expect(res.ok).toBe(true);
    expect(res.lcovPath).toBeUndefined();
    expect(res.stderr).toContain("expected lcov at");
  });

  describe("with COVERGEN_SOURCE", () => {
    const twoFiles = [
      "TN:\nSF:src/a.ts\nDA:1,1\nDA:2,0\nLF:2\nLH:1\nend_of_record",
      "TN:\nSF:src/b.ts\nDA:1,3\nLF:1\nLH:1\nend_of_record\n",
    ].join("\n");
    const opts = { files: ["src/a.test.ts"], coverage: true, timeoutMs: 1000 };

    it("keeps only the target's record", async () => {
      const { exec } = fakeExec({ lcov: twoFiles });
      const res = await createBunRunner(exec).run(makeRepo(), { ...opts, env: { COVERGEN_SOURCE: "src/a.ts" } });
      const map = parseLcov(readFileSync(res.lcovPath!, "utf8"), { cwd: root });
      expect([...map.keys()]).toEqual(["src/a.ts"]);
      expect([...map.get("src/a.ts")!.lines]).toEqual([
        [1, 1],
        [2, 0],
      ]);
    });

    it("matches an absolute SF path against the cwd-relative source", async () => {
      const { exec } = fakeExec({ lcov: twoFiles.replace("SF:src/a.ts", `SF:${join(root, "src/a.ts")}`) });
      const res = await createBunRunner(exec).run(makeRepo(), { ...opts, env: { COVERGEN_SOURCE: "src/a.ts" } });
      expect([...parseLcov(readFileSync(res.lcovPath!, "utf8"), { cwd: root }).keys()]).toEqual(["src/a.ts"]);
    });

    it("leaves every record when the env var is absent", async () => {
      const { exec } = fakeExec({ lcov: twoFiles });
      const res = await createBunRunner(exec).run(makeRepo(), opts);
      expect([...parseLcov(readFileSync(res.lcovPath!, "utf8"), { cwd: root }).keys()]).toEqual(["src/a.ts", "src/b.ts"]);
    });
  });

  describe("lcov lines", () => {
    const source = (rel: string, text: string): void => {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), text);
    };
    const lcovOf = async (over: Partial<RunOptions> = {}, fake: Parameters<typeof fakeExec>[0] = {}, repo = makeRepo()) => {
      const res = await createBunRunner(fakeExec(fake).exec).run(repo, { files: [], coverage: true, timeoutMs: 1000, ...over });
      return res.lcovPath === undefined ? undefined : readFileSync(res.lcovPath, "utf8");
    };
    const paths = (lcov?: string) => [...(lcov ?? "").matchAll(/^SF:(.*)$/gm)].map((m) => m[1]);
    const whole = { wholeProject: true };

    it("keeps code lines and drops the totals that no longer match, on every kind of run", async () => {
      source("src/a.ts", 'import { b } from "./b.js";\n\nexport const a = [\n  b,\n];\n');
      const lcov = "TN:\nSF:src/a.ts\nFNF:0\nDA:1,1\nDA:3,1\nDA:4,1\nDA:5,1\nLF:4\nLH:4\nend_of_record\n";
      const cut = "TN:\nSF:src/a.ts\nFNF:0\nDA:3,1\nDA:4,1\nend_of_record\n";
      expect(await lcovOf({}, { lcov })).toBe(cut);
      expect(await lcovOf({ files: ["src/a.test.ts"], env: { COVERGEN_SOURCE: "src/a.ts" } }, { lcov })).toBe(cut);
    });

    it("adds the files bun did not report at 0%, only on a whole-project run", async () => {
      source("src/a.ts", "export const a = 1;\n");
      source("src/alone.ts", '// doc\nthrow new Error("this module was loaded");\n');
      source("src/alone.test.ts", "1;\n");
      const lcov = "TN:\nSF:src/a.ts\nDA:1,1\nend_of_record\n";
      expect(await lcovOf({}, { lcov })).toBe(lcov);
      expect(await lcovOf(whole, { lcov })).toBe(`${lcov}TN:\nSF:src/alone.ts\nDA:2,0\nend_of_record\n`);
    });

    it.each([
      ['coveragePathIgnorePatterns = "src/gen/**"', ["src/a.ts", "src/b.ts"]],
      ["coveragePathIgnorePatterns = [\n  'src/gen/**', # generated\n  # \"src/a.ts\",\n  \"src/b.ts\",\n]", ["src/a.ts"]],
      ['# coveragePathIgnorePatterns = "src/**"', ["src/a.ts", "src/b.ts", "src/gen/out.ts"]],
    ])("leaves out what bunfig.toml keeps out of coverage: %s", async (setting, expected) => {
      for (const rel of ["src/a.ts", "src/b.ts", "src/gen/out.ts"]) source(rel, "1;\n");
      source("bunfig.toml", `[test]\n${setting}\n`);
      expect(paths(await lcovOf(whole, { lcov: "" }))).toEqual(expected);
    });

    // bun writes no lcov when the tests load no source file.
    it("lists every source when a passing suite loaded none, and reports a missing lcov otherwise", async () => {
      source("src/a.ts", "1;\n");
      expect(paths(await lcovOf(whole, { writeLcov: false }))).toEqual(["src/a.ts"]);
      expect(await lcovOf({}, { writeLcov: false })).toBeUndefined();
      expect(await lcovOf(whole, { writeLcov: false, exitCode: 1 })).toBeUndefined();
      expect(await lcovOf(whole, { writeLcov: false }, makeRepo({ commandPrefix: ["docker", "exec", "fe"] }))).toBeUndefined();
    });
  });

  describe("in a folder with no test file", () => {
    /** What bun 1.4.5 and 1.5.0 print there to a person, with exit 1 and no lcov. */
    const TO_A_PERSON =
      'No tests found!\n\nTests need ".test", "_test_", ".spec" or "_spec_" in the filename (ex: "MyApp.test.ts")\n\nLearn more about bun test: https://bun.com/docs/cli/test\n';
    /** And what they print instead when AGENT or CLAUDECODE is set. */
    const toAnAgent = (cwd: string): string => `error: 0 test files matching **{.test,.spec,_test_,_spec_}.{js,ts,jsx,tsx} in --cwd="${cwd}"\n\n`;
    const none = (cwd: string, stderr = toAnAgent(cwd)) => ({ exitCode: 1, writeLcov: false, stderr });
    const whole: RunOptions = { files: [], coverage: true, timeoutMs: 1000, wholeProject: true };
    const sources = (): void => {
      for (const rel of ["src/a.ts", "src/b.ts"]) {
        mkdirSync(dirname(join(root, rel)), { recursive: true });
        writeFileSync(join(root, rel), "1;\n");
      }
    };
    const failed = (res: Awaited<ReturnType<ReturnType<typeof createBunRunner>["run"]>>): void => {
      expect(res.ok).toBe(false);
      expect(res.exitCode).toBe(1);
      expect(res.lcovPath).toBeUndefined();
      expect(res.notice).toBeUndefined();
      expect(res.stderr).toContain("expected lcov at");
    };

    it.each([
      ["a person", () => TO_A_PERSON],
      ["a coding agent", () => toAnAgent(root)],
    ])("lists every source at 0%, passes, and says which folder has no test, in bun's words to %s", async (_reader, words) => {
      sources();
      const res = await createBunRunner(fakeExec(none(root, words())).exec).run(makeRepo(), whole);
      expect(res.ok).toBe(true);
      const map = parseLcov(readFileSync(res.lcovPath!, "utf8"), { cwd: root });
      expect([...map].map(([path, file]) => [path, [...file.lines.values()]])).toEqual([["src/a.ts", [0]], ["src/b.ts", [0]]]);
      expect(res.notice).toContain("no test file");
      expect(res.notice).toContain(root);
    });

    it("says nothing about a folder whose tests ran", async () => {
      sources();
      const res = await createBunRunner(fakeExec().exec).run(makeRepo(), whole);
      expect(res.ok).toBe(true);
      expect(res.notice).toBeUndefined();
    });

    it("still fails when a preload threw and no lcov was written", async () => {
      sources();
      const thrown = { exitCode: 1, writeLcov: false, stderr: 'error: boom\n      at preload.ts:1:7\n' };
      failed(await createBunRunner(fakeExec(thrown).exec).run(makeRepo(), whole));
    });

    it("still fails when the words only appear inside other output", async () => {
      sources();
      const quoted = { exitCode: 1, writeLcov: false, stderr: 'error: expected "No tests found!" to be shown\n  note: error: 0 test files matching\n' };
      failed(await createBunRunner(fakeExec(quoted).exec).run(makeRepo(), whole));
    });

    describe.each([
      ["a person", () => TO_A_PERSON],
      ["a coding agent", () => toAnAgent(root)],
    ])("in bun's words to %s", (_reader, words) => {
      it("still fails when a file was named, whatever bun printed", async () => {
        sources();
        failed(await createBunRunner(fakeExec(none(root, words())).exec).run(makeRepo(), { ...whole, files: ["src/gone.test.ts"] }));
      });

      it("still fails when the run timed out", async () => {
        sources();
        failed(await createBunRunner(fakeExec({ ...none(root, words()), timedOut: true }).exec).run(makeRepo(), whole));
      });

      it("still fails behind a command prefix, where the lcov may be one the container kept", async () => {
        sources();
        failed(await createBunRunner(fakeExec(none(root, words())).exec).run(makeRepo({ commandPrefix: ["docker", "exec", "fe"] }), whole));
      });

      it("still fails on a run that is not the whole project", async () => {
        sources();
        failed(await createBunRunner(fakeExec(none(root, words())).exec).run(makeRepo(), { ...whole, wholeProject: false }));
      });
    });
  });

  it("maps exit code to ok", async () => {
    const { exec } = fakeExec({ exitCode: 2 });
    const res = await createBunRunner(exec).run(makeRepo(), { files: [], coverage: false, timeoutMs: 1000 });
    expect(res.ok).toBe(false);
    expect(res.exitCode).toBe(2);
  });
});

describe("bun case filter", () => {
  it("adds -t with the escaped name after the files and before the coverage flags", async () => {
    const { calls, exec } = fakeExec();
    await createBunRunner(exec).run(makeRepo(), {
      files: ["src/a.test.ts"],
      coverage: true,
      timeoutMs: 1000,
      caseFilter: "rounds (half up) to 1.5",
    });
    const cmd = calls[0]!.cmd;
    expect(cmd.slice(0, 5)).toEqual(["bun", "test", "src/a.test.ts", "-t", "rounds \\(half up\\) to 1\\.5"]);
    expect(cmd[5]).toBe("--coverage");
  });

  it("leaves argv exactly as before when no filter is set", async () => {
    const { calls, exec } = fakeExec();
    await createBunRunner(exec).run(makeRepo(), { files: ["src/a.test.ts"], coverage: false, timeoutMs: 1000 });
    expect(calls[0]!.cmd).toEqual(["bun", "test", "src/a.test.ts"]);
    expect(calls[0]!.cmd).not.toContain("-t");
  });
});

describe("bun listCases", () => {
  it("lists the it and test names of a spec with their lines", async () => {
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(
      join(root, "src/a.test.ts"),
      [
        'import { describe, expect, it, test } from "bun:test";',
        'describe("fees", () => {',
        '  it("adds the fee", () => {',
        "    expect(1).toBe(1);",
        "  });",
        "  test('bands an amount', () => {});",
        "});",
      ].join("\n"),
    );
    const { exec } = fakeExec();
    expect(await createBunRunner(exec).listCases!(makeRepo(), "src/a.test.ts")).toEqual([
      { name: "adds the fee", line: 3 },
      { name: "bands an amount", line: 6 },
    ]);
  });

  it("returns no cases for a spec it cannot read", async () => {
    const { exec } = fakeExec();
    expect(await createBunRunner(exec).listCases!(makeRepo(), "src/missing.test.ts")).toEqual([]);
  });
});

describe("bun specPathFor", () => {
  it("uses repo.specPath", () => {
    const { exec } = fakeExec();
    expect(createBunRunner(exec).specPathFor(makeRepo(), "src/a.tsx")).toBe("src/a.test.ts");
  });
});
