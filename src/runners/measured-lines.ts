/**
 * One list of lines for a script file, whoever measured it. Node and bun report only
 * the files a test loaded, and count lines their own way: Node every line, bun the
 * imports too. A file no test loads has to be counted from its text instead. Cutting
 * every record down to the lines that hold code keeps the two counts from disagreeing,
 * so a first test is never credited with an import line the baseline did not list.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { listSources } from "../git.js";
import { normalizePath } from "../lcov.js";
import type { RepoConfig } from "../types.js";
import { codeLines, uncalledLines, type LcovFunction } from "./code-lines.js";

/** The text of one cwd-relative source, or undefined when it cannot be read. */
function sourceOf(cwd: string, relPath: string): string | undefined {
  try {
    return readFileSync(join(cwd, relPath), "utf8");
  } catch {
    return undefined;
  }
}

/**
 * The functions of one lcov record. Names repeat, so the two lists are paired by
 * order, and none are returned when they differ in length. bun writes neither list, and
 * needs no help: it already has 0 on a function nobody called. Node writes the line as
 * `undefined` for a class initializer it cannot place: that one still holds its place
 * in the order, with a line no function has.
 */
function functionsOf(record: string): LcovFunction[] {
  const heads = [...record.matchAll(/^FN:(\w+),(.*)$/gm)];
  const counts = [...record.matchAll(/^FNDA:(\d+),/gm)];
  if (heads.length !== counts.length) return [];
  return heads.map((head, i) => ({ line: Number(head[1]), name: head[2]!, calls: Number(counts[i]![1]) }));
}

/**
 * Set the lines inside functions nobody called to 0, then drop every `DA` entry for a
 * line that holds no code, and the `LF` and `LH` totals, which would no longer match.
 * A record whose source cannot be read stays as the runner wrote it.
 */
export function correctLines(lcovPath: string, cwd: string): void {
  const records = readFileSync(lcovPath, "utf8").split(/(?<=^end_of_record\r?\n)/m).map((record) => {
    const path = /^SF:(.*)$/m.exec(record)?.[1];
    const source = path === undefined ? undefined : sourceOf(cwd, normalizePath(path, { cwd }));
    if (source === undefined) return record;
    const code = codeLines(source);
    const uncalled = uncalledLines(source, functionsOf(record));
    return record.split("\n").flatMap((line) => {
      if (/^L[FH]:/.test(line)) return [];
      if (!line.startsWith("DA:")) return [line];
      const at = Number.parseInt(line.slice(3), 10);
      if (!code.has(at)) return [];
      return [uncalled.has(at) ? `DA:${at},0` : line];
    }).join("\n");
  });
  writeFileSync(lcovPath, records.join(""));
}

const SCRIPT = /\.[cm]?[jt]sx?$/;
const DECLARATIONS = /\.d\.[cm]?ts$/;

/**
 * Append a record at 0% for each file `repo.sources` matches that the runner did not
 * report and `skip` does not turn down. Files are read as text and never imported:
 * loading one could start a server or write data.
 */
export async function addUnloadedFiles(lcovPath: string, repo: RepoConfig, skip: (path: string) => boolean): Promise<void> {
  const text = readFileSync(lcovPath, "utf8");
  const reported = new Set([...text.matchAll(/^SF:(.*)$/gm)].map((m) => normalizePath(m[1]!, { cwd: repo.cwd })));
  const records: string[] = [];
  for (const path of await listSources(repo)) {
    if (reported.has(path) || skip(path) || !SCRIPT.test(path) || DECLARATIONS.test(path)) continue;
    const source = sourceOf(repo.cwd, path);
    if (source !== undefined) records.push(["TN:", `SF:${path}`, ...[...codeLines(source)].map((line) => `DA:${line},0`), "end_of_record\n"].join("\n"));
  }
  writeFileSync(lcovPath, text + records.join(""));
}
