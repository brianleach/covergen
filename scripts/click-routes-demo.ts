/**
 * The click demo: the explore dry run over a small invented app whose router
 * changes the address from a click, first with clicks off, then on. No model.
 *
 *   npx tsx scripts/click-routes-demo.ts
 *
 * The home page has no link at all: a tab, a menu with one item, and a "Share
 * board" button whose script sends a POST and a beacon. The server records every
 * request that is not a GET, which is the number the guard has to keep at zero.
 * Prints both reports and that count, and exits 1 naming anything missing.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runCommand } from "../src/runners/exec.js";

const CHECKOUT = resolve(import.meta.dirname, "..");

/** One script for every address, as a client-side router ships it. */
const APP = `<html><head><title>Boards</title></head><body><main></main><script>
  const pages = {
    "/": '<div role="tablist"><button role="tab" type="button">Reports</button></div>' +
      '<button type="button">Menu</button><div role="menu" hidden><button role="menuitem" type="button">Exports</button></div>' +
      '<button type="button">Share board</button>',
    "/reports": '<h1>Reports</h1><button type="button">Weekly summary</button>',
    "/exports": '<h1>Exports</h1><a href="/">Back to boards</a>',
  };
  const main = document.querySelector("main");
  const show = () => { main.innerHTML = pages[location.pathname] ?? "Not found"; };
  const go = (path) => { history.pushState({}, "", path); show(); };
  main.addEventListener("click", (event) => {
    const name = event.target.textContent;
    if (name === "Reports") go("/reports");
    if (name === "Exports") go("/exports");
    if (name === "Menu") document.querySelector("[role=menu]").hidden = false;
    if (name === "Share board") {
      fetch("/api/share", { method: "POST", body: "{}" }).catch(() => {});
      navigator.sendBeacon("/api/seen", "share");
    }
  });
  show();
</script></body></html>`;

/** Lines the report with clicks on has to hold. */
export const EXPECTED_ON = [
  "3 routes crawled",
  '/reports: tab "Reports" on /\n',
  '/exports: button "Menu", then menuitem "Exports" on /, cannot be opened directly\n',
  "2 pages found, 2 requests blocked",
] as const;

export interface ClickRoutesRun {
  off: string;
  on: string;
  /** Every request the server got that was not a GET or a HEAD, method and path. */
  writes: string[];
}

/** Serve the app on loopback and run `explore --dry-run` over it twice, as a user would. */
export async function runDemo(): Promise<ClickRoutesRun> {
  const writes: string[] = [];
  const server = createServer((req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") writes.push(`${req.method} ${req.url}`);
    // The server knows two of the three addresses, so /exports exists only after a click.
    res.writeHead(req.url === "/" || req.url === "/reports" ? 200 : 404, { "content-type": "text/html" });
    res.end(APP);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const dir = await mkdtemp(join(tmpdir(), "covergen-click-routes-"));
  try {
    const config = join(dir, "covergen.yaml");
    await writeFile(config, 'repos:\n  - name: boards\n    root: .\n    runner: vitest\n    sources: ["src/**/*.ts"]\n    explore: {}\n', "utf8");
    const explore = async (maxClicks: string): Promise<string> => {
      const argv = [process.execPath, "--import", "tsx", join(CHECKOUT, "src", "cli.ts"), "--config", config];
      const res = await runCommand([...argv, "explore", "--repo", "boards", "--dry-run", "--max-clicks", maxClicks], {
        cwd: CHECKOUT,
        timeoutMs: 120_000,
        env: {
          COVERGEN_EXPLORE_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
          COVERGEN_EXPLORE_STORAGE_STATE: "",
        },
      });
      if (res.exitCode !== 0) throw new Error(`explore exited ${res.exitCode}\n${res.stdout}${res.stderr}`);
      return res.stdout;
    };
    return { off: await explore("0"), on: await explore("10"), writes };
  } finally {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    await rm(dir, { recursive: true, force: true });
  }
}

/** What the run should have shown and did not, one line each. */
export function missing(run: ClickRoutesRun): string[] {
  const out: string[] = [];
  if (!run.off.includes("1 route crawled")) out.push("clicks off: expected 1 page");
  if (run.off.includes("clicks:") || run.off.includes("click-only")) out.push("clicks off: the report mentions clicks");
  for (const line of EXPECTED_ON) if (!run.on.includes(line)) out.push(`clicks on: no ${JSON.stringify(line)}`);
  if (run.writes.length > 0) out.push(`the server got ${run.writes.join(", ")}`);
  return out;
}

async function main(): Promise<void> {
  const run = await runDemo();
  process.stdout.write(`--- max_clicks 0 ---\n${run.off}\n--- max_clicks 10 ---\n${run.on}\n`);
  process.stdout.write(`requests that could write: ${run.writes.length}\n`);
  const gaps = missing(run);
  for (const gap of gaps) process.stderr.write(`missing: ${gap}\n`);
  process.exitCode = gaps.length > 0 ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
