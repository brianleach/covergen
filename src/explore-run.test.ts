import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pino } from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EXIT_ABORTED, watchForAbort, type AbortWatch } from "./abort.js";
import { buildProgram, EXIT_ERROR, EXIT_NONE_ACCEPTED, EXIT_OK, exploreCommand, exploreExitCode, exploreOutput } from "./cli.js";
import { loadConfig, type Config } from "./config.js";
import { buildFlows, crawl, renderReport, sessionMode, type PageReader } from "./explore.js";
import { REMOVED_MARKER } from "./explore-gate.js";
import { staticReader } from "./explore-html.js";
import { runExplore, SPEC_EXISTS, type ExploreRunArgs } from "./explore-run.js";
import { indexSpecs, loadSpecs } from "./explore-specs.js";
import { exploreBody, readJournal } from "./journal.js";
import { createLimits } from "./limits.js";
import type { Logger } from "./logger.js";
import type { ExecFn, ExecResult } from "./runners/exec.js";
import { openPrFromJournal } from "./sweep.js";
import type { RepoConfig } from "./types.js";

/**
 * A small app over loopback: a home page an existing spec already covers, and
 * three pages it does not. Billing ranks first (money), then reports and team.
 * The sub pages have no elements, so they are crawled but never targeted.
 */
const PAGES: Record<string, string> = {
  "/": `<html><head><title>Home</title></head><body><nav>
    <a href="/billing">Billing</a> <a href="/reports">Reports</a> <a href="/team">Team</a></nav></body></html>`,
  "/billing": `<html><head><title>Billing</title></head><body><a href="/billing/invoices">Invoices</a></body></html>`,
  "/billing/invoices": `<html><head><title>Invoices</title></head><body>None yet</body></html>`,
  "/reports": `<html><head><title>Reports</title></head><body><a href="/reports/weekly">Weekly</a></body></html>`,
  "/reports/weekly": `<html><head><title>Weekly</title></head><body>Nothing</body></html>`,
  "/team": `<html><head><title>Team</title></head><body><a href="/team/members">Members</a></body></html>`,
  "/team/members": `<html><head><title>Members</title></head><body>Nobody</body></html>`,
};

const HOME_SPEC = `import { expect, test } from "@playwright/test";
test("home nav", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("link", { name: "Billing" }).click();
  await page.getByRole("link", { name: "Reports" }).click();
  await page.getByRole("link", { name: "Team" }).click();
  await expect(page).toHaveURL("/team");
});
`;

const tab = { role: "tab", name: "Archive", mutating: false };

// Synthetic session path: like the base URL, it must reach no file and no log line.
const SESSION = "/tmp/sentinel-explore-run-5c3a/state.json";

const spec = (route: string, ...body: string[]): string =>
  [
    'import { expect, test } from "@playwright/test";',
    "test.use({ storageState: process.env.APP_STORAGE_STATE });",
    `test("flow ${route}", async ({ page }) => {`,
    `  await page.goto("${route}");`,
    ...body.map((b) => `  ${b}`),
    "});",
  ].join("\n");

const good = (route: string, link: string, to: string): string =>
  spec(route, `await page.getByRole("link", { name: "${link}" }).click();`, `await expect(page).toHaveURL("${to}");`);

const REPLIES: Record<string, string> = {
  "/billing": good("/billing", "Invoices", "/billing/invoices"),
  // Asserts only the title, so no repair round can save it: the stub repeats it.
  "/reports": spec("/reports", 'await expect(page).toHaveTitle("Reports");'),
  "/team": good("/team", "Members", "/team/members"),
};

/** One scripted reply per flow, read off the target line of the prompt; repairs repeat the flow's reply. */
function stubGenerator(tokensPerCall = 0, onCall?: (route: string) => void) {
  let tokens = 0;
  let route = "";
  return {
    calls: [] as string[],
    async continueChat(history: unknown[], message: string) {
      if (history.length === 0) route = /Target flow: (\S+?)[ .]/.exec(message)?.[1] ?? "";
      this.calls.push(route);
      onCall?.(route);
      tokens += tokensPerCall;
      return `\`\`\`ts\n${REPLIES[route] ?? ""}\n\`\`\``;
    },
    usage: () => ({ input: tokens, output: 0, cacheRead: 0, cacheWrite: 0 }),
  };
}

/** Passes unless the main action was commented out, as a real target would. */
const honest: ExecFn = async (cmd, opts) => {
  const text = readFileSync(join(opts.cwd ?? "", cmd.at(-1) ?? ""), "utf8");
  const failed: ExecResult = { exitCode: 1, stdout: "", stderr: "Error: expect(page).toHaveURL failed", durationMs: 1 };
  return text.includes(REMOVED_MARKER) ? failed : { exitCode: 0, stdout: "1 passed", stderr: "", durationMs: 1 };
};

/** The real watch on a source the test fires, so no real signal is sent. */
function fakeAbort(): AbortWatch & { fire(): void } {
  let handler: ((signal: NodeJS.Signals) => void) | undefined;
  const watch = watchForAbort({ on: (_signal, h) => (handler = h), off: () => undefined });
  return { ...watch, fire: () => handler?.("SIGINT") };
}

function captureLog(): { log: Logger; text: () => string } {
  let out = "";
  const log = pino({ level: "trace" }, { write: (s: string) => void (out += s) }) as unknown as Logger;
  return { log, text: () => out };
}

let server: Server;
let base = "";

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname.replace(/(.)\/$/, "$1");
    const body = PAGES[path];
    res.writeHead(body ? 200 : 404, { "content-type": "text/html" });
    res.end(body ?? "<html><title>Not found</title></html>");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

afterAll(async () => {
  await new Promise<void>((done) => server.close(() => done()));
});

/** A checkout with one existing e2e spec and an explore block, k = 2 so runs stay short. */
function workspace(extra: string[] = []): { config: Config; repo: RepoConfig; root: string } {
  const root = mkdtempSync(join(tmpdir(), "covergen-explore-run-"));
  mkdirSync(join(root, "web", "e2e"), { recursive: true });
  writeFileSync(join(root, "web", "e2e", "home.spec.ts"), HOME_SPEC, "utf8");
  const yaml = [
    "repos:",
    "  - name: web",
    "    root: ./web",
    "    runner: vitest",
    '    sources: ["src/**/*.ts"]',
    "    explore:",
    "      base_url_env: APP_BASE_URL",
    "      storage_state_env: APP_STORAGE_STATE",
    "      k: 2",
    "      max_pages: 10",
    ...extra.map((l) => `      ${l}`),
  ].join("\n");
  writeFileSync(join(root, "covergen.yaml"), `${yaml}\n`, "utf8");
  const config = loadConfig(join(root, "covergen.yaml"));
  return { config, repo: config.repos[0] as RepoConfig, root };
}

function runArgs(config: Config, repo: RepoConfig, extra: Partial<ExploreRunArgs> = {}): ExploreRunArgs {
  return {
    config,
    repo,
    log: captureLog().log,
    maxSpecs: 3,
    reader: staticReader(),
    generator: stubGenerator(),
    exec: honest,
    abort: fakeAbort(),
    env: { APP_BASE_URL: base, APP_STORAGE_STATE: SESSION },
    idiomPack: "",
    ...extra,
  };
}

describe("runExplore", () => {
  it("writes the accepted specs, rejects the rest by verdict, and leaves a finished journal", async () => {
    const { config, repo } = workspace();
    const summary = await runExplore(runArgs(config, repo));

    expect(summary.verdicts.map((v) => [v.route, v.status])).toEqual([
      ["/billing", "accepted"],
      ["/reports", "no_assertion"],
      ["/team", "accepted"],
    ]);
    expect(summary.written).toEqual(["e2e/covergen/billing.spec.ts", "e2e/covergen/team.spec.ts"]);
    expect(readFileSync(join(repo.cwd, "e2e/covergen/billing.spec.ts"), "utf8")).toBe(REPLIES["/billing"]);
    expect(existsSync(join(repo.cwd, "e2e/covergen/reports.spec.ts"))).toBe(false);

    const journal = await readJournal(summary.journal);
    expect(journal).toMatchObject({ kind: "explore", status: "finished", version: 1 });
    expect(journal.rejected).toEqual([{ route: "/reports", verdict: "no_assertion", line: expect.any(Number) }]);
    expect(journal.accepted[0]?.flow).toMatchObject({ route: "/billing", passes: 2, actionRemoval: { verb: "click", line: 5 } });
    expect(journal.flowMap?.map((f) => f.route)).toContain("/billing/invoices");
    expect(exploreOutput(summary)).toContain(`covergen pr --from ${summary.journal}`);
    expect(exploreExitCode(summary)).toBe(EXIT_OK);
  });

  it("prints the same flow report the dry run prints for the same crawl", async () => {
    const { config, repo } = workspace();
    const explore = repo.explore as NonNullable<RepoConfig["explore"]>;
    const pages = await crawl(staticReader(), { baseUrl: base, maxPages: 10, ignore: explore.ignorePatterns, seeds: [] });
    const flows = buildFlows(pages, base, indexSpecs(await loadSpecs(repo.cwd, explore.specGlob), base), explore.allowMutations);
    const dry = renderReport(flows, { baseUrl: base, pages: pages.length, maxPages: 10, session: sessionMode(undefined, true) });
    // Read before the run, which writes a spec that changes the next crawl's coverage.
    const summary = await runExplore(runArgs(config, repo, { maxSpecs: 1 }));
    expect(summary.report).toBe(dry);
    expect(summary.verdicts).toHaveLength(1);
  });

  it("clicks when max_clicks is set, and puts the page it found in the report and the journal", async () => {
    const { config, repo } = workspace(["max_clicks: 3"]);
    const inner = staticReader();
    const reader: PageReader = {
      ...inner,
      async read(url) {
        const page = await inner.read(url);
        return new URL(url).pathname === "/" ? { ...page, elements: [...page.elements, tab], visible: [tab] } : page;
      },
      click: async () => ({ page: { url: `${base}archive`, title: "Archive", links: [], elements: [], visible: [] }, blocked: 2, sent: [2] }),
    };
    const summary = await runExplore(runArgs(config, repo, { reader, maxSpecs: 0 }));
    expect(summary.report).toContain('/archive: tab "Archive" on /, cannot be opened directly\n');
    expect(summary.report).toContain("clicks: 1 tried, 1 page found, 2 requests blocked, 0 controls skipped as mutating\n");
    expect((await readJournal(summary.journal)).flowMap?.find((f) => f.route === "/archive")?.reasons).toEqual(["click-only"]);
    // The argument wins over the config, so --max-clicks 0 turns it off.
    expect((await runExplore(runArgs(config, repo, { reader, maxSpecs: 0, maxClicks: 0 }))).report).not.toContain("clicks:");
  });

  it("never writes over an existing file: a taken path moves aside, and one that appears mid-gate is refused", async () => {
    const { config, repo } = workspace();
    mkdirSync(join(repo.cwd, "e2e", "covergen"), { recursive: true });
    writeFileSync(join(repo.cwd, "e2e/covergen/billing.spec.ts"), "// written by hand\n", "utf8");
    const late = join(repo.cwd, "e2e/covergen/team.spec.ts");
    const generator = stubGenerator(0, (route) => {
      if (route === "/team" && !existsSync(late)) writeFileSync(late, "// appeared during the run\n", "utf8");
    });
    const summary = await runExplore(runArgs(config, repo, { generator }));

    expect(readFileSync(join(repo.cwd, "e2e/covergen/billing.spec.ts"), "utf8")).toBe("// written by hand\n");
    expect(summary.written).toEqual(["e2e/covergen/billing-2.spec.ts"]);
    expect(summary.verdicts.find((v) => v.route === "/team")?.status).toBe(SPEC_EXISTS);
    expect(readFileSync(late, "utf8")).toBe("// appeared during the run\n");
    const journal = await readJournal(summary.journal);
    expect(journal.rejected?.map((r) => r.verdict)).toEqual(["no_assertion", SPEC_EXISTS]);
  });

  it("stops between flows at the token ceiling, keeping what it wrote", async () => {
    const { config, repo } = workspace();
    const limits = createLimits({ maxTokens: 1 });
    const summary = await runExplore(runArgs(config, repo, { generator: stubGenerator(5), limits }));

    expect(summary.verdicts.map((v) => v.route)).toEqual(["/billing"]);
    expect(summary.limitHit).toBe("tokens");
    expect(limits.hit).toBe("tokens");
    expect(existsSync(join(repo.cwd, "e2e/covergen/billing.spec.ts"))).toBe(true);
    const journal = await readJournal(summary.journal);
    expect(journal).toMatchObject({ status: "finished", reason: "stopped at the tokens ceiling", tokens: 5 });
    expect(exploreOutput(summary)).toMatch(/token ceiling was reached/);
  });

  it("on a signal marks the journal aborted, keeps the written specs and prints the resume note", async () => {
    const { config, repo } = workspace();
    const abort = fakeAbort();
    const exec: ExecFn = async (cmd, opts) => {
      if (!cmd.at(-1)?.includes("billing")) abort.fire();
      return honest(cmd, opts);
    };
    const summary = await runExplore(runArgs(config, repo, { abort, exec }));

    expect(summary.aborted).toBe("SIGINT");
    expect(summary.written).toEqual(["e2e/covergen/billing.spec.ts"]);
    // The second flow was turned down before any run. The one at the gate has no verdict.
    expect(summary.verdicts).toHaveLength(2);
    expect(existsSync(join(repo.cwd, "e2e/covergen/billing.spec.ts"))).toBe(true);
    expect(await readJournal(summary.journal)).toMatchObject({ status: "aborted", reason: "SIGINT" });
    const out = exploreOutput(summary);
    expect(out).toContain("Aborted on SIGINT. 1 accepted test is on disk, not rolled back.");
    expect(out).toContain(`covergen pr --from ${summary.journal}`);
    expect(exploreExitCode(summary)).toBe(EXIT_ABORTED);
  });

  it("asks for no repair after a signal during a flow's first call, and gives that flow no verdict", async () => {
    const { config, repo } = workspace();
    const abort = fakeAbort();
    // No run is needed to turn the reports reply down, so only the signal can stop the repair.
    const generator = stubGenerator(0, (route) => route === "/reports" && !abort.aborted() && abort.fire());
    const summary = await runExplore(runArgs(config, repo, { abort, generator }));
    expect(generator.calls).toEqual(["/billing", "/reports"]);
    expect(summary.verdicts.map((v) => v.route)).toEqual(["/billing"]);
    expect((await readJournal(summary.journal)).rejected).toEqual([]);
  });

  it("gives no verdict on a flow whose model call the signal broke", async () => {
    const { config, repo } = workspace();
    const abort = fakeAbort();
    const generator = stubGenerator(0, () => {
      abort.fire();
      throw new Error("the model process is gone");
    });
    const summary = await runExplore(runArgs(config, repo, { abort, generator }));
    expect(summary).toMatchObject({ aborted: "SIGINT", verdicts: [] });
  });

  it("keeps the base URL and the session path out of the journal, the PR body, the specs and the log", async () => {
    const { config, repo } = workspace();
    const { log, text } = captureLog();
    const summary = await runExplore(runArgs(config, repo, { log }));
    const journal = await readJournal(summary.journal);
    const host = new URL(base).host;
    const artifacts = [
      readFileSync(summary.journal, "utf8"),
      exploreBody(journal),
      ...summary.written.map((p) => readFileSync(join(repo.cwd, p), "utf8")),
      text(),
    ];
    expect(text()).toContain("explore verdict");
    for (const a of artifacts) {
      expect(a).not.toContain(host);
      expect(a).not.toContain(SESSION);
      expect(a).not.toContain("sentinel-explore-run");
    }
  });

  it("feeds a journal that pr --from turns into the explore body", async () => {
    const { config, repo } = workspace();
    const summary = await runExplore(runArgs(config, repo));
    const journal = await readJournal(summary.journal);
    const seen: { body: string; files: string[] }[] = [];
    await openPrFromJournal({
      config,
      repo,
      journal,
      log: captureLog().log,
      openPr: (async (a: { body: string; files: string[] }) => {
        seen.push(a);
        return ["https://github.com/example/repo/pull/1"];
      }) as never,
    });
    expect(seen[0]?.files).toEqual(summary.written);
    const body = seen[0]?.body ?? "";
    expect(body).toContain("| `e2e/covergen/billing.spec.ts` | `/billing` | 2 of 2 | `click` on line 5 |");
    expect(body).toContain("| `/reports` | `no_assertion`");
    expect(body).toMatch(/\| `\/team` \| [\d.]+ \| [^|]* \| no \| yes \|/);
  });
});

describe("explore command", () => {
  const run = (extra: Partial<ExploreRunArgs>) => (a: ExploreRunArgs) =>
    runExplore({ ...a, reader: staticReader(), generator: stubGenerator(), exec: honest, abort: fakeAbort(), env: { APP_BASE_URL: base, APP_STORAGE_STATE: SESSION }, idiomPack: "", ...extra });

  it("exits OK with a spec accepted, NONE_ACCEPTED with none, and ERROR on a failed session check", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = { out: (t: string) => void out.push(t), err: (t: string) => void err.push(t), log: captureLog().log };

    const a = workspace();
    expect(await exploreCommand({ ...a, ...io, limit: "1", run: run({}) })).toBe(EXIT_OK);
    expect(out.join("")).toContain("explore: /billing accepted, wrote e2e/covergen/billing.spec.ts");

    const b = workspace(["max_specs: 1"]);
    const failing = run({ exec: async () => ({ exitCode: 1, stdout: "", stderr: "Error: expect failed", durationMs: 1 }) });
    expect(await exploreCommand({ ...b, ...io, run: failing })).toBe(EXIT_NONE_ACCEPTED);
    expect(out.join("")).toContain("explore: /billing test_failed");

    const c = workspace(["logged_in: { role: button, name: Account menu }"]);
    expect(await exploreCommand({ ...c, ...io, run: run({}) })).toBe(EXIT_ERROR);
    expect(err.join("")).toMatch(/session check failed/);
  });

  it("takes max_clicks from the config, lets --max-clicks override it, and refuses more than 200", async () => {
    const { config, repo } = workspace(["max_clicks: 7"]);
    const log = captureLog().log;
    const seen: (number | undefined)[] = [];
    const stop = async (a: ExploreRunArgs): Promise<never> => {
      seen.push(a.maxClicks);
      throw new Error("stop here");
    };
    await expect(exploreCommand({ config, repo, log, run: stop })).rejects.toThrow("stop here");
    await expect(exploreCommand({ config, repo, log, maxClicks: "0", run: stop })).rejects.toThrow("stop here");
    expect(seen).toEqual([7, 0]);
    await expect(exploreCommand({ config, repo, log, maxClicks: "201", run: stop })).rejects.toThrow(/at most 200/);
    await expect(exploreCommand({ config, repo, log, maxClicks: "-1", run: stop })).rejects.toThrow(/--max-clicks/);
  });

  it("refuses a --limit above 20 or below 1", async () => {
    const { config, repo } = workspace();
    const log = captureLog().log;
    await expect(exploreCommand({ config, repo, log, limit: "21", run: run({}) })).rejects.toThrow(/between 1 and 20/);
    await expect(exploreCommand({ config, repo, log, limit: "0", run: run({}) })).rejects.toThrow(/between 1 and 20/);
  });

  it("has --dry-run as an optional flag and a --limit option", () => {
    const explore = buildProgram().commands.find((c) => c.name() === "explore");
    const dry = explore?.options.find((o) => o.long === "--dry-run");
    expect(dry?.mandatory).toBe(false);
    expect(explore?.options.some((o) => o.long === "--limit")).toBe(true);
  });
});
