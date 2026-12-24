/**
 * Turn uncovered lines into prompt-sized segments.
 *
 * Uncovered lines are clustered (small covered gaps stay inside one cluster).
 * A cluster longer than `maxLines`, which is what a file nobody tests turns
 * into, is split by declaration first and into plain runs where that is not
 * enough. Each piece is then expanded to its enclosing definition when one is
 * detectable and fits in `maxLines`, and otherwise gets a few lines of context.
 */

import type { FileCoverage, Segment } from "./types.js";
import { branchCount, branchWeight } from "./value.js";

/** Covered / non-instrumented lines tolerated inside a single cluster. */
const MAX_GAP = 3;
/** Context lines kept on each side when the enclosing block is too big. */
const CONTEXT = 5;

export interface BuildSegmentsArgs {
  path: string;
  source: string;
  coverage: FileCoverage | undefined;
  maxLines: number;
  maxPerFile: number;
}

interface Cluster {
  start: number;
  end: number;
  lines: number[];
}

interface Block {
  start: number;
  end: number;
  symbol?: string;
}

type Language = "ruby" | "brace" | "unknown";

function languageFor(path: string): Language {
  const lower = path.toLowerCase();
  if (lower.endsWith(".rb") || lower.endsWith(".rake")) return "ruby";
  if (/\.(ts|tsx|js|jsx|mts|cts|mjs|cjs)$/.test(lower)) return "brace";
  return "unknown";
}

function indentOf(line: string): number {
  const match = /^[ \t]*/.exec(line);
  return match ? match[0].length : 0;
}

/** Uncovered lines: instrumented with zero hits, ascending. */
export function uncoveredLines(coverage: FileCoverage | undefined): number[] {
  if (!coverage) return [];
  const out: number[] = [];
  for (const [line, hits] of coverage.lines) {
    if (hits === 0) out.push(line);
  }
  return out.sort((a, b) => a - b);
}

function clusterLines(lines: number[]): Cluster[] {
  const clusters: Cluster[] = [];
  for (const line of lines) {
    const last = clusters[clusters.length - 1];
    if (last && line - last.end - 1 <= MAX_GAP) {
      last.end = line;
      last.lines.push(line);
    } else {
      clusters.push({ start: line, end: line, lines: [line] });
    }
  }
  return clusters;
}

// ---------------------------------------------------------------------------
// Ruby
// ---------------------------------------------------------------------------

const RUBY_DEF = /^[ \t]*def\s+([A-Za-z_][\w]*[?!=]?|self\.[A-Za-z_][\w]*[?!=]?|\[\]=?|[<>=+\-*/%!~^&|]+)/;
const RUBY_TYPE = /^[ \t]*(class|module)\s+([A-Za-z_][\w:]*)/;

/** A line that opens a `do ... end` block, block arguments allowed. */
const RUBY_DO_OPENER = /\bdo\s*(?:\|[^|]*\|)?\s*$/;

/** The `end` closing the block that opens at `index`, matched on the opener's indent. */
function rubyEndAt(lines: readonly string[], index: number): number | undefined {
  const line = lines[index];
  if (line === undefined) return undefined;
  const indent = indentOf(line);
  for (let i = index + 1; i < lines.length; i += 1) {
    const candidate = lines[i];
    if (candidate === undefined) continue;
    const trimmed = candidate.trim();
    if (trimmed !== "end" && !trimmed.startsWith("end ") && !trimmed.startsWith("end;")) continue;
    if (indentOf(candidate) !== indent) continue;
    return i + 1;
  }
  return undefined;
}

function rubyBlockAt(lines: string[], index: number): Block | undefined {
  const line = lines[index];
  if (line === undefined) return undefined;
  const def = RUBY_DEF.exec(line);
  const type = def ? undefined : RUBY_TYPE.exec(line);
  if (!def && !type) return undefined;
  const end = rubyEndAt(lines, index);
  return end === undefined ? undefined : { start: index + 1, end, symbol: def ? def[1] : type?.[2] };
}

// ---------------------------------------------------------------------------
// Brace languages (TypeScript / JavaScript)
// ---------------------------------------------------------------------------

const TS_FUNCTION = /^[ \t]*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)?\s*[(<]/;
const TS_ASSIGNED = /^[ \t]*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]*)?=\s*(?:async\s*)?(?:function\b|[(<])/;
const TS_CLASS = /^[ \t]*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/;
const TS_METHOD =
  /^[ \t]*(?:(?:public|private|protected|static|readonly|abstract|override|async|get|set)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/;
const TS_NOT_A_DECL = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "return",
  "await",
  "typeof",
  "throw",
  "new",
  "do",
  "else",
  "yield",
  "import",
  "export",
  "require",
  "describe",
  "it",
  "test",
  "expect",
]);

/** The declaration name on this line, or undefined when it is not a declaration. */
function braceDeclName(line: string): string | undefined {
  const trimmed = line.trim();
  if (trimmed.length === 0 || trimmed.startsWith("//") || trimmed.startsWith("*")) return undefined;
  for (const pattern of [TS_FUNCTION, TS_ASSIGNED, TS_CLASS]) {
    const match = pattern.exec(line);
    if (match) return match[1] ?? "(anonymous)";
  }
  // A method signature ends with the opening brace or continues onto the next line.
  if (trimmed.endsWith("{") || trimmed.endsWith("(")) {
    const method = TS_METHOD.exec(line);
    const name = method?.[1];
    if (name && !TS_NOT_A_DECL.has(name)) return name;
  }
  return undefined;
}

function countBraces(line: string): number {
  let depth = 0;
  let quote: string | undefined;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "/" && line[i + 1] === "/") break;
    if (ch === "{") depth += 1;
    else if (ch === "}") depth -= 1;
  }
  return depth;
}

/** The line where brace depth opened at `index` returns to zero. */
function braceEndAt(lines: readonly string[], index: number): number | undefined {
  let depth = 0;
  let opened = false;
  for (let i = index; i < lines.length; i += 1) {
    const line = lines[i];
    if (line === undefined) continue;
    const delta = countBraces(line);
    if (!opened && delta <= 0 && i > index + 2) return undefined; // no body found nearby
    depth += delta;
    if (depth > 0) opened = true;
    if (opened && depth <= 0) return i + 1;
  }
  return undefined;
}

function braceBlockAt(lines: string[], index: number): Block | undefined {
  const declLine = lines[index];
  if (declLine === undefined) return undefined;
  const symbol = braceDeclName(declLine);
  if (symbol === undefined) return undefined;
  const end = braceEndAt(lines, index);
  return end === undefined ? undefined : { start: index + 1, end, symbol: symbol === "(anonymous)" ? undefined : symbol };
}

const PY_DEF = /^[ \t\f]*(?:async[ \t]+)?def[ \t]+\w/;

/**
 * One open context of the Python tokenizer: a string (an f-string knows its
 * replacement fields), or a replacement field inside an f-string, with its
 * own bracket depth and whether it has reached its format spec.
 */
type PyFrame = { kind: "str"; quote: string; f: boolean; raw: boolean } | { kind: "field"; depth: number; spec: boolean };

/** What a Python line leaves open for the next one. */
interface PyState {
  /** Bracket depth outside any string. */
  depth: number;
  frames: readonly PyFrame[];
  continued: boolean;
  /** Something the tokenizer cannot place (a stray closer, a one-quote string left open): no span from here on. */
  broken: boolean;
}

const PY_CLEAN: PyState = { depth: 0, frames: [], continued: false, broken: false };

const pyOpen = (s: PyState): boolean => s.depth > 0 || s.frames.length > 0 || s.continued || s.broken;

/** String prefix letters (r, b, u, f and t, in any case); an f or t prefix makes the string hold fields. */
const PY_PREFIX = /(?:^|[^\w])([rRbBuUfFtT]{1,2})$/;

/**
 * How many characters the backslash at `i` takes with it inside a string. In
 * a raw string it keeps only the next quote (or backslash) from being read as
 * such. In an f- or t-string it never takes a brace, which still opens or
 * closes a field, except as part of a `\N{...}` named character in a string
 * that is not raw.
 */
function pyEscapeLength(line: string, i: number, frame: { quote: string; f: boolean; raw: boolean }): number {
  const next = line[i + 1];
  if (frame.raw) return next === frame.quote[0] || next === "\\" ? 2 : 1;
  if (frame.f && next === "N" && line[i + 2] === "{") {
    const close = line.indexOf("}", i + 3);
    return close === -1 ? 1 : close - i + 1;
  }
  if (frame.f && (next === "{" || next === "}")) return 1;
  return 2;
}

/**
 * Read one line from `state`. Enough of the tokenizer to know where a logical
 * line ends: strings (triple quoted ones may span lines), f-string fields
 * (which may hold strings with the same quote, from Python 3.12), comments,
 * brackets and the backslash continuation. Anything it cannot place marks
 * the state broken, which gives no span.
 */
function scanPyLine(line: string, state: PyState): PyState {
  if (state.broken) return state;
  let depth = state.depth;
  const frames: PyFrame[] = state.frames.map((f) => ({ ...f }));
  let commented = false;
  let i = 0;
  const broken = (): PyState => ({ ...PY_CLEAN, broken: true });
  while (i < line.length) {
    const c = line[i]!;
    const top = frames[frames.length - 1];
    if (top?.kind === "str") {
      if (c === "\\") i += pyEscapeLength(line, i, top);
      else if (line.startsWith(top.quote, i)) {
        frames.pop();
        i += top.quote.length;
      } else if (top.f && c === "{") {
        if (line[i + 1] === "{") i += 2;
        else {
          frames.push({ kind: "field", depth: 0, spec: false });
          i += 1;
        }
      } else if (top.f && c === "}") i += line[i + 1] === "}" ? 2 : 1;
      else i += 1;
      continue;
    }
    if (top?.kind === "field" && top.spec) {
      // A format spec is literal text, but may hold nested fields.
      if (c === "{") frames.push({ kind: "field", depth: 0, spec: false });
      else if (c === "}") frames.pop();
      i += 1;
      continue;
    }
    if (c === "#") {
      commented = true;
      break;
    }
    if (c === '"' || c === "'") {
      const quote = line.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
      const prefix = PY_PREFIX.exec(line.slice(0, i))?.[1] ?? "";
      frames.push({ kind: "str", quote, f: /[fFtT]/.test(prefix), raw: /[rR]/.test(prefix) });
      i += quote.length;
      continue;
    }
    if (top?.kind === "field") {
      if (c === "(" || c === "[" || c === "{") top.depth += 1;
      else if (c === ")" || c === "]") {
        if (top.depth === 0) return broken();
        top.depth -= 1;
      } else if (c === "}") {
        if (top.depth === 0) frames.pop();
        else top.depth -= 1;
      } else if (c === ":" && top.depth === 0) top.spec = true;
      i += 1;
      continue;
    }
    if (c === "(" || c === "[" || c === "{") depth += 1;
    else if (c === ")" || c === "]" || c === "}") {
      if (depth === 0) return broken();
      depth -= 1;
    }
    i += 1;
  }
  const backslash = !commented && line.endsWith("\\");
  // Only a triple-quoted string runs on past the end of a line without a
  // backslash; anything else left open there is beyond this tokenizer.
  const oneQuoteOpen = frames.some((f) => f.kind === "str" && f.quote.length === 1);
  if (oneQuoteOpen && !backslash) return broken();
  return { depth, frames, continued: frames.length === 0 && backslash, broken: false };
}

/**
 * Python's indent: a form feed in the leading whitespace resets the column,
 * as Python's own tokenizer does.
 */
function pyIndentOf(line: string): number {
  const lead = /^[ \t\f]*/.exec(line)?.[0] ?? "";
  return lead.length - (lead.lastIndexOf("\f") + 1);
}

// A `#` makes the rest of the line a comment whatever it holds: no `.` here,
// which in JS stops at U+2028 and U+2029 where Python reads on.
const pyBlankOrComment = (line: string): boolean => /^[ \t\f]*(?:#|\r?$)/.test(line);
const PY_DECORATOR = /^[ \t\f]*@/;

/** The lines removal.ts `cutSpans` drops above a span as comments. */
const CUT_AS_COMMENT = /^\s*(\/\/|#|\*|\/\*)/;

/** A line that, read without the tokenizer, opens a new statement of its own. */
const PY_OPENER = /^\s*(async\s+def\b|def\b|class\b|@)/;

let pyMemo: { lines: readonly string[]; states: PyState[]; unreadable: boolean } | undefined;
let pyLinesRead = 0;

/** Lines the Python tokenizer has read since the module loaded, for the memo's test. */
export function pythonLinesRead(): number {
  return pyLinesRead;
}

const sameLines = (a: readonly string[], b: readonly string[]): boolean =>
  a === b || (a.length === b.length && a.every((line, i) => line === b[i]));

/**
 * The lexical state each line starts in, plus the state after the last line,
 * so a pass over every case of one file reads it once. One entry, matched on
 * the file's text line by line, because callers split the file again for
 * each case.
 */
function pyStates(lines: readonly string[]): PyState[] {
  return pyMemoFor(lines).states;
}

/**
 * True when this file's lines may not be Python's: a line holds a carriage
 * return, which Python reads as a line break and callers split only before a
 * newline, or the first line opens with a byte order mark, which Python
 * strips and a UTF-8 read keeps.
 */
function pyUnreadable(lines: readonly string[]): boolean {
  return pyMemoFor(lines).unreadable;
}

function pyMemoFor(lines: readonly string[]): { states: PyState[]; unreadable: boolean } {
  if (pyMemo && sameLines(pyMemo.lines, lines)) return pyMemo;
  const states: PyState[] = [PY_CLEAN];
  for (const line of lines) states.push(scanPyLine(line, states[states.length - 1]!));
  pyLinesRead += lines.length;
  const unreadable = (lines[0] ?? "").startsWith("\uFEFF") || lines.some((line) => line.includes("\r"));
  pyMemo = { lines: [...lines], states, unreadable };
  return pyMemo;
}

/**
 * The 0-based [start, end] of the Python `def` on `index`: from its first
 * decorator to its last line indented deeper than the `def`, or still inside
 * a string or bracket the body opened. Blank lines and comments after that
 * are left out, and so is anything back at the `def`'s indent, a sibling
 * method included.
 *
 * A wrong span deletes or overwrites lines of someone's test file, so any
 * doubt gives no span, and the audit then reports the case and leaves it
 * alone. No span is given for a `def` that does not start a logical line, for
 * a decorator above the chain at another indent, when a removal would take a
 * line above the span as a comment (`cutSpans` drops every line above that
 * opens with `#`, `//`, `*` or `/*`) and that line is not a real `#` comment,
 * when anything is still open after the span's last line, or when any line in
 * the span after the `def` opens a `def`, `class` or decorator at the `def`'s
 * indent or less, even inside a string. That last check reads no tokenizer
 * state, so a hole in the tokenizer cannot carry a span over a sibling; a
 * case whose docstring holds such a line gets no span.
 */
function pythonSpanAt(lines: readonly string[], index: number): { start: number; end: number } | undefined {
  const opener = lines[index] ?? "";
  if (!PY_DEF.test(opener)) return undefined;
  const indent = pyIndentOf(opener);
  if (pyUnreadable(lines)) return undefined;
  const states = pyStates(lines);
  const at = (k: number): PyState => states[k] ?? PY_CLEAN;
  if (pyOpen(at(index))) return undefined;

  // Walk up one logical line at a time. Blank lines and comments may sit
  // between decorators and the def, so they are passed over, and the span
  // starts at the highest decorator before any other statement.
  let start = index;
  for (let k = index - 1; k >= 0; k -= 1) {
    if (pyOpen(at(k))) continue;
    const line = lines[k] ?? "";
    if (pyBlankOrComment(line)) continue;
    if (!PY_DECORATOR.test(line)) break;
    if (pyIndentOf(line) !== indent) return undefined;
    start = k;
  }

  for (let k = start - 1; k >= 0 && CUT_AS_COMMENT.test(lines[k] ?? ""); k -= 1) {
    if (pyOpen(at(k)) || !/^[ \t\f]*#/.test(lines[k] ?? "")) return undefined;
  }

  // A signature that runs over several lines leaves its bracket open, so its
  // lines are kept as any other the opener leaves open.
  let end = index;
  for (let i = index + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (pyOpen(at(i))) end = i;
    else if (pyBlankOrComment(line)) {
      if (pyIndentOf(line) > indent && /#/.test(line)) end = i;
    } else if (pyIndentOf(line) > indent) end = i;
    else break;
  }
  if (pyOpen(at(end + 1))) return undefined;

  for (let k = index + 1; k <= end; k += 1) {
    const line = lines[k] ?? "";
    if (pyIndentOf(line) <= indent && PY_OPENER.test(line)) return undefined;
  }
  return { start, end };
}

/**
 * The 1-based span of the block opening on `line`, closed the way this file
 * closes any other: braces back to zero, the Ruby `end` at the opener's
 * indent, or for Python the last line indented deeper than the `def`, from
 * its first decorator (pythonSpanAt). A Python line that is not a `def` gets
 * no span. The segment extractor asks what the opener declares first, and
 * this does not, because a test case opens with a call (`it`, `describe`, `func
 * TestX`) rather than a declaration. Go and Rust are read as brace languages
 * here even though the extractor does not read them yet, because the audit
 * lists their cases. A Rust case opens at its first attribute line, and the
 * braces are counted from there, so the `fn` has to open its body within the
 * next three lines: a case with four or more attribute lines gets no span and
 * is left untouched.
 */
export function blockSpanAt(path: string, lines: readonly string[], line: number): { start: number; end: number } | undefined {
  const index = line - 1;
  if (index < 0 || index >= lines.length) return undefined;
  if (/\.py$/i.test(path)) {
    const span = pythonSpanAt(lines, index);
    return span === undefined ? undefined : { start: span.start + 1, end: span.end + 1 };
  }
  const known = languageFor(path);
  const language = known === "unknown" && /\.(go|rs)$/i.test(path) ? "brace" : known;
  // A Ruby brace block has no `end` of its own, so the next `end` at its indent
  // belongs to a later sibling. Only a `do` opener is bounded.
  if (language === "ruby" && !RUBY_DO_OPENER.test(lines[index] ?? "")) return undefined;
  const end = language === "ruby" ? rubyEndAt(lines, index) : language === "brace" ? braceEndAt(lines, index) : undefined;
  return end === undefined ? undefined : { start: line, end };
}

// ---------------------------------------------------------------------------

/** Innermost declaration block that fully contains [start, end]. */
function enclosingBlock(lines: string[], language: Language, start: number, end: number): Block | undefined {
  if (language === "unknown") return undefined;
  const at = language === "ruby" ? rubyBlockAt : braceBlockAt;
  for (let index = start - 1; index >= 0; index -= 1) {
    const block = at(lines, index);
    if (block && block.end >= end && block.start <= start) return block;
  }
  return undefined;
}

function clipToMaxLines(cluster: Cluster, totalLines: number, maxLines: number): { start: number; end: number } {
  let start = Math.max(1, cluster.start - CONTEXT);
  let end = Math.min(totalLines, cluster.end + CONTEXT);
  // Trim the larger side first so the cluster stays roughly centered.
  while (end - start + 1 > maxLines && (start < cluster.start || end > cluster.end)) {
    const leading = cluster.start - start;
    const trailing = end - cluster.end;
    if (trailing > 0 && trailing >= leading) end -= 1;
    else if (leading > 0) start += 1;
    else break;
  }
  if (end - start + 1 > maxLines) end = start + maxLines - 1;
  return { start, end: Math.min(end, totalLines) };
}

/** Source text for [startLine, endLine] with 1-based `${n}: ` prefixes. */
export function numberLines(lines: string[], startLine: number, endLine: number): string {
  const out: string[] = [];
  for (let n = startLine; n <= endLine; n += 1) {
    out.push(`${n}: ${lines[n - 1] ?? ""}`);
  }
  return out.join("\n");
}

/** Cut a cluster into runs that each span at most `maxLines`. */
function cutIntoRuns(cluster: Cluster, maxLines: number): Cluster[] {
  const runs: Cluster[] = [];
  for (const line of cluster.lines) {
    const last = runs[runs.length - 1];
    if (last && line - last.start < maxLines) {
      last.end = line;
      last.lines.push(line);
    } else {
      runs.push({ start: line, end: line, lines: [line] });
    }
  }
  return runs;
}

/**
 * Split `wanted`, uncovered lines between the 0-based `from` and `to`, by the
 * declarations that open there. A declaration of at most `maxLines` is one
 * piece, a longer one is walked inside, and what no declaration holds is
 * clustered on its own.
 */
function splitByDeclaration(
  lines: string[],
  language: Language,
  wanted: number[],
  from: number,
  to: number,
  maxLines: number,
): Cluster[] {
  const at = language === "ruby" ? rubyBlockAt : language === "brace" ? braceBlockAt : () => undefined;
  const pieces: Cluster[] = [];
  let loose = wanted;
  let index = from;
  while (index < to) {
    const block = at(lines, index);
    if (!block) {
      index += 1;
      continue;
    }
    const inside = (n: number): boolean => n >= block.start && n <= block.end;
    const held = loose.filter(inside);
    if (held.length > 0) {
      loose = loose.filter((n) => !inside(n));
      if (block.end - block.start + 1 <= maxLines) {
        pieces.push({ start: held[0]!, end: held[held.length - 1]!, lines: held });
      } else {
        pieces.push(...splitByDeclaration(lines, language, held, index + 1, block.end, maxLines));
      }
    }
    index = block.end;
  }
  return [...pieces, ...clusterLines(loose).flatMap((cluster) => cutIntoRuns(cluster, maxLines))];
}

export function buildSegments(args: BuildSegmentsArgs): Segment[] {
  const { path, source, coverage, maxLines, maxPerFile } = args;
  const missing = uncoveredLines(coverage);
  if (missing.length === 0 || maxPerFile <= 0 || maxLines <= 0) return [];

  const lines = source.split(/\r?\n/);
  const totalLines = lines.length;
  const language = languageFor(path);
  // A single line always fits, so it goes through before its span is compared.
  const clusters = clusterLines(missing.filter((n) => n >= 1 && n <= totalLines)).flatMap((cluster) =>
    cluster.lines.length === 1 || cluster.end - cluster.start < maxLines
      ? [cluster]
      : splitByDeclaration(lines, language, cluster.lines, 0, totalLines, maxLines),
  );

  const segments: Segment[] = [];
  for (const cluster of clusters) {
    const block = enclosingBlock(lines, language, cluster.start, cluster.end);
    let startLine: number;
    let endLine: number;
    let symbol: string | undefined;

    if (block && block.end - block.start + 1 <= maxLines) {
      startLine = block.start;
      endLine = block.end;
      symbol = block.symbol;
    } else {
      const clipped = clipToMaxLines(cluster, totalLines, maxLines);
      startLine = clipped.start;
      endLine = clipped.end;
      symbol = block?.symbol;
    }

    const existing = segments.find((s) => s.startLine === startLine && s.endLine === endLine);
    if (existing) {
      for (const line of cluster.lines) {
        if (!existing.uncoveredLines.includes(line)) existing.uncoveredLines.push(line);
      }
      existing.uncoveredLines.sort((a, b) => a - b);
      continue;
    }

    segments.push({
      path,
      startLine,
      endLine,
      uncoveredLines: [...cluster.lines],
      text: numberLines(lines, startLine, endLine),
      ...(symbol ? { symbol } : {}),
    });
  }

  // Target ordering's idea one level down: `maxPerFile` decides which holes in
  // this file get a prompt, and a branchy hole is worth more than a longer
  // straight-line one, so weight the line count by branch density. Size stays
  // linear here, unlike the cross-file score: these holes are all in one file
  // and a longer one really does need more of the prompt budget.
  const weights = new Map(
    segments.map((s) => {
      const text = s.uncoveredLines.map((n) => lines[n - 1] ?? "").join("\n");
      return [s, s.uncoveredLines.length * branchWeight(branchCount(text), s.uncoveredLines.length)] as const;
    }),
  );
  segments.sort((a, b) => weights.get(b)! - weights.get(a)! || a.startLine - b.startLine);
  return segments.slice(0, maxPerFile);
}
