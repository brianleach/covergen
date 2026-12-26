import { describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { watchForAbort } from "./abort.js";
import { buildFlows } from "./explore.js";
import type { Flow, PageSnapshot } from "./explore.js";
import { evaluateFlow, REMOVED_MARKER, scrubEnvValues, withoutLines } from "./explore-gate.js";
import type { FlowGateArgs } from "./explore-gate.js";
import { indexSpecs } from "./explore-specs.js";
import { EXPLORE_SHARED_ROUNDS, exploreRepairMessage, repairLoop } from "./repair.js";
import type { SpecFile } from "./explore-specs.js";
import type { ExecFn, ExecOptions, ExecResult } from "./runners/exec.js";
import type { ExploreOptions, FlowCandidate } from "./types.js";

// Synthetic values only: the gate must never let either one into an error tail.
const BASE = "https://sentinel-app-4d2b.example.test";
const STATE = "/tmp/sentinel-session-81fe/state.json";

const explore: ExploreOptions = {
  baseUrlEnv: "APP_BASE_URL",
  storageStateEnv: "APP_STORAGE_STATE",
  allowMutations: ["/settings/profile"],
  maxPages: 10,
  ignorePatterns: [],
  specGlob: "e2e/**/*.spec.ts",
  seedRoutes: [],
  sitemap: false,
  testCommand: ["npx", "playwright", "test"],
  specDir: "e2e",
  k: 3,
  timeoutMs: 5_000,
};

const EXISTING: SpecFile[] = [
  { path: "e2e/items.spec.ts", text: 'await page.goto("/items");\nawait page.getByRole("link", { name: "First item" }).click();' },
];

const pages: PageSnapshot[] = [
  { url: `${BASE}/items`, title: "Items", links: [], elements: [{ role: "link", name: "First item", mutating: false }] },
  {
    url: `${BASE}/settings/profile`,
    title: "Profile",
    links: [],
    elements: [
      { role: "textbox", name: "Display name", mutating: true },
      { role: "button", name: "Save changes", mutating: true },
    ],
  },
  {
    url: `${BASE}/billing`,
    title: "Billing",
    links: [],
    elements: [
      { role: "button", name: "Update card", mutating: true },
      { role: "link", name: "Invoices", mutating: false },
    ],
  },
];
const flows: Flow[] = buildFlows(pages, BASE, indexSpecs(EXISTING, BASE), explore.allowMutations);
const flowAt = (route: string): Flow => flows.find((f) => f.route === route) as Flow;

const spec = (route: string, ...body: string[]): string =>
  [
    'import { expect, test } from "@playwright/test";',
    "test.use({ storageState: process.env.APP_STORAGE_STATE });",
    'test("flow", async ({ page }) => {',
    `  await page.goto("${route}");`,
    ...body.map((b) => `  ${b}`),
    "});",
  ].join("\n");

const GOOD = spec("/settings/profile", 'await page.getByRole("button", { name: "Save changes" }).click();', 'await expect(page.getByText("Saved")).toBeVisible();');

function candidate(code: string, specPath = "e2e/covergen/settings-profile.spec.ts"): FlowCandidate {
  return { id: "c1", hash: "h", route: "/settings/profile", specPath, code, status: "generated", attempts: 1, history: [], system: { stable: "", semiStable: "" } };
}

const ok: ExecResult = { exitCode: 0, stdout: "1 passed", stderr: "", durationMs: 1 };
const fail = (stderr: string): ExecResult => ({ exitCode: 1, stdout: "", stderr, durationMs: 1 });

type Call = { cmd: string[]; opts: ExecOptions; existed: boolean; text: string };

/** A fake exec that answers from a script and records each call, whether the spec existed at that moment, and its text. */
function fakeExec(cwd: string, script: (n: number, text: string) => ExecResult): ExecFn & { calls: Call[] } {
  const calls: Call[] = [];
  const fn = async (cmd: string[], opts: ExecOptions) => {
    const path = join(cwd, cmd.at(-1) ?? "");
    const existed = existsSync(path);
    const text = existed ? readFileSync(path, "utf8") : "";
    calls.push({ cmd, opts, existed, text });
    return script(calls.length, text);
  };
  return Object.assign(fn, { calls });
}

/** A target whose spec breaks when its main action is gone, as a real one would. */
const honest = (_n: number, text: string): ExecResult => (text.includes(REMOVED_MARKER) ? fail("Error: expect(locator).toBeVisible() failed") : ok);

function args(cwd: string, code: string, exec: ExecFn, extra: Partial<FlowGateArgs> = {}): FlowGateArgs {
  return {
    explore,
    cwd,
    candidate: candidate(code),
    flow: flowAt("/settings/profile"),
    flows,
    existing: EXISTING,
    acceptedThisRun: [],
    baseUrl: BASE,
    storageStatePath: STATE,
    abort: watchForAbort({ on: () => undefined, off: () => undefined }),
    exec,
    ...extra,
  };
}

const repo = () => mkdtempSync(join(tmpdir(), "covergen-explore-gate-"));

describe("evaluateFlow verdicts", () => {
  it("accepts a spec that passes k times and breaks without its main action, and leaves no file behind", async () => {
    const cwd = repo();
    const exec = fakeExec(cwd, honest);
    const lines: string[] = [];
    const result = await evaluateFlow({ ...args(cwd, GOOD, exec), log: (l) => lines.push(l) });
    expect(result.status).toBe("accepted");
    expect(result.actionRemoval).toEqual({ line: 5, verb: "click", broke: true });
    expect(exec.calls).toHaveLength(4);
    expect(exec.calls.every((c) => c.existed)).toBe(true);
    expect(exec.calls[0]?.cmd).toEqual(["npx", "playwright", "test", "e2e/covergen/settings-profile.spec.ts"]);
    expect(exec.calls[0]?.opts).toMatchObject({ cwd, timeoutMs: 5_000 });
    expect(existsSync(join(cwd, "e2e/covergen/settings-profile.spec.ts"))).toBe(false);
    expect(readdirSync(cwd)).toEqual([]);
    expect(lines).toEqual(["explore gate: accepted"]);
  });

  it("gives the child the two values under their configured names and nothing else new", async () => {
    const cwd = repo();
    const exec = fakeExec(cwd, () => ok);
    await evaluateFlow(args(cwd, GOOD, exec));
    expect(exec.calls[0]?.opts.env).toEqual({ APP_BASE_URL: BASE, APP_STORAGE_STATE: STATE });
    const noSession = fakeExec(cwd, () => ok);
    await evaluateFlow(args(cwd, GOOD, noSession, { storageStatePath: undefined }));
    expect(noSession.calls[0]?.opts.env).toEqual({ APP_BASE_URL: BASE });
  });

  it("honors k", async () => {
    const cwd = repo();
    const exec = fakeExec(cwd, honest);
    await evaluateFlow(args(cwd, GOOD, exec, { explore: { ...explore, k: 5 } }));
    expect(exec.calls).toHaveLength(6);
  });

  it("calls a first-run failure test_failed and a build error build_failed", async () => {
    const cwd = repo();
    const always = await evaluateFlow(args(cwd, GOOD, fakeExec(cwd, () => fail("Error: expect(locator).toBeVisible() failed"))));
    expect(always.status).toBe("test_failed");
    expect(always.runs).toHaveLength(1);
    const build = await evaluateFlow(args(cwd, GOOD, fakeExec(cwd, () => fail("SyntaxError: Unexpected token '}'"))));
    expect(build.status).toBe("build_failed");
    expect(readdirSync(cwd)).toEqual([]);
  });

  it("calls pass then fail flaky, with the run number", async () => {
    const cwd = repo();
    const result = await evaluateFlow(args(cwd, GOOD, fakeExec(cwd, (n) => (n < 3 ? ok : fail("Timed out waiting")))));
    expect(result.status).toBe("flaky");
    expect(result.error).toMatch(/^passed 2 times then failed on run 3 of 3\nTimed out waiting/);
    expect(existsSync(join(cwd, "e2e/covergen/settings-profile.spec.ts"))).toBe(false);
  });

  it("removes the file when exec throws", async () => {
    const cwd = repo();
    const exec: ExecFn = async () => {
      throw new Error("spawn exploded");
    };
    await expect(evaluateFlow(args(cwd, GOOD, exec))).rejects.toThrow("spawn exploded");
    expect(readdirSync(cwd)).toEqual([]);
  });

  it("scrubs the base URL and the session path out of kept tails", async () => {
    const cwd = repo();
    const out = `navigating to ${BASE}/settings/profile\nloading ${STATE}\nat ${BASE}`;
    const result = await evaluateFlow(args(cwd, GOOD, fakeExec(cwd, () => fail(out))));
    expect(result.error).toBe("navigating to ${APP_BASE_URL}/settings/profile\nloading ${APP_STORAGE_STATE}\nat ${APP_BASE_URL}");
    expect(result.error).not.toContain("sentinel");
  });

  it("refuses an existing path and a path outside spec_dir without touching either", async () => {
    const cwd = repo();
    const exec = fakeExec(cwd, () => ok);
    await evaluateFlow(args(cwd, GOOD, exec));
    mkdirSync(join(cwd, "e2e/covergen"), { recursive: true });
    writeFileSync(join(cwd, "e2e/covergen/settings-profile.spec.ts"), "hand written");
    await expect(evaluateFlow(args(cwd, GOOD, exec))).rejects.toThrow(/already exists/);
    expect(readFileSync(join(cwd, "e2e/covergen/settings-profile.spec.ts"), "utf8")).toBe("hand written");
    await expect(evaluateFlow({ ...args(cwd, GOOD, exec), candidate: candidate(GOOD, "../outside.spec.ts") })).rejects.toThrow(/spec_dir/);
  });

  it("calls a spec that fails the shape check build_failed without running it", async () => {
    const cwd = repo();
    const exec = fakeExec(cwd, () => ok);
    const result = await evaluateFlow(args(cwd, 'test("x", () => {});', exec));
    expect(result.status).toBe("build_failed");
    expect(exec.calls).toHaveLength(0);
  });
});

describe("static rules refuse before any file is written", () => {
  // The line is the offending action, or for duplicate_flow the goto that reached the covered route.
  const cases: [string, string, string, number][] = [
    ["credential_in_spec", spec("/settings/profile", 'await page.getByLabel("Email").fill("someone@example.test");'), "/settings/profile", 5],
    ["off_site", spec("/settings/profile", 'await page.waitForURL("https://elsewhere.example.test/done");'), "/settings/profile", 5],
    ["mutation_not_allowed", spec("/billing", 'await page.getByRole("button", { name: "Update card" }).click();'), "/billing", 5],
    ["duplicate_flow", spec("/items", 'await page.getByRole("link", { name: "First item" }).click();'), "/items", 4],
  ];
  for (const [rule, code, route, line] of cases) {
    it(rule, async () => {
      const cwd = repo();
      const exec = fakeExec(cwd, () => ok);
      const lines: string[] = [];
      const result = await evaluateFlow({ ...args(cwd, code, exec, { flow: flowAt(route) }), log: (l) => lines.push(l) });
      expect(result).toMatchObject({ status: rule, rule, line, runs: [] });
      expect(exec.calls).toHaveLength(0);
      expect(readdirSync(cwd)).toEqual([]);
      expect(lines).toEqual([`explore gate: ${rule} rule=${rule} line=${line}`]);
    });
  }
});

describe("no_assertion refuses before any file is written", () => {
  const refused: [string, string, number][] = [
    ["a title-only spec", spec("/settings/profile", "await expect(page).toHaveTitle(/Profile/);"), 4],
    ["a title after a click", spec("/settings/profile", 'await page.getByRole("button", { name: "Save changes" }).click();', "await expect(page).toHaveTitle(/Profile/);"), 5],
    ["visibility only before the action", spec("/settings/profile", 'await expect(page.getByText("Profile")).toBeVisible();', 'await page.getByRole("button", { name: "Save changes" }).click();'), 6],
    ["expect(true) and toBeDefined", spec("/settings/profile", 'await page.getByRole("button", { name: "Save changes" }).click();', "expect(true).toBe(true);", 'expect(page.getByText("Saved")).toBeDefined();'), 5],
  ];
  for (const [name, code, line] of refused) {
    it(name, async () => {
      const cwd = repo();
      const exec = fakeExec(cwd, honest);
      const result = await evaluateFlow(args(cwd, code, exec));
      expect(result).toMatchObject({ status: "no_assertion", rule: "no_assertion", line, runs: [] });
      expect(exec.calls).toHaveLength(0);
      expect(readdirSync(cwd)).toEqual([]);
    });
  }

  it("accepts a URL assertion after a click", async () => {
    const cwd = repo();
    const code = spec("/settings/profile", 'await page.getByRole("button", { name: "Save changes" }).click();', "await expect(page).toHaveURL(/\\/settings\\/profile\\?saved=1/);");
    expect((await evaluateFlow(args(cwd, code, fakeExec(cwd, honest)))).status).toBe("accepted");
  });
});

describe("action_removable", () => {
  const CHAINED = spec(
    "/settings/profile",
    'await page.getByRole("textbox", { name: "Display name" }).fill("Pat");',
    "await page",
    '    .getByRole("button", { name: "Save changes" })',
    "    .click();",
    'await expect(page.getByText("Saved")).toBeVisible();',
  );

  it("refuses a spec that still passes without its main action, and comments out the whole chained statement", async () => {
    const cwd = repo();
    const exec = fakeExec(cwd, () => ok);
    const result = await evaluateFlow(args(cwd, CHAINED, exec));
    expect(result).toMatchObject({ status: "action_removable", rule: "action_removable", line: 6, verb: "click" });
    expect(result.actionRemoval).toBeUndefined();
    expect(exec.calls).toHaveLength(4);
    const variant = exec.calls[3]?.text.split("\n") ?? [];
    expect(variant.slice(5, 8).every((l) => l.trimStart().startsWith(REMOVED_MARKER))).toBe(true);
    expect(variant[4]).not.toContain(REMOVED_MARKER);
    expect(variant[8]).not.toContain(REMOVED_MARKER);
    expect(readdirSync(cwd)).toEqual([]);
  });

  it("keeps a spec that breaks without its main action and records which one", async () => {
    const cwd = repo();
    const result = await evaluateFlow(args(cwd, CHAINED, fakeExec(cwd, honest)));
    expect(result.status).toBe("accepted");
    expect(result.actionRemoval).toEqual({ line: 6, verb: "click", broke: true });
  });

  it("calls a variant that does not build inconclusive and refuses it", async () => {
    const cwd = repo();
    const exec = fakeExec(cwd, (_n, text) => (text.includes(REMOVED_MARKER) ? fail("SyntaxError: Unexpected token ')'") : ok));
    const result = await evaluateFlow(args(cwd, CHAINED, exec));
    expect(result).toMatchObject({ status: "action_removable", line: 6, verb: "click", error: "the spec without its main action did not build" });
    expect(readdirSync(cwd)).toEqual([]);
  });

  it("withoutLines keeps indentation and touches only the span", () => {
    expect(withoutLines("a\n  b\n  c\nd", 2, 3)).toBe(`a\n  ${REMOVED_MARKER} b\n  ${REMOVED_MARKER} c\nd`);
  });
});

describe("explore repair through the shared repair loop", () => {
  const TITLE_ONLY = spec("/settings/profile", "await expect(page).toHaveTitle(/Profile/);");
  const STILL_TITLE = spec("/settings/profile", 'await page.getByRole("button", { name: "Save changes" }).click();', "await expect(page).toHaveTitle(/Profile/);");
  const ctx = { baseUrl: BASE, storageStateEnv: explore.storageStateEnv, flow: flowAt("/settings/profile"), flows, existing: EXISTING, acceptedThisRun: [] };

  async function repair(replies: string[]) {
    const cwd = repo();
    const exec = fakeExec(cwd, honest);
    const gate = (c: FlowCandidate) => evaluateFlow({ ...args(cwd, c.code, exec), candidate: c });
    const first = candidate(TITLE_ONLY);
    let n = 0;
    const continueChat = vi.fn(async (_history: unknown, _message: string) => `\`\`\`ts\n${replies[Math.min(n++, replies.length - 1)]}\n\`\`\``);
    const outcome = await repairLoop({
      candidate: first,
      gateResult: await gate(first),
      generator: { continueChat },
      evaluate: gate,
      maxRounds: 3,
      message: (c, r) => exploreRepairMessage(c, r, ctx),
      sharedRounds: EXPLORE_SHARED_ROUNDS,
      accepted: (c) => ({ ...c, status: "accepted" as const }),
    });
    return { outcome, continueChat, cwd };
  }

  it("fixes a title-only spec on round one, and the repaired spec passes every check from the top", async () => {
    const { outcome, continueChat, cwd } = await repair([GOOD]);
    expect(continueChat).toHaveBeenCalledTimes(1);
    expect(continueChat.mock.calls[0]?.[1]).toMatch(/asserts nothing a regression could break at line 4/);
    expect(outcome.result).toMatchObject({ status: "accepted", actionRemoval: { verb: "click", broke: true } });
    expect(outcome.candidate).toMatchObject({ status: "accepted", code: GOOD, attempts: 2 });
    expect(readdirSync(cwd)).toEqual([]);
  });

  it("freezes a spec that never asserts anything after one shared round", async () => {
    const { outcome, continueChat } = await repair([STILL_TITLE]);
    expect(continueChat).toHaveBeenCalledTimes(1);
    expect(outcome.result.status).toBe("no_assertion");
    expect(outcome.candidate.status).toBe("frozen");
  });

  it("gives no_assertion and action_removable one round between them", async () => {
    const passesAnyway = spec("/settings/profile", 'await page.getByRole("button", { name: "Save changes" }).click();', 'await expect(page.getByText("Profile")).toBeVisible();');
    const cwd = repo();
    const exec = fakeExec(cwd, () => ok);
    const gate = (c: FlowCandidate) => evaluateFlow({ ...args(cwd, c.code, exec), candidate: c });
    const continueChat = vi.fn(async () => `\`\`\`ts\n${passesAnyway}\n\`\`\``);
    const first = candidate(TITLE_ONLY);
    const outcome = await repairLoop({
      candidate: first,
      gateResult: await gate(first),
      generator: { continueChat },
      evaluate: gate,
      maxRounds: 3,
      message: (c, r) => exploreRepairMessage(c, r, ctx),
      sharedRounds: EXPLORE_SHARED_ROUNDS,
    });
    expect(continueChat).toHaveBeenCalledTimes(1);
    expect(outcome.result.status).toBe("action_removable");
    expect(outcome.candidate.status).toBe("frozen");
  });
});

describe("exploreRepairMessage", () => {
  const ctx = { baseUrl: BASE, storageStateEnv: explore.storageStateEnv, flow: flowAt("/settings/profile"), flows, existing: EXISTING, acceptedThisRun: [] };
  const msg = (status: FlowCandidate["status"], extra: Record<string, unknown> = {}, code = GOOD, flow = flowAt("/settings/profile")) =>
    exploreRepairMessage(candidate(code), { status, runs: [], ...extra }, { ...ctx, flow });

  it("names a credential rule and line, never the literal, and points at the storage state env", () => {
    const text = msg("credential_in_spec", { line: 5, error: "the spec holds an email-shaped string literal" }, spec("/settings/profile", 'await page.getByLabel("Email").fill("someone@example.test");'));
    expect(text).toContain("credential_in_spec at line 5");
    expect(text).toContain("process.env.APP_STORAGE_STATE");
    expect(text).not.toContain("someone@example.test");
  });

  it("asks for relative paths on off_site", () => {
    expect(msg("off_site", { line: 5 })).toMatch(/relative paths only/);
  });

  it("lists the off-limits elements and whether the route is writable on mutation_not_allowed", () => {
    const text = msg("mutation_not_allowed", { line: 5 }, spec("/billing", 'await page.getByRole("button", { name: "Update card" }).click();'), flowAt("/billing"));
    expect(text).toContain("/billing is read-only");
    expect(text).toContain('- button "Update card" on /billing');
  });

  it("names the targets already addressed and the ones still open on duplicate_flow", () => {
    const text = msg("duplicate_flow", {}, spec("/billing"), flowAt("/billing"));
    expect(text).toContain("Cover one of the targets still open");
    expect(text).toContain('- link "Invoices"');
  });

  it("names the removed statement on action_removable, and tells a build failure apart", () => {
    expect(msg("action_removable", { line: 5, verb: "click", error: "the spec still passed" })).toContain("the click on line 5, commented out, the spec still passed");
    expect(msg("action_removable", { line: 5, verb: "click", error: "the spec without its main action did not build" })).toContain("did not build");
  });

  it("asks for web-first assertions on flaky and quotes the scrubbed tail on build and test failures", () => {
    expect(msg("flaky", { error: "Timed out" })).toMatch(/web-first assertions[\s\S]*instead of timers/);
    expect(msg("build_failed", { error: "SyntaxError at ${APP_BASE_URL}" })).toContain("SyntaxError at ${APP_BASE_URL}");
    expect(msg("test_failed", { error: "expect failed" })).toContain("expect failed");
  });

  describe("on a page with controls behind a click", () => {
    const tab = { role: "tab", name: "History" };
    const more = { role: "button", name: "More" };
    const plain = flowAt("/billing");
    const extra = [{ role: "button", name: "Export", mutating: false, behind: [tab] }, { role: "button", name: "Deep", mutating: false, behind: [tab, more] }];
    const flow = { ...plain, elements: [...plain.elements, tab, more, ...extra].map((e) => ({ mutating: false, ...e })), targets: extra };
    const press = (role: string, name: string) => `await page.getByRole("${role}", { name: ${name} }).click();`;
    const told = (status: FlowCandidate["status"], ...lines: string[]) => msg(status, { error: "x" }, spec("/billing", lines.join("\n")), flow);
    const same = (status: FlowCandidate["status"], ...lines: string[]) => msg(status, { error: "x" }, spec("/billing", lines.join("\n")), plain);

    it("names the click a failed spec left out, and only that one", () => {
      for (const status of ["test_failed", "flaky"] as const) {
        expect(told(status, press("button", '"Export"'))).toContain('button "Export" is on the page only after a click, and the spec never clicks tab "History" by role and name. Click that first.\n');
      }
      expect(told("test_failed", press("button", "/^exp/i"))).toContain('never clicks tab "History"');
      expect(told("test_failed", 'await expect(page.getByRole("button", { name: "Export" })).toBeVisible();')).toContain('never clicks tab "History"');
      expect(told("test_failed", press("tab", '"History"'), press("button", '"Deep"'))).toContain('never clicks button "More" by role and name. Click that first. The clicks in order: tab "History", then button "More".');
      // A click in a comment was not made.
      expect(told("test_failed", `// ${press("tab", '"History"')}`, press("button", '"Export"'))).toContain('never clicks tab "History"');
    });

    it("says nothing when the click is there, when no such control is named, or for another verdict", () => {
      for (const opener of ['"History"', "/history/i", '"Hist"']) {
        const lines = [press("tab", opener), press("button", '"Export"')];
        expect(told("test_failed", ...lines), opener).toBe(same("test_failed", ...lines));
      }
      expect(told("test_failed", press("link", '"Invoices"'))).toBe(same("test_failed", press("link", '"Invoices"')));
      // Not a target, for one because the click that shows it writes: nothing should send the spec there.
      const writes = { ...flow, targets: [] };
      expect(msg("test_failed", { error: "x" }, spec("/billing", press("button", '"Export"')), writes)).toBe(same("test_failed", press("button", '"Export"')));
      expect(told("build_failed", press("button", '"Export"'))).toBe(same("build_failed", press("button", '"Export"')));
    });
  });

  describe("on a page only a click opens", () => {
    const PATH = 'Start with page.goto("/"), click tab "Billing", then expect the page to have a URL matching /^https?:\\/\\/[^/?#]+\\/billing\\/?(?:[?#]|$)/i before anything else.';
    const CAUSE = 'The cause is page.goto("/billing")';
    const via = (direct: boolean) => ({ ...flowAt("/billing"), via: { from: "/", clicks: [{ role: "tab", name: "Billing" }], direct, blocked: 0 } });
    const clicked = spec("/", 'await page.getByRole("tab", { name: "Billing" }).click();');

    it("repeats the path on test_failed and flaky, and names a goto on the page as the cause", () => {
      for (const status of ["test_failed", "flaky"] as const) {
        const opened = msg(status, { error: "x" }, spec("/billing"), via(false));
        expect(opened).toContain(`${CAUSE}: that page cannot be opened by its address. ${PATH}`);
        const arrived = msg(status, { error: "x" }, clicked, via(false));
        expect(arrived).toContain(`/billing cannot be opened by its address. ${PATH}`);
        expect(arrived).not.toContain(CAUSE);
      }
      // A goto left behind in a comment did not run.
      expect(msg("test_failed", { error: "x" }, `${clicked}\n// not page.goto("/billing")`, via(false))).not.toContain(CAUSE);
    });

    it("says a spec that never got there was refused for that, with the way in", () => {
      const error = "the spec never opens /billing or checks for an address that is only that page";
      const text = msg("no_assertion", { error, line: 1 }, clicked, via(false));
      expect(text).toContain(error);
      expect(text).toContain(PATH);
      expect(text).not.toContain("only proves the page loaded");
      expect(msg("no_assertion", { error, line: 1 }, clicked, via(true))).toContain('page.goto("/billing"), or by clicks');
    });

    it("changes no other message", () => {
      for (const status of ["test_failed", "flaky"] as const) {
        const plain = msg(status, { error: "x" }, spec("/billing"), flowAt("/billing"));
        expect(plain).not.toContain("Start with");
        expect(msg(status, { error: "x" }, spec("/billing"), via(true))).toBe(plain);
      }
      for (const status of ["build_failed", "action_removable", "off_site"] as const) {
        expect(msg(status, { error: "x" }, spec("/billing"), via(false))).toBe(msg(status, { error: "x" }, spec("/billing"), flowAt("/billing")));
      }
    });
  });
});

describe("scrubEnvValues", () => {
  it("replaces each value, longest first, with or without a trailing slash", () => {
    const values = { BASE_URL: "https://app.example.test/", BASE_PATH: "https://app.example.test/sub", STATE: undefined };
    expect(scrubEnvValues("a https://app.example.test/sub/x b https://app.example.test c", values)).toBe("a ${BASE_PATH}/x b ${BASE_URL} c");
    expect(scrubEnvValues("nothing here", { EMPTY: "" })).toBe("nothing here");
  });
});
