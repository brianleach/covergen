import { readFileSync } from "node:fs";
import { glob } from "node:fs/promises";
import { resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { codeLines } from "./code-lines.js";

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
