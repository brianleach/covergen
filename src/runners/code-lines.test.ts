import { readFileSync } from "node:fs";
import { glob } from "node:fs/promises";
import { resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { codeLines, uncalledLines } from "./code-lines.js";

/** The source lines `codeLines` keeps, trimmed, so a case reads without counting. */
function kept(source: string): string[] {
  const lines = source.split("\n");
  return [...codeLines(source)].map((n) => lines[n - 1]!.trim());
}

describe("codeLines", () => {
  it("returns 1-based line numbers", () => {
    expect([...codeLines("\nconst a = 1;\n\nrun(a);\n")]).toEqual([2, 4]);
    expect([...codeLines("")]).toEqual([]);
  });

  it("leaves out blank lines and lines of brackets, commas and semicolons", () => {
    expect(kept("call({\n  a,\n  },\n\n  [\n  ],\n);\n} else {")).toEqual(["call({", "a,", "} else {"]);
  });

  it("leaves out comments, and keeps code beside one", () => {
    expect(kept("#!/usr/bin/env node\n// one\n/* two\n three */\n/** doc */ a();\nb(); // four")).toEqual(["/** doc */ a();", "b(); // four"]);
  });

  it("does not read a comment, a quote or a declaration out of a string", () => {
    expect(kept('a("// x");\nb("/*");\nc("it\'s `");\n"use strict";\nd("one \\\nimport \\\n");')).toEqual([
      'a("// x");', 'b("/*");', 'c("it\'s `");', '"use strict";', 'd("one \\', '");',
    ]);
  });

  it("leaves out template text and keeps the code inside a hole", () => {
    const source = "const t = `first\n  text // not a comment\n  ${\n    pick({ a: `in ${b}` })\n  } more\ninterface X {\n`;\nafter();";
    expect(kept(source)).toEqual(["const t = `first", "pick({ a: `in ${b}` })", "`;", "after();"]);
  });

  // Each holds one lone backtick inside a literal. Read as code it would open a
  // template that never closes, and the comment line would then count.
  it.each([
    "/`/.test(x);", "const r = /[/]`/;", "if (x) /`/.test(y);", "return /\\/*`/g;", "!/`/.test(z);", "a(/'/, /`/);", "d('`');",
  ])("does not open a template inside the literal in %s", (line) => {
    expect(kept(`${line}\n// gone\nlast();`)).toEqual([line, "last();"]);
  });

  // The other way round: read as the start of a regex or a string, the slash or the
  // apostrophe would swallow the backtick that opens the template.
  it.each([
    "a = (b) / 2 + `/", "a = b[0] / 2 + `/", "a = b++ / 2 + `/", "a = b! / 2 + `/", "a = b.return / 2 + `/",
    "a = <b>c</b>{`/", "a = <B c={d} />{`/", "a = <p>Don't {`'",
  ])("opens the template after the division or JSX in %s", (line) => {
    expect(kept(`${line}\n// text\n\`;\n// gone\nlast();`)).toEqual([line, "`;", "last();"]);
  });

  it("leaves out imports, over several lines too", () => {
    const source = [
      'import "./side-effect.js";', 'import a, { b } from "./a.js";', "import type {", "  C,", "  D as E,", "} from './c.js'",
      'import * as f from "f"', 'import data from "./d.json" with { type: "json" };',
      'const lazy = await import("./g.js");', 'import("./h.js");', "import.meta.url;", 'import i from "i"; run(i);',
    ].join("\n");
    expect(kept(source)).toEqual(['const lazy = await import("./g.js");', 'import("./h.js");', "import.meta.url;", 'import i from "i"; run(i);']);
  });

  it("leaves out export lists and re-exports, and keeps exported code", () => {
    const source = [
      "export {", "  a,", "  b as c,", "};", 'export { d } from "./d.js";', 'export * from "./e.js";', 'export * as f from "./f.js"',
      'export type { G } from "./g.js";', "export const h = 1;", "export default h;",
    ].join("\n");
    expect(kept(source)).toEqual(["export const h = 1;", "export default h;"]);
  });

  it("leaves out interfaces, over several lines too", () => {
    const source = [
      "export interface A<T extends { x: 1 } = { x: 1 }>", "  extends B<{ y: () => void }> {", "  c: { d: string };", "  e(): void;", "}",
      "declare interface F { g: 1 } run();", "last();",
    ].join("\n");
    expect(kept(source)).toEqual(["declare interface F { g: 1 } run();", "last();"]);
  });

  it("leaves out type aliases, with and without a semicolon", () => {
    const source = [
      'export type A = "a" | "b";', "type B =", "  | { c: 1; d: 2 }", "  | ((e: string) => void)", "run();",
      "type F<T> = T extends string", "  ? keyof", "    T", "  : never", "[1].map(run);",
      "function g() {", "  type H = Array<", "    string", "  >", "  return 1;", "}", "if (x) {", "  type I = 1 }", "last();",
    ].join("\n");
    expect(kept(source)).toEqual(["run();", "[1].map(run);", "function g() {", "return 1;", "if (x) {", "last();"]);
  });

  it("keeps values named type or interface", () => {
    const source = "type = 1;\ntype(a);\nconst o = {\n  type: 2,\n  interface: 3,\n};";
    expect(kept(source)).toEqual(["type = 1;", "type(a);", "const o = {", "type: 2,", "interface: 3,"]);
  });

  it("counts every line that is not blank when it loses its place", () => {
    expect(kept("// note\na();\nb(`never closed);\nc();")).toEqual(["// note", "a();", "b(`never closed);", "c();"]);
    expect(kept("/* never closed\na();")).toEqual(["/* never closed", "a();"]);
    expect(kept("a(`${b\nc();")).toEqual(["a(`${b", "c();"]);
    // Not even an import is dropped then.
    expect(kept('import "a";\n/* never closed')).toEqual(['import "a";', "/* never closed"]);
    expect(kept('import "a";\nb(`${c')).toEqual(['import "a";', "b(`${c"]);
  });

  it("carries a string over an escaped line break, CRLF included", () => {
    for (const eol of ["\n", "\r\n"]) {
      expect(kept(`a("b \\${eol}\`");${eol}// gone${eol}last();`)).toEqual(['a("b \\', '`");', "last();"]);
    }
  });

  it("keeps line numbers when a declaration sits inside another", () => {
    expect(kept("type A = {\n  type B = 1;\n};\nlast();")).toEqual(["last();"]);
  });

  it("ends a type at the bracket that closes its block", () => {
    expect(kept("if (x) {\n  type A = 1 } run();\nlast();")).toEqual(["if (x) {", "type A = 1 } run();", "last();"]);
  });

  it("counts a declaration that never closes, and still finds the next one", () => {
    expect(kept("function f() {\n  interface A; }\ntype B = 1;\na();")).toEqual(["function f() {", "interface A; }", "a();"]);
  });

  it("drops no code line of this repo's own source", async () => {
    const root = resolve(import.meta.dirname, "..");
    const dropped: string[] = [];
    let files = 0;
    for await (const rel of glob("**/*.ts", { cwd: root })) {
      files += 1;
      const text = readFileSync(resolve(root, rel), "utf8");
      const got = codeLines(text);
      for (const line of parsedCodeLines(rel, text)) if (!got.has(line)) dropped.push(`${rel}:${line}`);
    }
    expect(files).toBeGreaterThan(100);
    expect(dropped).toEqual([]);
  }, 60_000);
});

const PUNCTUATION = new Set([
  ts.SyntaxKind.OpenBraceToken, ts.SyntaxKind.CloseBraceToken, ts.SyntaxKind.OpenParenToken, ts.SyntaxKind.CloseParenToken,
  ts.SyntaxKind.OpenBracketToken, ts.SyntaxKind.CloseBracketToken, ts.SyntaxKind.CommaToken, ts.SyntaxKind.SemicolonToken,
  // The text after a template hole. Its line holds code only if another token starts there.
  ts.SyntaxKind.TemplateMiddle, ts.SyntaxKind.TemplateTail, ts.SyntaxKind.EndOfFileToken,
]);

/** Lines a code token starts on, by the TypeScript parser, outside imports, export lists and types. */
function parsedCodeLines(name: string, text: string): Set<number> {
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  const out = new Set<number>();
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return;
    if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) return;
    const children = node.getChildren(file);
    if (children.length > 0) children.forEach(visit);
    else if (!PUNCTUATION.has(node.kind) && node.getWidth(file) > 0) out.add(file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1);
  };
  visit(file);
  return out;
}

describe("uncalledLines", () => {
  /** The lines listed for `source`. A function is `line name calls`. */
  const lines = (source: string, ...functions: string[]): number[] =>
    [...uncalledLines(source, functions.map((fn) => {
      const [line, name, calls] = fn.split(" ");
      return { line: Number(line), name: name!, calls: Number(calls) };
    }))];

  it("lists from the line after the opening brace to the closing one, for uncalled functions only", () => {
    const source = "function a(x) {\n  if (x) {\n    b();\n  }\n}\nfunction b() {\n  c();\n}\n";
    expect(lines(source, "1 a 0", "6 b 0")).toEqual([2, 3, 4, 5, 7, 8]);
    expect(lines(source, "1 a 0", "6 b 2")).toEqual([2, 3, 4, 5]);
    expect(lines(source, "1 a 1", "6 b 1")).toEqual([]);
  });

  it.each([
    "function f() {", "export async function* f<T>(a: T): AsyncGenerator<T, void> {", "const f = async (a) => {",
    'const f = (a: string): "x" | Y[] => {', "  get size(): number {", "function f(a = ')') {", "function f(a = (1 + 2)){",
  ])("finds the body of %s", (head) => {
    expect(lines(`${head}\n  "}";\n}\n`, "1 f 0")).toEqual([2, 3]);
  });

  it("finds the body after parameters over several lines", () => {
    expect(lines("function f(\n  a,\n  b,\n) {\n  a();\n}\n", "1 f 0")).toEqual([5, 6]);
  });

  // The braces after these are not the uncalled function's body, or may not be.
  it.each([
    "const f = (a) => run(a);", "list.map((a) => a);", "list.forEach((a) => {", "const f = a => {", "run(1, function () {",
    "const x = pick((a) => a) + {", "const f = wrap((a) => a), g = {", "function f(a): { b: 1 } {",
    "if (list.some((a) => a)) {", "} else if (list.some((a) => a)) {", "for (const x of list.filter((a) => a)) {",
    "while (list.some((a) => a)) {", "switch (list.find((a) => a)) {", "class A extends mix((a) => a) {",
    "case pick((a) => a): {", "case pick((a) => a): try {", "const x = b ? pick((a) => a) : C {", "pick((a) => a)",
  ])("lists nothing after %s", (head) => {
    expect(lines(`${head}\n{\n  ran();\n}\n}\n`, "1 f 0")).toEqual([]);
  });

  it("lists nothing when another function starting on the same line was called", () => {
    const source = "const f = (cb = () => 1) => {\n  cb();\n};\n";
    expect(lines(source, "1 f 1", "1 cb 0")).toEqual([]);
    expect(lines(source, "1 f 0", "1 cb 0")).toEqual([2, 3]);
  });

  it("lists nothing when a function that was called starts inside the body", () => {
    const source = "function f() {\n  return () => {\n    run();\n  };\n}\n";
    expect(lines(source, "1 f 0", "2 g 1")).toEqual([]);
    expect(lines(source, "1 f 0", "2 g 0")).toEqual([2, 3, 4, 5]);
    // On the closing line too, which is the last one listed.
    expect(lines("function f() {\n  a();\n} const g = () => 1;\n", "1 f 0", "3 g 1")).toEqual([]);
  });

  it("lists nothing for a class initializer, which can carry another function's line", () => {
    const source = "function f() {\n  a();\n}\n";
    expect(lines(source, "1 <static_initializer> 0")).toEqual([]);
    expect(lines(source, "1 <instance_members_initializer> 0")).toEqual([]);
  });

  it("leaves out a closing line with other code after the brace", () => {
    expect(lines("on({ f() {\n  a();\n}, g: b() });\n", "1 f 0")).toEqual([]);
    expect(lines("const f = () => {\n  a();\n}; b();\n", "1 f 0")).toEqual([2]);
    expect(lines("const f = () => {\n  a(); }; // b();\n", "1 f 0")).toEqual([2]);
  });

  it("lists nothing when the text cannot be followed or the line is not there", () => {
    expect(lines("function f() {\n  a();\n}\nconst t = `open;\n", "1 f 0")).toEqual([]);
    expect(lines("function f() {\n  a();\n", "1 f 0")).toEqual([]);
    expect(lines("{\n  a();\n}\nfunction f(\n", "4 f 0")).toEqual([]);
    expect(lines("const f = 1;\nfunction g() {\n  a();\n}\n", "1 f 0", "9 h 0")).toEqual([]);
  });
});
