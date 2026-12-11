/**
 * The per-run journal at `<state dir>/runs/<id>.json`.
 *
 * state.json describes runs that are over. The journal describes the run that is
 * still going: every spec it has accepted and written, and what it has spent so
 * far, rewritten after each gate decision. A run killed halfway leaves its
 * accepted specs in the working tree and this file naming them, which is what a
 * later command, or a person, needs to finish what the run started.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Flow } from "./explore.js";
import { exploreRuleIds } from "./explore-rules.js";
import { normalizedHash } from "./normalized-hash.js";
import { writeJsonAtomic } from "./state.js";

export const JOURNAL_VERSION = 1;

/**
 * running: still gating. aborted: a signal stopped it, and the accepted specs
 * stayed on disk. reverted: the accepted specs failed together and every one of
 * them was rolled back. finished: the loop ended and the output verified.
 */
export type JournalStatus = "running" | "aborted" | "reverted" | "finished";

export interface JournalEntry {
  /** Spec path relative to repo.cwd, which is what the PR step commits. */
  spec: string;
  hash: string;
  /**
   * The whole spec file as this test left it, hashed the way candidates are. A
   * second test accepted into the same file records its own, so the last entry
   * naming a spec is the one that describes the file on disk. Absent on a
   * journal written before this field existed, which only means the file cannot
   * be checked for drift.
   */
  specHash?: string;
  /** Source file the test was generated for, relative to repo.cwd. */
  source: string;
  symbol?: string;
  /** How many previously uncovered lines this test brought in. Always 0 for an end to end spec. */
  newlyCovered: number;
  /** Set on an explore run's spec: the flow it was written for and what the gate proved. */
  flow?: FlowEntry;
}

/** The gate's evidence for one accepted end to end spec. */
export interface FlowEntry {
  route: string;
  value: number;
  reasons: string[];
  /** Runs in a row it passed, which is the gate's k. */
  passes: number;
  /** The main action whose removal made it fail. */
  actionRemoval: { line: number; verb: string };
}

/** One crawled route in an explore journal's flow map. Routes only, never URLs. */
export interface FlowMapEntry {
  route: string;
  value: number;
  reasons: string[];
  /** Covered by an existing spec before this run. */
  covered: boolean;
}

/** A flow the gate refused, by verdict name, with the rule's line when one fired. */
export interface RejectedFlow {
  route: string;
  verdict: string;
  line?: number;
}

/**
 * One case `audit --pr` cut, with the evidence that allowed the cut and the
 * span it came out of, which is what rebuilding the PR from a journal needs.
 */
export interface RemovalEntry {
  /** Spec path relative to repo.cwd. */
  spec: string;
  case: string;
  startLine: number;
  endLine: number;
  verdict: string;
  /** Planted bugs this case failed on, over the ones it was re-run against. Always 0 over P. */
  caught: number;
  planted: number;
  /** Lines nothing else covers. Always 0: a case with any is never cut. */
  uniqueLines: number;
  durationMs: number;
  /** Planted bugs run against this case alone just before the cut. All of them survived. */
  rechecked?: number;
  /**
   * Set when the suite after the cut covered every line it covered just before
   * it, measured as sets of lines on the current checkout, not as a count.
   */
  coverage?: "superset";
}

/**
 * One weak case `audit --fix` tried to rewrite, with the audit's evidence before
 * and the gate's after. `line` is where the case opened in the file as it stood
 * when the rewrite ran, which an earlier rewrite in the same file may have moved.
 */
export interface RewriteEntry {
  /** Spec path relative to repo.cwd. */
  spec: string;
  case: string;
  line: number;
  flagsBefore: string[];
  reasonBefore?: string;
  /** accepted, frozen, or the gate verdict that stopped it without repair. */
  status: string;
  attempts: number;
  caughtBefore: number;
  plantedBefore: number;
  caughtAfter?: number;
  plantedAfter?: number;
  survivorsAfter?: number;
  coveredBefore: number;
  coveredAfter?: number;
  /** Runs in a row the accepted rewrite passed alone, the gate's k. */
  passes?: number;
  reason?: string;
}

export interface RunJournal {
  version: number;
  id: string;
  /** Repo name from covergen.yaml, so a journal can find its way back to a config entry. */
  repo: string;
  startedAt: string;
  updatedAt: string;
  status: JournalStatus;
  /**
   * HEAD when the run started. The PR step cuts its branch from this commit, and
   * a run finished by hand has to know which commit its tests were proven on.
   */
  baseSha?: string;
  accepted: JournalEntry[];
  /** Cases `audit --pr` proposed for removal. Empty on a generation run. */
  removed?: RemovalEntry[];
  /** Why the run ended the way it did, when the status alone does not say it. */
  reason?: string;
  /** Total tokens charged so far, across generator and repairer. */
  tokens: number;
  /** Absent means unit, which is every journal written before explore had one. */
  kind?: "unit" | "explore" | "audit";
  /** Audit only: the JSON audit report the run decided from, under the state directory. */
  auditReport?: string;
  /** Audit only: every weak case the run decided, in the order it decided them. */
  rewritten?: RewriteEntry[];
  /**
   * Audit only: each spec the run changed, hashed as the run left it, or null
   * for a file the cut deleted. What `--resume` checks for drift.
   */
  specHashes?: Record<string, string | null>;
  /** Explore only: every route crawled, ranked, capped at max_pages. */
  flowMap?: FlowMapEntry[];
  /** Explore only: flows the gate refused, after repair. */
  rejected?: RejectedFlow[];
}

/** Sortable and unique enough that two runs on one repo never collide. */
export function journalId(now: Date = new Date(), rand: string = Math.random().toString(36).slice(2, 8)): string {
  return `${now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")}-${rand}`;
}

export function journalPath(stateDir: string, id: string): string {
  return join(stateDir, "runs", `${id}.json`);
}

export function newJournal(repo: string, id: string, now: Date = new Date()): RunJournal {
  const at = now.toISOString();
  return { version: JOURNAL_VERSION, id, repo, startedAt: at, updatedAt: at, status: "running", accepted: [], tokens: 0 };
}

/**
 * The flow map an explore journal records: route, value, reasons and coverage
 * for at most `cap` flows. Built from the route alone, never the crawled URL,
 * so the base URL value cannot reach the file.
 */
export function journalFlowMap(flows: readonly Flow[], cap: number): FlowMapEntry[] {
  return flows.slice(0, cap).map((f) => ({ route: f.route, value: f.value, reasons: [...f.reasons], covered: f.covered }));
}

export async function writeJournal(path: string, journal: RunJournal): Promise<string> {
  return writeJsonAtomic(path, { ...journal, updatedAt: new Date().toISOString() });
}

/** Reject anything that is not a journal outright, rather than half reading it. */
function asJournal(raw: unknown, path: string): RunJournal {
  const j = raw as Partial<RunJournal> | null;
  if (!j || typeof j !== "object" || typeof j.id !== "string" || typeof j.repo !== "string" || !Array.isArray(j.accepted)) {
    throw new Error(`${path} is not a covergen run journal.`);
  }
  if (j.version !== JOURNAL_VERSION) {
    throw new Error(`${path} is a version ${String(j.version)} journal and this covergen reads version ${JOURNAL_VERSION}.`);
  }
  return { ...j, tokens: j.tokens ?? 0, status: j.status ?? "running" } as RunJournal;
}

export async function readJournal(path: string): Promise<RunJournal> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new Error(`no run journal at ${path}. The run that wrote one names it in its abort message.`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`${path} is not readable JSON.`);
  }
  return asJournal(raw, path);
}

/**
 * The spec file as it sits in the checkout. Missing reads as undefined, never as
 * empty. Whitespace is collapsed first, the same normalization `hashCode` gives
 * a candidate, through the same helper, so a reformatted file is not reported
 * as a changed one.
 */
export async function specFileHash(cwd: string, spec: string): Promise<string | undefined> {
  const text = await readFile(join(cwd, spec), "utf8").catch(() => undefined);
  return text === undefined ? undefined : normalizedHash(text);
}

/**
 * Why each spec the journal named can no longer be trusted, empty when they all
 * can. Checked per file rather than per entry: two tests in one spec leave two
 * entries and only the later hash describes the file.
 */
export async function driftedSpecs(cwd: string, journal: RunJournal): Promise<string[]> {
  const latest = new Map<string, JournalEntry>();
  for (const entry of journal.accepted) latest.set(entry.spec, entry);
  const out: string[] = [];
  for (const [spec, entry] of latest) {
    const now = await specFileHash(cwd, spec);
    if (now === undefined) out.push(`${spec} is gone from the checkout`);
    else if (entry.specHash && now !== entry.specHash) out.push(`${spec} has changed since the run wrote it`);
  }
  return out;
}

/**
 * Why each spec an audit journal changed can no longer be trusted, empty when
 * they all can. A spec the run deleted has to still be gone.
 */
export async function driftedAuditSpecs(cwd: string, journal: RunJournal): Promise<string[]> {
  const out: string[] = [];
  for (const [spec, hash] of Object.entries(journal.specHashes ?? {})) {
    const now = await specFileHash(cwd, spec);
    if (hash === null) {
      if (now !== undefined) out.push(`${spec} is back in the checkout since the run deleted it`);
    } else if (now === undefined) out.push(`${spec} is gone from the checkout`);
    else if (now !== hash) out.push(`${spec} has changed since the run wrote it`);
  }
  return out;
}

/**
 * Specs whose latest journal entry carries no specHash, so the only thing that
 * can be checked about them is that the file still exists. Journals written
 * before the field existed have these.
 */
export function unhashedSpecs(journal: RunJournal): string[] {
  const latest = new Map<string, JournalEntry>();
  for (const entry of journal.accepted) latest.set(entry.spec, entry);
  return [...latest].filter(([, entry]) => !entry.specHash).map(([spec]) => spec);
}

export function journalTitle(journal: RunJournal): string {
  const n = journal.accepted.length;
  if (journal.kind === "explore") return `covergen explore: ${n} end to end ${n === 1 ? "spec" : "specs"} accepted in ${journal.repo}`;
  return `covergen: ${n} ${n === 1 ? "test" : "tests"} accepted in ${journal.repo}`;
}

/**
 * The PR body for a run finished by hand. Everything in it is what the run
 * recorded as it went, so no gate is re-run and no model is called to build it.
 */
export function journalBody(journal: RunJournal): string {
  const n = journal.accepted.length;
  const out = [
    `# ${journalTitle(journal)}`,
    "",
    `Opened from the run journal \`${journal.id}\`, a run that ended ${journal.status}${journal.reason ? `: ${journal.reason}` : "."}`,
    "",
    `${n} ${n === 1 ? "test" : "tests"} in the checkout, each accepted by the gate before the run ended, for ` +
      `${journal.tokens.toLocaleString("en-US")} tokens.`,
    "",
    "| Spec | Source | Symbol | Lines newly covered |",
    "| --- | --- | --- | --- |",
  ];
  for (const e of journal.accepted) {
    out.push(`| \`${e.spec}\` | \`${e.source}\` | ${e.symbol ? `\`${e.symbol}\`` : ""} | ${e.newlyCovered} |`);
  }
  out.push(
    "",
    "Nothing was regenerated for this PR. Every test here passed the gate during that run and the files are the ones it left behind, checked against the hashes it recorded. The run never reached the step that proves the accepted specs pass together, so run the suite once before merging.",
  );
  return out.join("\n");
}

const cell = (text: string): string => text.replaceAll("|", "\\|");

/**
 * The PR body for an explore run, from its journal alone: the flow map, each
 * spec written with the gate's pass^k and action-removal results, and the flows
 * the gate refused. Like journalBody, nothing is re-run to build it.
 */
export function exploreBody(journal: RunJournal): string {
  const specs = journal.accepted.filter((e) => e.flow);
  const written = new Set(specs.map((e) => e.flow?.route));
  const n = specs.length;
  const out = [
    `# ${journalTitle(journal)}`,
    "",
    `End to end specs covergen explore generated for flows no existing spec covered, each kept only after the gate ran it against the target. From the run journal \`${journal.id}\`, a run that ended ${journal.status}${journal.reason ? `: ${journal.reason}` : "."}`,
    "",
    `${n} ${n === 1 ? "spec" : "specs"} written, for ${journal.tokens.toLocaleString("en-US")} tokens.`,
    "",
    "## Flow map",
    "",
    "| Route | Value | Why | Covered before | Covered now |",
    "| --- | --- | --- | --- | --- |",
  ];
  for (const f of journal.flowMap ?? []) {
    const now = f.covered || written.has(f.route);
    out.push(`| \`${cell(f.route)}\` | ${f.value.toFixed(2)} | ${cell(f.reasons.join(", "))} | ${f.covered ? "yes" : "no"} | ${now ? "yes" : "no"} |`);
  }
  out.push("", "## Specs written", "");
  if (n === 0) out.push("None.");
  else {
    out.push("| Spec | Route | Passes | Removing this broke it |", "| --- | --- | --- | --- |");
    for (const e of specs) {
      const f = e.flow as FlowEntry;
      out.push(`| \`${e.spec}\` | \`${cell(f.route)}\` | ${f.passes} of ${f.passes} | \`${f.actionRemoval.verb}\` on line ${f.actionRemoval.line} |`);
    }
  }
  const rejected = journal.rejected ?? [];
  if (rejected.length > 0) {
    out.push("", "## Flows rejected", "", "| Route | Verdict |", "| --- | --- |");
    for (const r of rejected) out.push(`| \`${cell(r.route)}\` | \`${r.verdict}\`${r.line ? ` (line ${r.line})` : ""} |`);
  }
  out.push(
    "",
    `How it was checked: every spec passed the static rules, ran k times in a row against the target, and failed with its main action commented out. A spec is refused as ${exploreRuleIds.map((id) => `\`${id}\``).join(", ")}. Nothing was regenerated for this PR; the files are the ones the run left, checked against the hashes it recorded.`,
  );
  return out.join("\n");
}
