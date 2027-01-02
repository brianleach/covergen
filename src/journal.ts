/**
 * The per-run journal at `<state dir>/runs/<id>.json`.
 *
 * state.json describes runs that are over. The journal describes the run that is
 * still going: every spec it has accepted and written, and what it has spent so
 * far, rewritten after each gate decision. A run killed halfway leaves its
 * accepted specs in the working tree and this file naming them, which is what a
 * later command, or a person, needs to finish what the run started.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { domainToUnicode } from "node:url";
import { clickWords, type ClickRoute, type Flow } from "./explore.js";
import { credentialViolation, exploreRuleIds } from "./explore-rules.js";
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
  /** Lines of the test itself, which is what a reviewer reads of a spec that was there before. Absent on an older journal. */
  lines?: number;
  /** Only on a run about a change: the changed lines nothing ran before this test. */
  changedLines?: number[];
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
  /** How clicks reached it, in words, when no link did. */
  via?: string;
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
  /** What the audit flagged it for, for the PR body. Absent on a journal written before it was recorded. */
  flags?: string[];
  /** Source lines it covered, none of them its own. Absent on an older journal. */
  coveredLines?: number;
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
  notJudgedAfter?: number;
  survivorsAfter?: number;
  coveredBefore: number;
  coveredAfter?: number;
  /** Runs in a row the accepted rewrite passed alone, the gate's k. */
  passes?: number;
  reason?: string;
}

/** A case the removal planned and the re-check took back out of the plan, and why. */
export interface KeptEntry {
  spec: string;
  case: string;
  line: number;
  /** Planted bugs it failed on in the re-check, over the ones it ran against. */
  caught: number;
  rechecked: number;
  reason: string;
}

/** A weak case `audit --pr` held back because it is the only coverage of some line. */
export interface RepairEntry {
  spec: string;
  case: string;
  line: number;
  uniqueLines: number;
  reason?: string;
}

/**
 * One planted bug `audit --gaps --fix` decided: a case was added for it, a case
 * added earlier already catches it, every reply was refused, or it could not be
 * tried at all. A bug the run never reached has no entry, and a resume takes it.
 */
export interface AddedEntry {
  /** The spec the catching case is in, or the one a case would have gone to. Relative to repo.cwd. */
  spec: string;
  /** The catching case's name, for added and caught. Absent when a test for a changed line caught it, found by running its whole spec. */
  case?: string;
  /** The bug's id, `path#<mutant id>`, as the gaps report lists it. */
  bug: string;
  /** The fingerprint of the bug's unmutated line, from the gaps report. */
  fingerprint: string;
  /** Replies the generator gave for this bug: 0 when none was asked for. */
  attempts: number;
  status: "added" | "caught" | "refused" | "not_tried";
  /** The gate's last verdict on a refused case, when the gate was reached. */
  verdict?: string;
  /** Runs in a row the added case passed alone, the gate's k. */
  passes?: number;
  /** Why it was refused or not tried. */
  reason?: string;
  /**
   * The bug's source file, its line and the edit planted there, from the gaps
   * report, so a PR body needs no report. Absent on a journal written before
   * they were recorded, which names the bug by its id instead.
   */
  source?: string;
  line?: number;
  edit?: string;
  /** Lines of the added case, which is what a reviewer reads of its spec. Set on added. */
  lines?: number;
}

/** What became of one changed line no test ran. */
export interface LineOutcome {
  /** Source path relative to repo.cwd. */
  path: string;
  line: number;
  status: "covered" | "refused" | "not_tried";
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
  /** Specs in a PR that did open, when a later part of the same run's PRs did not. */
  opened?: string[];
  /**
   * The ref of an `audit --gaps --changed-since --fix` run, on the journals of
   * both its halves. The second half's journal takes over the first's accepted
   * tests, line outcomes and tokens, so the last journal describes the whole run.
   */
  changedSince?: string;
  /** Changed-since only: the branch the checkout was on, which the PR goes into. Absent on a detached checkout. */
  branch?: string;
  /** Changed-since only: what became of every changed line no test ran. Absent on a journal written before it was recorded. */
  lineOutcomes?: LineOutcome[];
  /** Changed-since only, on the first half's journal: the second half's, which took it over. */
  continuedBy?: string;
  /** Absent means unit, which is every journal written before explore had one. */
  kind?: "unit" | "explore" | "audit" | "gaps";
  /** Gaps only: the JSON gaps report the run decides from, beside the journal. */
  gapsReport?: string;
  /** Gaps only: specs the same command added tests to before this run, for changed lines no test ran. */
  earlierSpecs?: string[];
  /** Gaps only: every planted bug the run decided, in the order it decided them. */
  added?: AddedEntry[];
  /** Gaps, and the first half of a changed-since run: how many bugs the gaps report listed, decided or not. */
  gapsListed?: number;
  /**
   * Gaps only: source lines the whole suite covered before the run added
   * anything and with every test it added, as counts of distinct lines.
   */
  suiteLines?: { before: number; after: number };
  /**
   * Gaps only: "raw" when `specHashes` are over raw bytes, as a gaps run writes
   * them. Absent on an audit journal, whose spec hashes collapse whitespace.
   */
  specHashKind?: "raw";
  /** Audit only: the JSON audit report the run decided from, under the state directory. */
  auditReport?: string;
  /** Audit only: the audit's one-sentence lead, so the PR body needs no report. */
  lead?: string;
  /** Audit only: removal candidates the re-check kept. */
  kept?: KeptEntry[];
  /** Audit only: weak cases held back from removal because each is some line's only coverage. */
  repair?: RepairEntry[];
  /** Audit only: every weak case the run decided, in the order it decided them. */
  rewritten?: RewriteEntry[];
  /**
   * Each spec the run changed, hashed as the run left it, or null for a file an
   * audit's cut deleted. What `--resume` and the PR of a gaps or changed-since
   * run check for drift. A plain generation run records none.
   */
  specHashes?: Record<string, string | null>;
  /**
   * Audit only: each source the planned cases cover or had bugs planted in,
   * hashed when the fix run started, never a spec the run can change. What
   * `--resume` checks so a case is not decided against a source the audit did
   * not measure. Absent on journals written before the field existed.
   */
  sourceHashes?: Record<string, string>;
  /**
   * Audit only: "raw" when `sourceHashes` are over raw bytes. Absent on
   * journals whose source hashes collapsed whitespace, which a resume refuses:
   * that hash collapses newlines too, so it cannot show a line kept its place.
   */
  sourceHashKind?: "raw";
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
 * so the base URL value cannot reach the file. The one text from the page is the
 * name of a clicked control, and the journal becomes a PR body, so a name holding
 * the host name, in any case, or anything credential-shaped (an account button named by its email) is
 * left out.
 */
export function journalFlowMap(flows: readonly Flow[], cap: number): FlowMapEntry[] {
  return flows.slice(0, cap).map((f) => ({ route: f.route, value: f.value, reasons: [...f.reasons], covered: f.covered, ...(f.via ? { via: viaWords(f.url, f.via) } : {}) }));
}

function viaWords(url: string, via: ClickRoute): string {
  const words = clickWords(via);
  const { hostname } = new URL(url);
  const isPrivate = [hostname, domainToUnicode(hostname)].some((h) => h !== "" && words.toLowerCase().includes(h)) || credentialViolation(JSON.stringify(words), "") !== undefined;
  return isPrivate ? `a control whose name is left out on ${via.from}` : words;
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
 * A source file as it sits in the checkout, hashed over its raw bytes, so a
 * whitespace edit or a shifted line reads as a change. Missing reads as
 * undefined. Removals re-plant bugs by `path:line`, so a source gets none of
 * the reformat tolerance a spec gets.
 */
export async function sourceFileHash(cwd: string, path: string): Promise<string | undefined> {
  const bytes = await readFile(join(cwd, path)).catch(() => undefined);
  return bytes === undefined ? undefined : rawHash(bytes);
}

export const rawHash = (content: string | Buffer): string => createHash("sha256").update(content).digest("hex");

/**
 * sourceFileHash without a pause, for a look right before a write: whatever a
 * person saved since the last one is then seen and never written into.
 */
export function rawHashNow(cwd: string, path: string): string | undefined {
  const file = join(cwd, path);
  return existsSync(file) ? rawHash(readFileSync(file)) : undefined;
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
 * Why each source an audit journal measured can no longer be trusted, empty
 * when they all can, or when the journal recorded none. A journal whose source
 * hashes collapsed whitespace can trust none of them: that hash also collapses
 * newlines, so a byte-identical file and one with blank lines inserted above a
 * planted line read the same, and a removal re-plants bugs by `path:line`.
 */
export async function driftedAuditSources(cwd: string, journal: RunJournal): Promise<string[]> {
  const out: string[] = [];
  for (const [source, hash] of Object.entries(journal.sourceHashes ?? {})) {
    const now = await sourceFileHash(cwd, source);
    if (now === undefined) out.push(`${source} is gone from the checkout`);
    else if (journal.sourceHashKind !== "raw") {
      out.push(`${source} was hashed by a journal that predates raw source hashes, so it cannot be shown unchanged: run the audit again`);
    } else if (now !== hash) out.push(`${source} has changed since the fix run started`);
  }
  return out;
}

/**
 * Why each file a gaps journal read or wrote can no longer be trusted, empty
 * when they all can: the specs first, then the sources. Both are hashed over
 * raw bytes, a spec too, because a case is added at a place in the file and a
 * bug is planted again by its line.
 */
export async function driftedGapsFiles(cwd: string, journal: RunJournal): Promise<string[]> {
  const out: string[] = [];
  for (const [spec, hash] of Object.entries(journal.specHashes ?? {})) {
    const now = await sourceFileHash(cwd, spec);
    if (now === undefined) out.push(`${spec} is gone from the checkout`);
    else if (now !== hash) out.push(`${spec} has changed since the run ${(journal.added ?? []).some((e) => e.status === "added" && e.spec === spec) || journal.accepted.some((e) => e.spec === spec) ? "wrote" : "read"} it`);
  }
  for (const [source, hash] of Object.entries(journal.sourceHashes ?? {})) {
    const now = await sourceFileHash(cwd, source);
    if (now === undefined) out.push(`${source} is gone from the checkout`);
    else if (now !== hash) out.push(`${source} has changed since the run read it`);
  }
  return out;
}

/** Tests an `audit --gaps --fix` run added, each one a case in a spec. */
export const addedTests = (journal: RunJournal): AddedEntry[] => (journal.added ?? []).filter((e) => e.status === "added");

/**
 * Why each spec a gaps or changed-since journal added a test to can no longer be
 * trusted, empty when they all can. Only these go into a PR, so a spec the run read and left
 * alone is not checked here.
 */
export async function driftedGapsSpecs(cwd: string, journal: RunJournal): Promise<string[]> {
  const out: string[] = [];
  for (const spec of new Set([...journal.accepted, ...addedTests(journal)].map((e) => e.spec))) {
    const now = await sourceFileHash(cwd, spec);
    if (now === undefined) out.push(`${spec} is gone from the checkout`);
    else if (now !== journal.specHashes?.[spec]) out.push(`${spec} has changed since the run wrote it`);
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

/** The journal without the specs that already went into a PR. */
export function unopened(journal: RunJournal): RunJournal {
  const opened = journal.opened ?? [];
  if (opened.length === 0) return journal;
  const left = <T extends { spec: string }>(entries: T[]): T[] => entries.filter((e) => !opened.includes(e.spec));
  return {
    ...journal,
    accepted: left(journal.accepted),
    ...(journal.rewritten && { rewritten: left(journal.rewritten) }),
    ...(journal.removed && { removed: left(journal.removed) }),
    ...(journal.added && { added: left(journal.added) }),
    ...(journal.specHashes && { specHashes: Object.fromEntries(Object.entries(journal.specHashes).filter(([spec]) => !opened.includes(spec))) }),
  };
}

/** Accepted rewrites in an audit journal. */
export const acceptedRewrites = (journal: RunJournal): RewriteEntry[] => (journal.rewritten ?? []).filter((e) => e.status === "accepted");

/**
 * Removals in an audit journal that stand: the ones the suite comparison
 * proved. A reverted run records its candidates without that proof.
 */
export const provenRemovals = (journal: RunJournal): RemovalEntry[] => (journal.removed ?? []).filter((e) => e.coverage === "superset");

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

export function journalTitle(journal: RunJournal): string {
  const n = journal.accepted.length;
  if (journal.changedSince !== undefined) return `covergen audit: ${plural(n + addedTests(journal).length, "test")} added for changed lines in ${journal.repo}`;
  if (journal.kind === "audit") {
    const rewrites = acceptedRewrites(journal).length;
    const removals = provenRemovals(journal).length;
    const what = [rewrites > 0 ? `${plural(rewrites, "test")} rewritten` : "", removals > 0 ? `${rewrites > 0 ? removals : plural(removals, "test")} removed` : ""]
      .filter(Boolean)
      .join(" and ");
    return `covergen audit: ${what || "0 tests changed"} in ${journal.repo}`;
  }
  if (journal.kind === "gaps") {
    return `covergen audit: ${plural(addedTests(journal).length, "test")} added for bugs the suite missed in ${journal.repo}`;
  }
  if (journal.kind === "explore") return `covergen explore: ${n} end to end ${n === 1 ? "spec" : "specs"} accepted in ${journal.repo}`;
  return `covergen: ${n} ${n === 1 ? "test" : "tests"} accepted in ${journal.repo}`;
}

/**
 * How the run ended, for a PR. The reason covergen gives for its own stop is shown. The
 * words of an error are not: they can name files that are not covergen's.
 */
function ending(journal: RunJournal): string {
  const { status, reason } = journal;
  if (!reason) return `${status}.`;
  return status === "finished" || /^(stopped by )?SIG[A-Z]+$/.test(reason) ? `${status}: ${reason}` : `${status} on an error, which that journal holds.`;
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
    `Opened from the run journal \`${journal.id}\`, a run that ended ${ending(journal)}`,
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

/** Text from a web page as a code span in a table cell, so a name cannot mention, link or close the span. */
const pageText = (text: string): string => `\`${cell(text.replaceAll("`", "'"))}\``;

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
    `End to end specs covergen explore generated for flows no existing spec covered, each kept only after the gate ran it against the target. From the run journal \`${journal.id}\`, a run that ended ${ending(journal)}`,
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
    const why = [cell(f.reasons.join(", ")), f.via ? `via ${pageText(f.via)}` : ""].filter((s) => s.length > 0).join(", ");
    out.push(`| \`${cell(f.route)}\` | ${f.value.toFixed(2)} | ${why} | ${f.covered ? "yes" : "no"} | ${now ? "yes" : "no"} |`);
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

const firstLine = (text: string): string => text.split("\n")[0] ?? "";

/**
 * The PR body for an audit run, from its journal alone: before and after
 * evidence for every rewrite, the proof for every removal, and every case the
 * run looked at and left as it was. Nothing is re-run and no model is called.
 * A case left in one of the `uncommitted` specs is counted but not named: that text is
 * in a person's checkout alone.
 */
export function auditFixBody(journal: RunJournal, uncommitted: ReadonlySet<string>): string {
  const rewrites = acceptedRewrites(journal);
  const removals = provenRemovals(journal);
  const asItWas = (journal.rewritten ?? []).filter((e) => e.status !== "accepted");
  const left = asItWas.length + (journal.kept ?? []).length + (journal.repair ?? []).length;
  const named = <T extends { spec: string }>(entries: T[]): T[] => entries.filter((e) => !uncommitted.has(e.spec));
  const unchanged = named(asItWas);
  const kept = named(journal.kept ?? []);
  const repair = named(journal.repair ?? []);
  const unnamed = left - unchanged.length - kept.length - repair.length;
  const savedMs = removals.reduce((sum, e) => sum + e.durationMs, 0);
  const out = [
    `# ${journalTitle(journal)}`,
    "",
    `${plural(rewrites.length, "case")} rewritten, ${removals.length} removed, ${left} left as ${left === 1 ? "it was" : "they were"}. ` +
      `The removals give back ${(savedMs / 1000).toFixed(1)} seconds of every full run. ${journal.tokens.toLocaleString("en-US")} tokens spent.`,
    "",
  ];
  if (journal.lead) out.push(journal.lead, "");
  out.push(`From the run journal \`${journal.id}\`, a run that ended ${ending(journal)}`, "");

  if (rewrites.length > 0) {
    out.push(
      "## Rewritten",
      "",
      "The diff shows the code; this table shows the evidence.",
      "",
      "| spec | case | why before | planted bugs caught | lines covered | passes | rules |",
      "| --- | --- | --- | --- | --- | --- | --- |",
    );
    for (const e of rewrites) {
      const why = [e.flagsBefore.join(", "), e.reasonBefore ?? ""].filter(Boolean).join(": ");
      const skipped = e.notJudgedAfter ? ` (${e.notJudgedAfter} not judged)` : "";
      out.push(
        `| ${cell(`${e.spec}:${e.line}`)} | ${cell(e.case)} | ${cell(why)} | ${e.caughtBefore} of ${e.plantedBefore} -> ${e.caughtAfter ?? 0} of ${e.plantedAfter ?? 0}${skipped} | ` +
          `${e.coveredBefore} -> ${e.coveredAfter ?? e.coveredBefore} | ${e.passes ?? 0} of ${e.passes ?? 0} | clean |`,
      );
    }
    out.push("");
  }

  if (removals.length > 0) {
    out.push(
      "## Removed",
      "",
      "| spec | case | why | planted bugs caught | lines only this case covers | seconds saved per run |",
      "| --- | --- | --- | --- | --- | --- |",
    );
    for (const e of removals) {
      out.push(
        `| ${cell(`${e.spec}:${e.startLine}`)} | ${cell(e.case)} | ${cell((e.flags ?? [e.verdict]).join(", "))} | 0 of ${e.planted} in the audit, 0 of ${e.rechecked ?? 0} on the re-check | ` +
          `0 of ${e.coveredLines ?? e.uniqueLines} | ${(e.durationMs / 1000).toFixed(1)} |`,
      );
    }
    out.push(
      "",
      "After the cut the whole suite covered every line it covered before the cut, compared as sets of lines on this checkout rather than as a count.",
      "",
    );
  }

  if (left > 0) {
    out.push("## Not changed", "");
    if (unchanged.length > 0) {
      out.push("Rewrites the gate did not accept, each left exactly as it was:", "");
      for (const e of unchanged) out.push(`- ${e.spec}:${e.line} ${e.case}: ${e.status}${e.reason ? `: ${firstLine(e.reason)}` : ""}`);
      out.push("");
    }
    if (kept.length > 0) {
      out.push("### Kept after the re-check", "", "The audit proposed each of these for removal, and each was taken back out before the cut.", "");
      for (const k of kept) {
        const why = k.caught > 0 ? `caught ${k.caught} of ${k.rechecked} planted bugs when it ran alone again, so it checks something after all` : k.reason.replace(/^kept: /, "");
        out.push(`- ${k.spec}:${k.line} ${k.case}: ${why}`);
      }
      out.push("");
    }
    if (repair.length > 0) {
      out.push(
        "### Not proposed: repair these instead",
        "",
        "Each of these checks nothing either, and each is the only thing covering a line. Deleting one would lose coverage, so it wants a real assertion rather than a delete.",
        "",
      );
      for (const r of repair) out.push(`- ${r.spec}:${r.line} ${r.case}: ${plural(r.uniqueLines, "line")} nothing else covers${r.reason ? `. ${r.reason}` : ""}`);
      out.push("");
    }
    if (unnamed > 0) out.push(`${plural(unnamed, "case")} in spec files with uncommitted changes ${unnamed === 1 ? "is" : "are"} not named here.`, "");
  }

  out.push("## How it was checked", "");
  if (rewrites.length > 0) {
    out.push(
      "A rewrite was accepted only when it kept the case's name and place, passed k times in a row alone, left its spec file green, still covered every line the original covered, still caught every planted bug the original caught and caught more of the rest, and passed the rules registry.",
    );
  }
  if (removals.length > 0) {
    out.push(
      "A case was removed only when it caught no planted bug in the audit and none when it ran alone again against every bug that could be planted on the lines it covers, covered no line nothing else covers, and the suite covered every line after the cut that it covered before it.",
    );
  }
  out.push(
    "",
    rewrites.length > 0
      ? "The rewrites were written by a model and accepted only by that gate. The removals involved no model. A human reviews it like any code."
      : "No model was involved in it: the cases were chosen by the assertion rules and by planting bugs on the lines each case runs. A human reviews it like any code.",
    "",
    "Nothing was regenerated for this PR; the files are the ones the run left, checked against the hashes it recorded.",
  );
  return out.join("\n");
}

/** Where a gaps entry's bug sits and what it is: its line and edit when the journal recorded them, its id when not. */
const bugOf = (e: AddedEntry): { at: string; edit: string } =>
  ({ at: e.source !== undefined && e.line !== undefined ? `${e.source}:${e.line}` : e.bug, edit: e.edit ?? "" });

/**
 * The PR body for an `audit --gaps --fix` run, from its journal alone: how many
 * bugs the suite let through and how many it fails on now, the bug each added
 * test was written for, what line coverage did, and every bug that is still
 * missed with the reason. Nothing is re-run and no model is called.
 *
 * It takes the whole journal, not what `unopened` leaves of it: a spec an
 * earlier part opened is out of the title and the lists of tests, but its bugs
 * were decided, so they stay in the counts.
 */
export function gapsFixBody(journal: RunJournal): string {
  const entries = journal.added ?? [];
  const added = addedTests(journal);
  const rest = unopened(journal);
  const addedHere = addedTests(rest);
  const caughtHere = (rest.added ?? []).filter((e) => e.status === "caught");
  const earlier = [...new Set(added.map((e) => e.spec))].filter((spec) => journal.opened?.includes(spec));
  const caught = entries.filter((e) => e.status === "caught");
  const refused = entries.filter((e) => e.status === "refused");
  const notTried = entries.filter((e) => e.status === "not_tried");
  const listed = journal.gapsListed ?? entries.length;
  const undecided = Math.max(0, listed - entries.length);
  const now = added.length + caught.length;
  const out = [
    `# ${journalTitle(rest)}`,
    "",
    `The whole suite passed with ${plural(listed, "planted bug")} on lines its tests already run. With ${earlier.length > 0 ? "every test the run added" : added.length === 1 ? "the test here" : "the tests here"} it fails on ${now} of ${listed === 1 ? "it" : "them"}: ` +
      `${plural(added.length, "test")} added, each written for one bug${caught.length > 0 ? `, and ${caught.length} more ${caught.length === 1 ? "bug" : "bugs"} caught by one of those tests` : ""}. ` +
      `${journal.tokens.toLocaleString("en-US")} tokens spent.`,
    "",
    ...(earlier.length > 0 ? [`Already opened in an earlier part of this run, so not listed here: ${earlier.map((spec) => `\`${spec}\``).join(", ")}.`, ""] : []),
    `From the run journal \`${journal.id}\`, a run that ended ${ending(journal)}`,
    "",
    "## Tests added",
    "",
    "| spec | test | source line | the edit it catches | passes |",
    "| --- | --- | --- | --- | --- |",
  ];
  for (const e of addedHere) {
    const bug = bugOf(e);
    out.push(`| ${cell(e.spec)} | ${cell(e.case ?? "")} | ${cell(bug.at)} | ${cell(bug.edit)} | ${e.passes ?? 0} of ${e.passes ?? 0} |`);
  }
  if (caughtHere.length > 0) {
    out.push("", "Bugs one of those tests already fails on, so nothing was written for them:", "");
    for (const e of caughtHere) {
      const bug = bugOf(e);
      out.push(`- ${bug.at}${bug.edit ? ` ${bug.edit}` : ""}: caught by "${e.case ?? ""}" in ${e.spec}`);
    }
  }

  out.push("", "## Line coverage", "");
  const lines = journal.suiteLines;
  if (!lines) out.push("The journal did not record line coverage. No added test had to cover a new line.");
  else if (lines.after > lines.before) {
    out.push(
      `Line coverage rose by ${plural(lines.after - lines.before, "line")}: the suite covered ${lines.before} source lines before and covers ${lines.after} with ${earlier.length > 0 ? "every test the run added" : "these tests"}. No test here had to cover a new line to be kept.`,
    );
  } else {
    out.push(
      `Line coverage is unchanged: the suite covered ${plural(lines.before, "source line")} before and covers the same ${lines.before === 1 ? "one" : "ones"} now. Every bug here sits on a line a test already ran, which is why a coverage number could not show it.`,
    );
  }

  out.push("", "## Still missed", "");
  if (refused.length === 0 && notTried.length === 0 && undecided === 0) out.push("None. Every bug the suite missed is caught now.");
  if (refused.length > 0) {
    out.push("Asked about, and no reply was kept:", "");
    for (const e of refused) {
      const bug = bugOf(e);
      const why = [e.verdict ?? "", e.reason ? firstLine(e.reason) : ""].filter(Boolean).join(": ");
      out.push(`- ${bug.at}${bug.edit ? ` ${bug.edit}` : ""}: ${why || "no reason recorded"}, after ${e.attempts === 1 ? "1 reply" : `${e.attempts} replies`}`);
    }
  }
  if (notTried.length > 0) {
    out.push(...(refused.length > 0 ? [""] : []), "Not asked about:", "");
    for (const e of notTried) {
      const bug = bugOf(e);
      out.push(`- ${bug.at}${bug.edit ? ` ${bug.edit}` : ""}: ${e.reason ? firstLine(e.reason) : "no reason recorded"}`);
    }
  }
  if (undecided > 0) out.push(...(refused.length + notTried.length > 0 ? [""] : []), `${plural(undecided, "bug")} had no decision when the run ended.`);

  out.push(
    "",
    "## How it was checked",
    "",
    "A test was kept only when it added exactly one case and nothing outside it, passed k times in a row alone on the code as it is, failed with its bug planted, left every case the file already had running as before, and left the whole suite green and covering every line it covered. A bug is one small edit to one line, planted and then put back.",
    "",
    "Some planted bugs change nothing a test could see, so a bug still listed above is a place to look, not a failure.",
    "",
    "The tests were written by a model and kept only by that gate. A human reviews them like any code.",
    "",
    "Nothing was regenerated for this PR; the files are the ones the run left, checked against the hashes it recorded.",
  );
  return out.join("\n");
}

/** Recorded text as a code span, so nothing in it can mention, link or close the span. */
const literal = (text: string): string => `\`${firstLine(text).replaceAll("`", "'")}\``;

/** "line 3", "lines 3-5, 9". */
function lineRanges(lines: readonly number[]): string {
  const ranges: [number, number][] = [];
  for (const line of [...new Set(lines)].sort((a, b) => a - b)) {
    const last = ranges.at(-1);
    if (last && line === last[1] + 1) last[1] = line;
    else ranges.push([line, line]);
  }
  return ranges.map(([from, to]) => (from === to ? `${from}` : `${from}-${to}`)).join(", ");
}

/**
 * The PR body for an `audit --gaps --changed-since --fix` run, from the last
 * journal it wrote: the tests for the changed lines nothing ran, then the ones
 * for the missed bugs. Like gapsFixBody it takes the whole journal, so a part
 * opened earlier stays in the counts and leaves the lists of tests.
 */
export function changedFixBody(journal: RunJournal): string {
  const rest = unopened(journal);
  const lines = journal.lineOutcomes ?? [];
  const entries = journal.added ?? [];
  const added = addedTests(journal);
  const caught = entries.filter((e) => e.status === "caught").length;
  const listed = journal.gapsListed ?? entries.length;
  const tests = journal.accepted.length + added.length;
  const nowRun = lines.filter((l) => l.status === "covered").length;
  const earlier = [...new Set([...journal.accepted, ...added].map((e) => e.spec))].filter((spec) => journal.opened?.includes(spec));
  const withTests = earlier.length > 0 ? "With every test the run added" : tests === 1 ? "With the test here" : "With the tests here";
  const out = [
    `# ${journalTitle(rest)}`,
    "",
    `This is about the lines changed since ${literal(journal.changedSince ?? "")}. ${plural(tests, "test")} added, for ${journal.tokens.toLocaleString("en-US")} tokens.`,
    "",
    lines.length === 0
      ? "- Some test already ran every changed line."
      : `- No test ran ${plural(lines.length, "changed line")}. ${withTests}, ${nowRun} of them now ${nowRun === 1 ? "runs" : "run"}.`,
    listed === 0
      ? "- No planted bug on the changed lines the tests already ran was missed."
      : `- The whole suite passed with ${plural(listed, "planted bug")} on changed lines its tests already ran. ${withTests}, it fails on ${added.length + caught} of them.`,
    "",
    ...(earlier.length > 0 ? [`Already opened in an earlier part of this run, so not listed here: ${earlier.map(literal).join(", ")}.`, ""] : []),
    `From the run journal \`${journal.id}\`, a run that ended ${ending(journal)}`,
  ];

  if (rest.accepted.length > 0) {
    out.push("", "## Tests for changed lines no test ran", "", "| spec | source | symbol | changed lines it runs | lines nothing ran before |", "| --- | --- | --- | --- | --- |");
    for (const e of rest.accepted) {
      out.push(`| ${pageText(e.spec)} | ${pageText(e.source)} | ${e.symbol ? pageText(e.symbol) : ""} | ${lineRanges(e.changedLines ?? [])} | ${e.newlyCovered} |`);
    }
  }
  const addedHere = addedTests(rest);
  if (addedHere.length > 0) {
    out.push("", "## Tests for bugs the suite missed", "", "| spec | test | source line | the edit it catches | passes |", "| --- | --- | --- | --- | --- |");
    for (const e of addedHere) {
      const bug = bugOf(e);
      out.push(`| ${pageText(e.spec)} | ${pageText(e.case ?? "")} | ${pageText(bug.at)} | ${pageText(bug.edit)} | ${e.passes ?? 0} of ${e.passes ?? 0} |`);
    }
  }
  const named = (e: AddedEntry): string => literal([bugOf(e).at, bugOf(e).edit].filter(Boolean).join(" "));
  const caughtHere = (rest.added ?? []).filter((e) => e.status === "caught");
  if (caughtHere.length > 0) {
    out.push("", "Bugs one of the new tests already fails on, so nothing was written for them:", "");
    for (const e of caughtHere) out.push(`- ${named(e)}: caught by ${e.case === undefined ? "a new test" : literal(e.case)} in ${literal(e.spec)}`);
  }

  const gained = journal.accepted.reduce((sum, e) => sum + e.newlyCovered, 0);
  const further = Math.max(0, (journal.suiteLines?.after ?? 0) - (journal.suiteLines?.before ?? 0));
  out.push("", "## Line coverage", "");
  if (journal.accepted.length > 0) out.push(`The tests for changed lines run ${plural(gained, "source line")} nothing ran before, ${nowRun} of them changed.`);
  if (added.length > 0) out.push(`The tests for bugs run ${further === 0 ? "no further line" : plural(further, "further line")}: each bug sits on a line some test already ran.`);

  const open: string[] = [];
  const list = (head: string, items: string[]): void => {
    if (items.length > 0) open.push(...(open.length > 0 ? [""] : []), head, "", ...items);
  };
  const reasonOf = (reason: string | undefined): string => (reason ? literal(reason) : "no reason recorded");
  const linesLeft = (status: LineOutcome["status"]): string[] =>
    lines.filter((l) => l.status === status).map((l) => `- ${literal(`${l.path}:${l.line}`)}: ${reasonOf(l.reason)}`);
  const bugsLeft = (status: AddedEntry["status"]): string[] =>
    entries.filter((e) => e.status === status).map((e) => `- ${named(e)}: ${reasonOf([e.verdict ?? "", e.reason ?? ""].filter(Boolean).join(": "))}`);
  list("Changed lines still not run, where no reply was kept:", linesLeft("refused"));
  list("Changed lines not asked about:", linesLeft("not_tried"));
  list("Bugs still missed, where no reply was kept:", bugsLeft("refused"));
  list("Bugs not asked about:", bugsLeft("not_tried"));
  const undecided = Math.max(0, listed - entries.length);
  if (undecided > 0) {
    open.push(...(open.length > 0 ? [""] : []), journal.kind === "gaps" ? `${plural(undecided, "bug")} had no decision when the run ended.` : `The run ended before the ${plural(undecided, "missed bug")} could be asked about.`);
  }
  out.push("", "## Still open", "", ...(open.length > 0 ? open : ["Nothing. Every changed line the run was about is run, and every bug it was about is caught."]));

  out.push("", "## How it was checked", "");
  if (journal.accepted.length > 0) {
    out.push(
      "A test for changed lines was kept only when it built, passed k times in a row, ran at least one changed line nothing ran before, lost no covered line and, unless the repo's config turns planted bugs off or none could be planted, failed with a bug planted on the lines it brought in.",
      "",
    );
  }
  if (added.length > 0) {
    out.push(
      "A test for a bug was kept only when it added exactly one case and nothing outside it, passed k times in a row alone on the code as it is, failed with its bug planted, left every case the file already had running as before, and left the whole suite green and covering every line it covered.",
      "",
    );
  }
  out.push(
    "A bug is one small edit to one line, planted and then put back. Some planted bugs change nothing a test could see, so a bug still listed above is a place to look, not a failure. The bugs were listed before any test was added, so the lines just brought under test were not on that list.",
    "",
    "The tests were written by a model and kept only by those gates. A human reviews them like any code.",
    "",
    "Nothing was regenerated for this PR; the files are the ones the run left, checked against the hashes it recorded.",
  );
  return out.join("\n");
}
