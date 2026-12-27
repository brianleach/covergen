import { describe, expect, test } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { generatorBackend, isRunnerName, loadConfig, priceTable, resolveIdiomPack, specPathFromTemplate, findRepo } from "./config.js";
import { getRunner } from "./runners/index.js";
import { DEFAULT_PRICE_PER_MTOK } from "./cost.js";

describe("specPathFromTemplate", () => {
  test("rspec strips app/ prefix", () => {
    expect(specPathFromTemplate("spec/{dir_sans_app}/{base}_spec.rb", "app/services/foo/bar.rb")).toBe(
      "spec/services/foo/bar_spec.rb",
    );
  });
  test("vitest sibling", () => {
    expect(specPathFromTemplate("{dir}/{base}.test{ext}", "src/lib/x.tsx")).toBe("src/lib/x.test.tsx");
  });
  test("bun __tests__ mirror strips src/", () => {
    expect(specPathFromTemplate("src/__tests__/{dir_sans_src}/{base}.test{ext}", "src/hooks/useX.ts")).toBe(
      "src/__tests__/hooks/useX.test.ts",
    );
  });
  test("top-level source in lib/ with rspec template", () => {
    expect(specPathFromTemplate("spec/{dir_sans_app}/{base}_spec.rb", "lib/util.rb")).toBe("spec/lib/util_spec.rb");
  });
});

describe("loadConfig", () => {
  test("explore.max_clicks is off by default and takes a whole number up to 200", () => {
    const path = join(mkdtempSync(join(tmpdir(), "covergen-")), "covergen.yaml");
    const maxClicks = (line: string) => {
      writeFileSync(path, `repos:\n  - name: web\n    root: ../web\n    runner: vitest\n    sources: ["src/**/*.ts"]\n    explore:\n      max_pages: 5\n${line}`);
      return findRepo(loadConfig(path), "web").explore?.maxClicks;
    };
    expect(maxClicks("")).toBe(0);
    expect(maxClicks("      max_clicks: 200\n")).toBe(200);
    for (const bad of ["-1", "2.5", "201"]) expect(() => maxClicks(`      max_clicks: ${bad}\n`)).toThrow();
  });

  test("explore gate keys: defaults, spec_dir from spec_glob, and k of at least 2", () => {
    const dir = mkdtempSync(join(tmpdir(), "covergen-"));
    const path = join(dir, "covergen.yaml");
    const repo = (explore: string) =>
      `repos:\n  - name: web\n    root: ../web\n    runner: vitest\n    sources: ["src/**/*.ts"]\n    explore:\n${explore}`;

    writeFileSync(path, repo("      spec_glob: tests/e2e/**/*.spec.ts\n"));
    const defaults = findRepo(loadConfig(path), "web").explore;
    expect(defaults).toMatchObject({ testCommand: ["npx", "playwright", "test"], specDir: "tests/e2e", k: 3, timeoutMs: 120000 });

    writeFileSync(path, repo("      test_command: [pnpm, exec, playwright, test]\n      spec_dir: e2e/generated\n      k: 5\n      timeout_ms: 30000\n"));
    expect(findRepo(loadConfig(path), "web").explore).toMatchObject({
      testCommand: ["pnpm", "exec", "playwright", "test"],
      specDir: "e2e/generated",
      k: 5,
      timeoutMs: 30000,
    });

    for (const bad of ["      k: 1\n", "      k: 2.5\n", "      timeout_ms: 0\n", "      test_command: []\n"]) {
      writeFileSync(path, repo(bad));
      expect(() => loadConfig(path)).toThrow();
    }
  });

  test("reads an explicit mutation block", () => {
    const dir = mkdtempSync(join(tmpdir(), "covergen-"));
    const path = join(dir, "covergen.yaml");
    writeFileSync(
      path,
      `mutation:\n  enabled: false\n  max_mutants: 2\n  min_killed: 0\n  timeout_ms: 1000\nrepos:\n  - name: be\n    root: ../be\n    runner: rspec\n    sources: ["app/**/*.rb"]\n`,
    );
    expect(loadConfig(path).mutation).toEqual({
      enabled: false,
      max_mutants: 2,
      min_killed: 0,
      min_killed_ratio: 0.6,
      timeout_ms: 1000,
    });
  });

  test("reads disable_rules per repo and rejects an unknown id", () => {
    const dir = mkdtempSync(join(tmpdir(), "covergen-"));
    const path = join(dir, "covergen.yaml");
    const repo = (extra: string) =>
      `repos:\n  - name: be\n    root: ../be\n    runner: rspec\n    sources: ["app/**/*.rb"]\n${extra}`;

    writeFileSync(path, repo("    disable_rules: [behavioral-evidence]\n"));
    expect(findRepo(loadConfig(path), "be").disableRules).toEqual(["behavioral-evidence"]);

    writeFileSync(path, repo(""));
    expect(findRepo(loadConfig(path), "be").disableRules).toEqual([]);

    writeFileSync(path, repo("    disable_rules: [behavioural-evidence]\n"));
    expect(() => loadConfig(path)).toThrow(/unknown rule id/);
  });

  test("resolves paths relative to the config file and applies defaults", () => {
    const dir = mkdtempSync(join(tmpdir(), "covergen-"));
    const path = join(dir, "covergen.yaml");
    writeFileSync(
      path,
      `repos:\n  - name: be\n    root: ../be\n    runner: rspec\n    sources: ["app/**/*.rb"]\n  - name: web\n    root: ../web\n    cwd: apps/web\n    runner: vitest\n    sources: ["src/**/*.ts"]\n`,
    );
    const cfg = loadConfig(path);
    expect(cfg.gate.k).toBe(3);
    expect(cfg.segments.max_lines).toBe(50);
    expect(cfg.mutation).toEqual({ enabled: true, max_mutants: 5, min_killed: 2, min_killed_ratio: 0.6, timeout_ms: 300_000 });
    const be = findRepo(cfg, "be");
    expect(be.root).toBe(join(dir, "..", "be"));
    expect(be.cwd).toBe(be.root);
    expect(be.specPath("app/models/user.rb")).toBe("spec/models/user_spec.rb");
    const web = findRepo(cfg, "web");
    expect(web.cwd).toBe(join(dir, "..", "web", "apps", "web"));
    expect(web.specPath("src/a/b.ts")).toBe("src/a/b.test.ts");
    expect(() => findRepo(cfg, "nope")).toThrow(/Unknown repo/);
    expect(be.exclude).toEqual([]);
  });

  test("carries a repo exclude list through to the resolved repo", () => {
    const dir = mkdtempSync(join(tmpdir(), "covergen-"));
    const path = join(dir, "covergen.yaml");
    writeFileSync(
      path,
      `repos:\n  - name: web\n    root: ../web\n    runner: vitest\n    sources: ["src/**/*.ts", "src/**/*.tsx"]\n    exclude: ["**/*.tsx"]\n`,
    );
    expect(findRepo(loadConfig(path), "web").exclude).toEqual(["**/*.tsx"]);
  });
});

describe("per-repo language, spec ceiling and template keys", () => {
  const write = (extra: string) => {
    const dir = mkdtempSync(join(tmpdir(), "covergen-"));
    const path = join(dir, "covergen.yaml");
    writeFileSync(path, `repos:\n  - name: py\n    root: ../py\n    runner: pytest\n    sources: ["bin/*"]\n${extra}`);
    return path;
  };

  test("reads language, pr_max_lines_per_file and an explicit spec_template", () => {
    const repo = findRepo(loadConfig(write(`    language: python\n    pr_max_lines_per_file: 2000\n    spec_template: "tests/test_{base}_generated.py"\n`)), "py");
    expect(repo.language).toBe("python");
    expect(repo.prMaxLinesPerFile).toBe(2000);
    expect(repo.specTemplateExplicit).toBe(true);
    expect(repo.specPath("bin/report")).toBe("tests/test_report_generated.py");
  });

  test("leaves all three unset by default, so the global ceiling and the nearest spec apply", () => {
    const repo = findRepo(loadConfig(write("")), "py");
    expect(repo.language).toBeUndefined();
    expect(repo.prMaxLinesPerFile).toBeUndefined();
    expect(repo.specTemplateExplicit).toBe(false);
  });

  test("rejects a language the mutation operators do not cover", () => {
    expect(() => loadConfig(write("    language: bash\n"))).toThrow();
  });
});

describe("cargo and mutation keys on a repo entry", () => {
  test("reads cargo.packages and allow_no_mutants, and defaults both", () => {
    const dir = mkdtempSync(join(tmpdir(), "covergen-"));
    const path = join(dir, "covergen.yaml");
    writeFileSync(
      path,
      [
        "repos:",
        "  - name: engine",
        "    root: ../engine",
        "    runner: cargo",
        '    sources: ["crates/**/*.rs"]',
        "    allow_no_mutants: true",
        "    cargo:",
        '      packages: ["engine-core", "engine-cli"]',
        '      test_args: ["--test-threads=1"]',
        "  - name: plain",
        "    root: ../plain",
        "    runner: cargo",
        '    sources: ["src/**/*.rs"]',
        "",
      ].join("\n"),
    );
    const config = loadConfig(path);
    const [engine, plain] = config.repos;
    expect(engine?.cargo).toEqual({
      command: ["cargo", "llvm-cov"],
      packages: ["engine-core", "engine-cli"],
      testArgs: ["--test-threads=1"],
    });
    expect(engine?.allowNoMutants).toBe(true);
    expect(plain?.cargo?.packages).toEqual([]);
    expect(plain?.allowNoMutants).toBe(false);
  });
});

describe("node_test keys on a repo entry", () => {
  test("defaults the command, test glob and spec path, and composes with language and the spec ceiling", () => {
    const dir = mkdtempSync(join(tmpdir(), "covergen-"));
    const path = join(dir, "covergen.yaml");
    writeFileSync(
      path,
      [
        "repos:",
        "  - name: plain",
        "    root: ../plain",
        "    runner: node-test",
        '    sources: ["src/**/*.ts"]',
        "  - name: custom",
        "    root: ../custom",
        "    runner: node-test",
        '    sources: ["lib/**/*.ts"]',
        "    language: js",
        "    pr_max_lines_per_file: 200",
        "    node_test:",
        '      command: ["tsx", "--test"]',
        '      test_glob: "test/**/*.test.ts"',
        '      coverage_include: ["lib/**/*.ts"]',
        "",
      ].join("\n"),
    );
    const [plain, custom] = loadConfig(path).repos;
    expect(plain?.nodeTest).toEqual({ command: ["node", "--import", "tsx", "--test"], testGlob: "**/*.test.ts", coverageInclude: undefined });
    expect(plain?.specPath("src/billing/rates.ts")).toBe("src/billing/rates.test.ts");
    expect(getRunner(plain!.runner).name).toBe("node-test");
    expect(custom?.nodeTest).toEqual({ command: ["tsx", "--test"], testGlob: "test/**/*.test.ts", coverageInclude: ["lib/**/*.ts"] });
    expect(custom?.language).toBe("js");
    expect(custom?.prMaxLinesPerFile).toBe(200);
  });
});

describe("an unknown runner", () => {
  const write = (repos: string): string => {
    const dir = mkdtempSync(join(tmpdir(), "covergen-runner-"));
    const path = join(dir, "covergen.yaml");
    writeFileSync(path, `repos:\n${repos}`);
    return path;
  };
  const known = `  - name: be\n    root: ../be\n    runner: rspec\n    sources: ["app/**/*.rb"]\n`;
  const future = (sweep: string) =>
    `  - name: daemon\n    root: ../daemon\n    runner: zigtest\n    sources: ["**/*.zig"]\n${sweep}`;

  test("loads with a one-line warning when the entry is left out of runs, and the rest of the config survives", () => {
    const config = loadConfig(write(known + future("    sweep: false\n")));
    expect(config.warnings).toHaveLength(1);
    expect(config.warnings[0]).toContain('repo "daemon" names runner "zigtest"');
    expect(config.warnings[0]).toContain("sweep: false");
    expect(config.warnings[0]!.split("\n")).toHaveLength(1);
    // The point of the change: the known entry is still usable.
    expect(config.repos.map((r) => r.name)).toEqual(["be", "daemon"]);
    expect(findRepo(config, "be").specPath("app/services/foo.rb")).toBe("spec/services/foo_spec.rb");
    // Nothing can quietly run it: there is no spec path template for a runner
    // this build does not have, and getRunner refuses the name outright.
    expect(() => findRepo(config, "daemon").specPath("main.zig")).toThrow(/Unknown runner "zigtest"/);
    expect(() => getRunner(findRepo(config, "daemon").runner)).toThrow(/Unknown runner "zigtest"/);
  });

  test("is still a config error on an entry that will run", () => {
    // Zod renders the issue list as JSON, so the quotes in the message arrive escaped.
    expect(() => loadConfig(write(known + future("")))).toThrow(/unknown runner \\?"zigtest\\?" for repo/);
    expect(() => loadConfig(write(known + future("    sweep: true\n")))).toThrow(/unknown runner \\?"zigtest/);
  });

  test("leaves a config of known runners alone, warnings included", () => {
    const config = loadConfig(write(known));
    expect(config.warnings).toEqual([]);
    expect(isRunnerName("go")).toBe(true);
    expect(isRunnerName("zigtest")).toBe(false);
  });
});

describe("priceTable", () => {
  const write = (body: string): string => {
    const dir = mkdtempSync(join(tmpdir(), "covergen-"));
    const path = join(dir, "covergen.yaml");
    writeFileSync(path, `${body}repos:\n  - name: be\n    root: ../be\n    runner: rspec\n    sources: ["app/**/*.rb"]\n`);
    return path;
  };

  test("ships defaults when the config says nothing about prices", () => {
    expect(priceTable(loadConfig(write("")))["claude-opus-5"]).toEqual(DEFAULT_PRICE_PER_MTOK["claude-opus-5"]);
  });

  test("a config entry overrides one model and leaves the rest alone", () => {
    const path = write(
      "price_per_mtok:\n  claude-opus-5:\n    input: 1\n    output: 2\n    cache_read: 0.1\n    cache_write: 1.25\n",
    );
    const table = priceTable(loadConfig(path));
    expect(table["claude-opus-5"]).toEqual({ input: 1, output: 2, cache_read: 0.1, cache_write: 1.25 });
    expect(table["claude-sonnet-5"]).toEqual(DEFAULT_PRICE_PER_MTOK["claude-sonnet-5"]);
  });
});

describe("resolveIdiomPack", () => {
  test("a pack next to the config wins over the bundled one of the same name", () => {
    const dir = mkdtempSync(join(tmpdir(), "covergen-idiom-"));
    mkdirSync(join(dir, "idioms"));
    writeFileSync(join(dir, "idioms", "rspec.md"), "# local");
    expect(resolveIdiomPack(dir, "./idioms/rspec.md")).toBe(join(dir, "idioms", "rspec.md"));
  });

  test("falls back to the pack bundled with covergen when the config has no such file", () => {
    const dir = mkdtempSync(join(tmpdir(), "covergen-idiom-"));
    const resolved = resolveIdiomPack(dir, "./idioms/rspec.md");
    expect(resolved).not.toBe(join(dir, "idioms", "rspec.md"));
    expect(resolved.endsWith(join("idioms", "rspec.md"))).toBe(true);
    expect(readFileSync(resolved, "utf8")).toContain("Test Writer");
  });

  test("returns the config-relative path when neither exists, so the error names it", () => {
    const dir = mkdtempSync(join(tmpdir(), "covergen-idiom-"));
    expect(resolveIdiomPack(dir, "./packs/nope.md")).toBe(join(dir, "packs", "nope.md"));
  });
});

describe("generatorBackend", () => {
  const write = (body: string): string => {
    const dir = mkdtempSync(join(tmpdir(), "covergen-"));
    const path = join(dir, "covergen.yaml");
    writeFileSync(path, body);
    return path;
  };
  const base = `repos:\n  - name: be\n    root: ../be\n    runner: rspec\n    sources: ["app/**/*.rb"]\n  - name: web\n    root: ../web\n    runner: vitest\n    sources: ["src/**/*.ts"]\n    generator: claude-code\n`;

  test("defaults to the subscription backend and the claude_code defaults", () => {
    const cfg = loadConfig(write(base));
    expect(cfg.generator).toBe("claude-code");
    expect(cfg.claude_code).toEqual({ binary: "claude", concurrency: 1, max_tokens_per_sweep: 2_000_000, timeout_ms: 600_000 });
    expect(generatorBackend(cfg, findRepo(cfg, "be"), {})).toBe("claude-code");
  });

  test("an explicit top-level setting and a repo entry both override the default", () => {
    const cfg = loadConfig(write(`generator: api\n${base}`));
    expect(generatorBackend(cfg, findRepo(cfg, "be"), {})).toBe("api");
    expect(generatorBackend(cfg, findRepo(cfg, "web"), {})).toBe("claude-code");
  });

  test("COVERGEN_GENERATOR wins over both, and a bad value is rejected", () => {
    const cfg = loadConfig(write(base));
    expect(generatorBackend(cfg, findRepo(cfg, "web"), { COVERGEN_GENERATOR: "api" })).toBe("api");
    expect(() => generatorBackend(cfg, undefined, { COVERGEN_GENERATOR: "subscription" })).toThrow(/Unknown COVERGEN_GENERATOR/);
  });

  test("the openai_compatible block is inert by default and the local kind is opt-in", () => {
    const cfg = loadConfig(write(base));
    expect(cfg.openai_compatible).toEqual({ timeout_ms: 600_000, max_tokens: 16384, concurrency: 1 });
    const local = loadConfig(
      write(`generator: openai-compatible\nopenai_compatible:\n  base_url: http://localhost:11434/v1\n  model: local-coder\n  seed: 7\n${base}`),
    );
    expect(generatorBackend(local, findRepo(local, "be"), {})).toBe("openai-compatible");
    expect(local.openai_compatible).toMatchObject({ base_url: "http://localhost:11434/v1", model: "local-coder", seed: 7 });
  });

  test("an unknown generator kind is rejected", () => {
    expect(() => loadConfig(write(`generator: ollama\n${base}`))).toThrow(/generator/);
  });

  test("the local kind without base_url or model is rejected, top level or per repo", () => {
    expect(() => loadConfig(write(`generator: openai-compatible\nopenai_compatible:\n  model: m\n${base}`))).toThrow(
      /openai_compatible.base_url/,
    );
    const perRepo = base.replace("generator: claude-code", "generator: openai-compatible");
    expect(() => loadConfig(write(`openai_compatible:\n  base_url: http://h/v1\n${perRepo}`))).toThrow(/openai_compatible.model/);
  });
});

describe("what a config gives when a block is left out or a key is wrong", () => {
  const repo = `repos:\n  - name: a\n    root: .\n    runner: vitest\n    sources: ["src/**/*.ts"]\n`;
  const write = (yaml: string) => {
    const path = join(mkdtempSync(join(tmpdir(), "covergen-")), "covergen.yaml");
    writeFileSync(path, yaml);
    return path;
  };
  const refusal = (yaml: string): { path: string; message: string }[] => {
    try {
      loadConfig(write(yaml));
    } catch (err) {
      return (JSON.parse((err as Error).message) as { path: (string | number)[]; message: string }[]).map((i) => ({
        path: i.path.join("."),
        message: i.message,
      }));
    }
    throw new Error("the config loaded");
  };

  test("every block left out comes back whole, with each of its defaults", () => {
    const cfg = loadConfig(write(repo));
    expect(cfg.claude_code).toEqual({ binary: "claude", concurrency: 1, max_tokens_per_sweep: 2_000_000, timeout_ms: 600_000 });
    expect(cfg.openai_compatible).toEqual({ timeout_ms: 600_000, max_tokens: 16384, concurrency: 1 });
    expect(cfg.anthropic).toEqual({ api_key_env: "ANTHROPIC_API_KEY", generator_model: "claude-opus-5", repair_model: "claude-sonnet-5", max_tokens: 16384 });
    expect(cfg.gate).toEqual({ k: 3, timeout_ms: 300_000, baseline_timeout_ms: 1_800_000, max_repair_rounds: 3 });
    expect(cfg.mutation).toEqual({ enabled: true, max_mutants: 5, min_killed: 2, min_killed_ratio: 0.6, timeout_ms: 300_000 });
    expect(cfg.sweep).toEqual({ max_tokens_per_run: 0, max_minutes: 300, pr_max_lines: 600, pr_max_lines_per_file: 500, reverify_max_commits: 200 });
    expect(cfg.segments).toEqual({ max_lines: 50, max_per_file: 8 });
    expect(cfg.price_per_mtok).toEqual({});
    const a = findRepo(cfg, "a");
    expect(a.pytest).toEqual({ command: ["python", "-m", "pytest"], package: undefined, testGlob: "tests/**/test_*.py" });
    expect(a.go).toEqual({ command: ["go", "test"], packages: ["./..."], race: true, buildTags: undefined });
    expect(a.cargo).toEqual({ command: ["cargo", "llvm-cov"], packages: [], testArgs: [] });
    expect(a.nodeTest).toEqual({ command: ["node", "--import", "tsx", "--test"], testGlob: "**/*.test.ts", coverageInclude: undefined });
  });

  test("a block with one key set keeps the defaults of its other keys", () => {
    expect(loadConfig(write(`gate:\n  k: 5\n${repo}`)).gate).toEqual({ k: 5, timeout_ms: 300_000, baseline_timeout_ms: 1_800_000, max_repair_rounds: 3 });
  });

  test("a price is read per model id", () => {
    const price = { input: 1, output: 2, cache_read: 0.1, cache_write: 1.5 };
    const cfg = loadConfig(write(`price_per_mtok:\n  model-x: ${JSON.stringify(price)}\n${repo}`));
    expect(cfg.price_per_mtok).toEqual({ "model-x": price });
  });

  test("a missing key is refused by its path as Required", () => {
    expect(refusal(`repos:\n  - name: a\n    root: .\n    runner: vitest\n`)).toEqual([{ path: "repos.0.sources", message: "Required" }]);
  });

  test("a value outside a fixed list is refused with the value and the list", () => {
    expect(refusal(`generator: ollama\n${repo}`)).toEqual([
      { path: "generator", message: 'Invalid value "ollama". Expected one of: api, claude-code, openai-compatible' },
    ]);
  });

  test("a wrong type is refused by its path with what was expected and what was given", () => {
    expect(refusal(`gate:\n  k: "3"\n${repo}`)).toEqual([{ path: "gate.k", message: "Invalid input: expected number, received string" }]);
  });

  test("a fraction where a whole number belongs is refused as a float", () => {
    expect(refusal(`gate:\n  k: 1.5\n${repo}`)).toEqual([{ path: "gate.k", message: "Expected integer, received float" }]);
  });

  test("a whole number too large or too small to be exact is refused by its path", () => {
    expect(refusal(`gate:\n  k: 9007199254740992\n${repo}`)).toEqual([{ path: "gate.k", message: "Too big: expected int to be <=9007199254740991" }]);
    expect(refusal(`openai_compatible:\n  seed: -9007199254740992\n${repo}`)).toEqual([
      { path: "openai_compatible.seed", message: "Too small: expected int to be >=-9007199254740991" },
    ]);
  });

  test("an infinite price is refused by its path", () => {
    const price = "{ input: .inf, output: 2, cache_read: 0.1, cache_write: 1.5 }";
    expect(refusal(`price_per_mtok:\n  model-x: ${price}\n${repo}`)).toEqual([
      { path: "price_per_mtok.model-x.input", message: "Invalid input: expected number, received Infinity" },
    ]);
  });

  test("spaces around openai_compatible.base_url are dropped", () => {
    const cfg = loadConfig(write(`openai_compatible:\n  base_url: " http://h/v1 "\n${repo}`));
    expect(cfg.openai_compatible.base_url).toBe("http://h/v1");
  });
});
