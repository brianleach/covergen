/**
 * The explore demo: the whole loop against a real browser, with no model.
 *
 *   npm run demo:explore
 *
 * Copies fixtures/explore-app to a temp directory (the checkout is never
 * written), starts the sample app, writes a storage state carrying its
 * synthetic session cookie outside the copy, and runs `runExplore` with the
 * replay generator and the fixture's own `npx playwright test`, clicking a few
 * harmless controls to find the page no link reaches and the button only a tab
 * shows. Prints the flow
 * map, one verdict line per flow, the specs written and the PR body preview,
 * and exits 1 when any expected verdict is missing.
 */

import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import pino from "pino";
import { startApp, SESSION_COOKIE, SESSION_VALUE, type Writer } from "../fixtures/explore-app/app.js";
import { replayGenerator, type ReplayCall } from "../fixtures/explore-app/replay.js";
import { watchForAbort } from "../src/abort.js";
import { findRepo, loadConfig } from "../src/config.js";
import { runExplore, verdictLine, type ExploreSummary, type FlowVerdict } from "../src/explore-run.js";
import { exploreBody, readJournal } from "../src/journal.js";
import type { ExploreOptions } from "../src/types.js";

const CHECKOUT = resolve(import.meta.dirname, "..");

/** Each flow of the sample app and the verdict the replayed specs earn. */
export const EXPECTED: Readonly<Record<string, string>> = {
  "/": "action_removable",
  "/notes/new": "accepted",
  "/notes/:id": "mutation_not_allowed",
  "/settings": "accepted",
  "/settings/profile": "credential_in_spec",
  "/archive": "off_site",
  "/activity": "accepted",
  "/reminders": "accepted",
};

/** Enough to open the Account menu and its one item, then to try the reminders' tabs and the button the second one shows. */
const MAX_CLICKS = 5;

export interface DemoRun {
  summary: ExploreSummary;
  /** The temp copy of the fixture: the target repo's cwd. */
  copy: string;
  baseUrl: string;
  storageStatePath: string;
  body: string;
  journalText: string;
  logs: string[];
  calls: ReplayCall[];
  /** Requests the app got during the crawl that were not a GET or a HEAD. */
  crawlWrites: string[];
  /** The same over the whole run, the gate's passes included. */
  writes: string[];
  /** The variables the explore block names, set to this run's values. */
  env: Record<string, string>;
}

/** Expected verdicts the run did not produce, as `route: wanted`. */
export function missingVerdicts(verdicts: readonly FlowVerdict[]): string[] {
  return Object.entries(EXPECTED)
    .filter(([route, want]) => !verdicts.some((v) => v.route === route && v.status === want))
    .map(([route, want]) => `${route}: ${want}`);
}

/** The gate's verdict on each round for one route, read from the run's debug log lines. */
export function gateTrail(logs: readonly string[], route: string): string[] {
  return logs
    .map((line) => JSON.parse(line) as { route?: string; msg?: string })
    .filter((l) => l.route === route && l.msg?.startsWith("explore gate: "))
    .map((l) => (l.msg ?? "").slice("explore gate: ".length).split(" ")[0] ?? "");
}

export interface DemoOptions {
  maxClicks?: number;
  maxSpecs?: number;
  /** A control whose click sends writes too. */
  writer?: Writer;
  /** Changes to the fixture's explore: block. */
  explore?: Partial<ExploreOptions>;
}

/** Run the demo, hand the result to `inspect` while the app is still up, then remove everything. */
export async function runDemo<T>(inspect: (run: DemoRun) => Promise<T>, opts: DemoOptions = {}): Promise<T> {
  const config = loadConfig(join(CHECKOUT, "fixtures", "covergen.fixtures.yaml"));
  const fixture = findRepo(config, "explore-app");
  const root = await mkdtemp(join(tmpdir(), "covergen-explore-demo-"));
  const copy = join(root, "explore-app");
  const app = await startApp({ writer: opts.writer });
  try {
    await cp(join(CHECKOUT, "fixtures", "explore-app"), copy, { recursive: true });
    // The copy resolves @playwright/test from this checkout, as every fixture does.
    await symlink(join(CHECKOUT, "node_modules"), join(copy, "node_modules"), "dir");
    const storageStatePath = join(root, "session", "state.json");
    await mkdir(join(root, "session"));
    const cookie = { name: SESSION_COOKIE, value: SESSION_VALUE, domain: "127.0.0.1", path: "/", expires: -1, httpOnly: true, secure: false, sameSite: "Lax" };
    await writeFile(storageStatePath, JSON.stringify({ cookies: [cookie], origins: [] }));
    if (!fixture.explore) throw new Error("the explore-app fixture has no explore: block");
    const explore = { ...fixture.explore, ...opts.explore };
    const env = { [explore.baseUrlEnv]: app.url, [explore.storageStateEnv]: storageStatePath };

    const logs: string[] = [];
    const log = pino({ level: "debug" }, { write: (line: string) => void logs.push(line) });
    const generator = replayGenerator();
    // The crawl is over when the first prompt is asked; the specs' own writes come after.
    let crawlWrites: string[] | undefined;
    const summary = await runExplore({
      config,
      repo: { ...fixture, root, cwd: copy, explore },
      log,
      maxSpecs: opts.maxSpecs ?? Object.keys(EXPECTED).length,
      maxClicks: opts.maxClicks ?? MAX_CLICKS,
      generator: {
        continueChat(history, message) {
          crawlWrites ??= [...app.writes];
          return generator.continueChat(history, message);
        },
      },
      env,
      abort: watchForAbort({ on: () => undefined, off: () => undefined }),
    });
    const journalText = await readFile(summary.journal, "utf8");
    const body = exploreBody(await readJournal(summary.journal));
    return await inspect({ summary, copy, baseUrl: app.url, storageStatePath, body, journalText, logs, calls: generator.calls, crawlWrites: crawlWrites ?? [...app.writes], writes: [...app.writes], env });
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const missing = await runDemo(async (run) => {
    console.log(run.summary.report);
    for (const v of run.summary.verdicts) console.log(`${verdictLine(v)}  [gate, round by round: ${gateTrail(run.logs, v.route).join(", ")}]`);
    console.log(`\nspecs written (in the temp copy): ${run.summary.written.join(", ") || "none"}`);
    console.log(`\n--- PR body preview ---\n\n${run.body}\n`);
    return missingVerdicts(run.summary.verdicts);
  });
  if (missing.length > 0) {
    console.error(`explore demo: missing expected verdicts: ${missing.join("; ")}`);
    process.exitCode = 1;
  } else {
    console.log("explore demo: every expected verdict was produced");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err: unknown) => {
    console.error(`explore demo failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
