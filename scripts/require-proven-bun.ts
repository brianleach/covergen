/**
 * Release guard: fail before publishing when the bun on PATH is missing or older
 * than the one this repo's line coverage is proven on. bun 1.3.7 reports lines
 * a test never ran as covered, so the fixture tests skip there and a publish
 * would go out without the bun coverage paths being checked.
 */

import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { unprovenBun } from "../src/runners/bun.js";

/** Why `version` cannot be published with, or undefined when it can. */
export function requireProvenBun(version: string | undefined): string | undefined {
  if (version === undefined) return "bun is not on PATH; install bun 1.4.5 or newer before publishing";
  return unprovenBun(version);
}

function main(): void {
  const res = spawnSync("bun", ["--version"], { encoding: "utf8" });
  const why = requireProvenBun(res.status === 0 ? (res.stdout ?? "") : undefined);
  if (why !== undefined) {
    console.error(why);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
