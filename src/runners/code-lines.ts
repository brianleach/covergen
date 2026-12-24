/**
 * Which lines of a JavaScript or TypeScript file hold code.
 *
 * Node's lcov has an entry for every line of a file a test loaded, comments, blank
 * lines and type declarations included, and marks many of them as hit once the file
 * loads. Without this a test would be credited with covering an interface.
 *
 * This works on text, not a syntax tree, so it can be wrong. It is written to be
 * wrong in one direction: a line it cannot place counts as code. A line counted by
 * mistake wastes a little prompt, while a line dropped by mistake hides code.
 */

/** Words an expression follows, so a `/` or a quote right after one opens a literal. */
const BEFORE_EXPRESSION = new Set([
  "await", "case", "default", "delete", "do", "else", "export", "extends", "from", "import",
  "in", "instanceof", "new", "of", "return", "throw", "typeof", "void", "yield",
]);

/**
 * `source` with comments, string contents, template text and regex bodies turned
 * into spaces. Newlines and the opening and closing marks stay, so every line keeps
 * its number and a line holding only a string still reads as code. Undefined when a
 * comment or a template never closes, which means the scan lost its place.
 */
function blankLiterals(source: string): string | undefined {
  const out = source.split("");
  const blank = (from: number, to: number): void => {
    for (let i = from; i < to; i += 1) if (out[i] !== "\n") out[i] = " ";
  };
  /** Brace depth at each `${` still open, so its `}` is told apart from any other. */
  const holes: number[] = [];
  /** Per open paren, whether it holds the condition of an `if` or a loop. */
  const parens: boolean[] = [];
  let braces = 0;
  let afterCondition = false;
  /** Index of the last character that was neither space nor comment, or -1. */
  let prev = -1;

  const wordBefore = (end: number): string => {
    const word = /[\p{L}\p{N}_$]+$/u.exec(source.slice(Math.max(0, end - 40), end))?.[0] ?? "";
    // `.return` is a property name, never the keyword.
    return source[end - word.length - 1] === "." ? "" : word;
  };
  const isWord = (i: number): boolean => /[\p{L}\p{N}_$]/u.test(source[i] ?? "");

  /** An apostrophe inside a word is JSX text, not a string. */
  const inWord = (i: number): boolean => prev === i - 1 && isWord(prev) && !BEFORE_EXPRESSION.has(wordBefore(i));
  const opensRegex = (i: number): boolean => {
    if (prev === -1) return true;
    const p = source[prev]!;
    if (isWord(prev)) return BEFORE_EXPRESSION.has(wordBefore(prev + 1));
    if (p === ")") return afterCondition;
    // `<` before a slash is a closing tag, and `/>` after `}` ends a tag.
    if ("]\"'`/<.".includes(p)) return false;
    if (p === "}") return source[i + 1] !== ">";
    if ((p === "+" || p === "-") && source[prev - 1] === p) return false;
    // `x! / 2` is a non-null assertion, `!/x/` a negation.
    if (p === "!") return !(isWord(prev - 1) || source[prev - 1] === ")" || source[prev - 1] === "]");
    return true;
  };
  /** Index of the slash that closes the regex opening at `i`, or -1 when none does on the line. */
  const regexEnd = (i: number): number => {
    let inClass = false;
    for (let j = i + 1; j < source.length && source[j] !== "\n"; j += 1) {
      if (source[j] === "\\") j += 1;
      else if (source[j] === "[") inClass = true;
      else if (source[j] === "]") inClass = false;
      else if (source[j] === "/" && !inClass) return j;
    }
    return -1;
  };
  /** Index of the quote that closes the string opening at `i`, or -1. A backslash carries it over a line. */
  const stringEnd = (i: number): number => {
    for (let j = i + 1; j < source.length && source[j] !== "\n"; j += 1) {
      if (source[j] === "\\") j += source[j + 1] === "\r" && source[j + 2] === "\n" ? 2 : 1;
      else if (source[j] === source[i]) return j;
    }
    return -1;
  };
  /** Blank template text from `from`, and return the index after its backtick or its next `${`. */
  const templateText = (from: number): number | undefined => {
    for (let j = from; j < source.length; j += 1) {
      if (source[j] === "\\") j += 1;
      else if (source[j] === "`") {
        blank(from, j);
        prev = j;
        return j + 1;
      } else if (source[j] === "$" && source[j + 1] === "{") {
        blank(from, j + 2);
        holes.push(braces);
        prev = j + 1;
        return j + 2;
      }
    }
    return undefined;
  };

  let i = 0;
  if (source.startsWith("#!")) {
    i = source.indexOf("\n") === -1 ? source.length : source.indexOf("\n");
    blank(0, i);
  }
  while (i < source.length) {
    const c = source[i]!;
    if (/\s/.test(c)) {
      i += 1;
      continue;
    }
    if (c === "/" && source[i + 1] === "/") {
      const end = source.indexOf("\n", i);
      blank(i, end === -1 ? source.length : end);
      i = end === -1 ? source.length : end;
      continue;
    }
    if (c === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      if (end === -1) return undefined;
      blank(i, end + 2);
      i = end + 2;
      continue;
    }
    if (c === "`" || (c === "}" && holes.at(-1) === braces)) {
      if (c === "}") {
        holes.pop();
        blank(i, i + 1);
      }
      const next = templateText(i + 1);
      if (next === undefined) return undefined;
      i = next;
      continue;
    }
    let end = -1;
    if ((c === "'" || c === '"') && !inWord(i)) end = stringEnd(i);
    else if (c === "/" && opensRegex(i)) end = regexEnd(i);
    if (end !== -1) {
      blank(i + 1, end);
      prev = end;
      i = end + 1;
      continue;
    }
    if (c === "{") braces += 1;
    else if (c === "}") braces -= 1;
    else if (c === "(") parens.push(/^(?:if|while|for|with)$/.test(wordBefore(prev + 1)));
    else if (c === ")") afterCondition = parens.pop() ?? false;
    prev = i;
    i += 1;
  }
  return holes.length > 0 ? undefined : out.join("");
}

/** A blanked string, then optional import attributes and the semicolon. */
const FROM = String.raw`(["'])[^\S\n]*\1(?:\s*(?:with|assert)\s*\{[^}]*\})?[^\S\n]*;?`;
/** Imports, `export { ... }` and `export * from`, each starting its own line. */
const MODULE_LISTS = [
  new RegExp(String.raw`^[^\S\n]*import\b\s*(?:[^;"'\x60()=]*?\bfrom\s*)?${FROM}`, "gm"),
  new RegExp(String.raw`^[^\S\n]*export\b\s*(?:type\b\s*)?\*[^;"'\x60()=]*?\bfrom\s*${FROM}`, "gm"),
  new RegExp(String.raw`^[^\S\n]*export\b\s*(?:type\b\s*)?\{[^}]*\}(?:\s*from\s*${FROM})?[^\S\n]*;?`, "gm"),
];
const TYPE_DECLARATION =
  /^[^\S\n]*(?:export[^\S\n]+)?(?:default[^\S\n]+)?(?:declare[^\S\n]+)?(?:(interface)[^\S\n]+[\p{L}\p{N}_$]+|type[^\S\n]+[\p{L}\p{N}_$]+\s*(?=[=<]))/gmu;
/** What a type cannot end on, so the line after it still belongs to the type. */
const TYPE_GOES_ON = /(?:[=|&?:,.]|=>|(?<![\p{L}\p{N}_$.])(?:extends|infer|is|keyof|new|readonly|typeof))$/u;
/** What cannot start a statement, so a line starting with it still belongs to the type above. */
const TYPE_RESUMES = /\s*(?:[|&?:.=]|extends\b)/y;

/**
 * Index just after the `interface` or `type` declaration whose name ends at `from`,
 * or undefined when it never closes.
 */
function typeEnd(text: string, from: number, isInterface: boolean): number | undefined {
  let depth = 0;
  for (let i = from; i < text.length; i += 1) {
    const c = text[i]!;
    if ("([{<".includes(c)) depth += 1;
    else if (")]}".includes(c) || (c === ">" && text[i - 1] !== "=")) {
      // The bracket closes the block the declaration sits in.
      if (depth === 0) return isInterface ? undefined : i;
      depth -= 1;
      if (isInterface && depth === 0 && c === "}") return i + 1;
    } else if (depth > 0) continue;
    else if (c === ";") return isInterface ? undefined : i + 1;
    else if (c === "\n" && !isInterface && !TYPE_GOES_ON.test(text.slice(from, i).trimEnd())) {
      TYPE_RESUMES.lastIndex = i;
      if (!TYPE_RESUMES.test(text)) return i;
    }
  }
  return depth === 0 && !isInterface ? text.length : undefined;
}

const toSpaces = (text: string): string => text.replace(/[^\n]/g, " ");

function blankTypes(text: string): string {
  let out = "";
  let at = 0;
  TYPE_DECLARATION.lastIndex = 0;
  for (let match = TYPE_DECLARATION.exec(text); match; match = TYPE_DECLARATION.exec(text)) {
    const end = typeEnd(text, match.index + match[0].length, match[1] !== undefined);
    if (end === undefined) continue;
    out += text.slice(at, match.index) + toSpaces(text.slice(match.index, end));
    at = end;
    TYPE_DECLARATION.lastIndex = end;
  }
  return out + text.slice(at);
}

/** One function in an lcov record: the `FN` line and name, and its `FNDA` count. */
export interface LcovFunction {
  line: number;
  name: string;
  calls: number;
}

/**
 * Something other than a function head on the line before its first paren: the block
 * after `if (list.some((x) => x)) {` runs although the arrow in it was never called.
 */
const NOT_A_HEAD = /\?|\b(?:case|class|for|if|switch|while)\b/;
/** From a `)` to the brace that opens the body on the same line: an optional return type, an optional arrow. */
const TO_BODY = /[^\S\n]*(?::[^\S\n]*[\p{L}_$"'[][\p{L}\p{N}_$"'<>[\],.|& \t]*?)?(?:[^\S\n]*=>)?[^\S\n]*\{/uy;

/** Index of the bracket that closes the one at `open`, or -1. */
function closing(text: string, open: number, pair: "()" | "{}"): number {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === pair[0]) depth += 1;
    else if (text[i] === pair[1] && (depth -= 1) === 0) return i;
  }
  return -1;
}

/**
 * The 1-based lines inside the bodies of the functions nobody called. From Node 25
 * on, a class makes Node report the functions above it as run once the file loads,
 * while their call count stays 0, and the call count is the one that is right.
 *
 * A line listed here by mistake hides real coverage, so a body that cannot be placed
 * for certain, or that something else says did run, adds nothing.
 */
export function uncalledLines(source: string, functions: readonly LcovFunction[]): Set<number> {
  const out = new Set<number>();
  const text = blankLiterals(source);
  if (text === undefined) return out;
  const starts = [0];
  for (let i = text.indexOf("\n"); i !== -1; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  /** The 1-based line `index` is on, 0 for an index of -1. */
  const lineOf = (index: number): number => starts.findLastIndex((start) => start <= index) + 1;
  const called = functions.filter((fn) => fn.calls > 0);

  for (const fn of functions) {
    // Node names class initializers `<...>` and can give them the wrong line.
    if (fn.name.startsWith("<")) continue;
    const start = starts[fn.line - 1];
    if (start === undefined) continue;
    const paren = text.indexOf("(", start);
    if (lineOf(paren) !== fn.line || NOT_A_HEAD.test(text.slice(start, paren))) continue;
    const parenEnd = closing(text, paren, "()");
    if (parenEnd === -1) continue;
    TO_BODY.lastIndex = parenEnd + 1;
    if (!TO_BODY.test(text)) continue;
    const brace = TO_BODY.lastIndex - 1;
    const braceEnd = closing(text, brace, "{}");
    // 0 when the brace never closes, which leaves no line to list.
    const last = lineOf(braceEnd);
    // This function, another on its line, or one inside it.
    if (called.some((other) => other.line >= fn.line && other.line <= last)) continue;
    // Code after the closing brace is not the function's.
    const after = text.slice(braceEnd + 1, starts[last] ?? text.length);
    const end = /[^\s()[\]{},;]/.test(after) ? last - 1 : last;
    for (let line = lineOf(brace) + 1; line <= end; line += 1) out.add(line);
  }
  return out;
}

/**
 * The 1-based numbers of the lines that hold code. Left out: blank lines, comments,
 * lines of brackets, commas and semicolons, imports, export lists and re-exports,
 * and `interface` and `type` declarations.
 */
export function codeLines(source: string): Set<number> {
  let text = blankLiterals(source);
  if (text !== undefined) {
    for (const list of MODULE_LISTS) text = text.replace(list, toSpaces);
    text = blankTypes(text);
  }
  const out = new Set<number>();
  for (const [i, line] of (text ?? source).split("\n").entries()) {
    if (/[^\s()[\]{},;]/.test(line)) out.add(i + 1);
  }
  return out;
}
