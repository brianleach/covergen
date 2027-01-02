/**
 * Where a spec's text goes when it was saved with a test being tried in it and
 * that test cannot be told apart from the rest: into a file beside the run's
 * journal, so the spec can go back to what it held and nothing is lost.
 */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import type { Logger } from "./logger.js";

/** One text put aside. */
export interface Aside {
  /** Spec path relative to repo.cwd. */
  spec: string;
  /** The file it is in now. */
  path: string;
}

export interface Asides {
  list: Aside[];
  has(spec: string): boolean;
  /** What a Guarded spec's `aside` calls. Synchronous, since a signal handler can be the caller. */
  keeperOf(spec: string): (content: Buffer) => void;
}

export function asidesOf(journal: string, log: Logger): Asides {
  const list: Aside[] = [];
  return {
    list,
    has: (spec) => list.some((a) => a.spec === spec),
    keeperOf: (spec) => (content) => {
      // Not a name a test runner takes for a test file.
      const at = (n: number): string => `${journal.replace(/\.json$/, "")}.${n}.${basename(spec)}.saved`;
      let n = 1;
      while (existsSync(at(n))) n += 1;
      mkdirSync(dirname(journal), { recursive: true });
      writeFileSync(at(n), content);
      list.push({ spec, path: at(n) });
      log.warn({ spec, saved: at(n) }, "the spec was saved while a test was being tried in it, so that version was put aside and the spec is as it was before the test");
    },
  };
}

/** One line per text put aside, for a run's output. */
export const asideLines = (asides: readonly Aside[] = []): string[] =>
  asides.map(({ spec, path }) => `${spec} was saved while a test was being tried in it. It is back as it was before that test, and the saved version is in ${path}`);
