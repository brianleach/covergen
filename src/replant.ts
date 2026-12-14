/**
 * Plant the same bug again, by the id the audit recorded for it.
 *
 * Mutant ids are deterministic per file (`m<line>-<operator>`, see mutate.ts),
 * so an id qualified by its file (`path#m12-relational`) is enough to rebuild
 * the exact edit later, as long as the source has not moved underneath it. An
 * id that no longer reproduces is reported as moved, never guessed at: a later
 * judgment made against a different bug than the one the audit planted would
 * be a judgment about nothing.
 *
 * An id names only a line number and an operator, so on its own it cannot tell
 * an edited or shifted line that still offers the same operator from the line
 * the audit broke. The audit therefore records a fingerprint of the unmutated
 * line beside each id (`lineFingerprint`), and an id whose fingerprint is given
 * counts as found only when the current line at that number fingerprints the
 * same; any edit to that line, or a shift that puts other text there, reads as
 * moved. A report written before fingerprints were recorded carries none, and
 * its ids are matched on the line number and operator alone, as before, so an
 * edit that keeps the operator on that line still goes undetected for it.
 */

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { generateMutants, type Mutant } from "./mutate.js";
import type { RepoConfig } from "./types.js";

/** A mutant found again, with the file it belongs to and its qualified id. */
export interface ReplantedMutant {
  /** `path#<mutant id>`, the form the audit records. */
  id: string;
  /** Source path relative to repo.cwd. */
  path: string;
  mutant: Mutant;
}

export interface Replanted {
  /** Found again, in the order the ids were given. */
  mutants: ReplantedMutant[];
  /** Ids that no longer reproduce, or that are not of the `path#m<line>-<op>` form. */
  moved: string[];
}

/** A planted bug's id qualified by its file, so one id names one bug in one repo. */
export const qualifiedMutantId = (path: string, id: string): string => `${path}#${id}`;

/**
 * The fingerprint of one unmutated source line: the first 16 hex characters of
 * its sha256. Mutants are single-line, so this pins the exact text a bug edits.
 */
export const lineFingerprint = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);

/** Line `line` (1-based) of `source`, split the way mutate.ts splits it. */
const lineAt = (source: string, line: number): string | undefined => source.split("\n")[line - 1];

const ID = /^(.+)#(m(\d+)-[a-z-]+)$/;

/** The file, the bare mutant id and the line of one qualified id, or undefined when it is malformed. */
export function parseMutantId(id: string): { path: string; mutant: string; line: number } | undefined {
  const m = ID.exec(id);
  if (!m) return undefined;
  return { path: m[1] as string, mutant: m[2] as string, line: Number(m[3]) };
}

/**
 * The mutants these ids name, regenerated from the current source of each file.
 * `lines` maps an id to the fingerprint of the line the audit planted it on; an
 * id with one is found only when the current line still fingerprints the same,
 * and an id without one is matched on its line number and operator alone.
 * Pure apart from reading those files.
 */
export async function mutantsById(repo: Pick<RepoConfig, "cwd" | "language">, ids: readonly string[], lines?: Readonly<Record<string, string>>): Promise<Replanted> {
  const byPath = new Map<string, { mutant: string; line: number }[]>();
  for (const id of ids) {
    const parsed = parseMutantId(id);
    if (parsed) byPath.set(parsed.path, [...(byPath.get(parsed.path) ?? []), parsed]);
  }

  const found = new Map<string, ReplantedMutant>();
  for (const [path, wanted] of byPath) {
    const source = await readFile(join(repo.cwd, path), "utf8").catch(() => undefined);
    if (source === undefined) continue;
    // No cap beyond what these lines can produce: every operator yields at most
    // one mutant per line, so this never truncates the set an id was drawn from.
    const all = generateMutants({ path, language: repo.language, source, lines: wanted.map((w) => w.line), max: Number.MAX_SAFE_INTEGER });
    for (const mutant of all) {
      const id = qualifiedMutantId(path, mutant.id);
      const want = lines?.[id];
      if (want !== undefined && lineFingerprint(lineAt(source, mutant.line) ?? "") !== want) continue;
      found.set(id, { id, path, mutant });
    }
  }

  // A malformed id is never in `found`, so it lands in `moved` with the rest, in the order given.
  const mutants: ReplantedMutant[] = [];
  const moved: string[] = [];
  for (const id of ids) {
    const hit = found.get(id);
    if (hit) mutants.push(hit);
    else moved.push(id);
  }
  return { mutants, moved };
}
