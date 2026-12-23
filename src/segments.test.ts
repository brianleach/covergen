import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { cutSpans } from "./removal.js";
import { blockSpanAt, buildSegments, numberLines, pythonLinesRead, uncoveredLines } from "./segments.js";
import type { FileCoverage } from "./types.js";

function coverage(path: string, lines: Record<number, number>): FileCoverage {
  return { path, lines: new Map(Object.entries(lines).map(([n, hits]) => [Number(n), hits])) };
}

// 1  class Calculator
// 2    def add(a, b)
// 3      a + b
// 4    end
// 5
// 6    def divide(a, b)
// 7      raise ArgumentError, "zero" if b.zero?
// 8
// 9      a / b
// 10   end
// 11 end
const rubySource = [
  "class Calculator",
  "  def add(a, b)",
  "    a + b",
  "  end",
  "",
  "  def divide(a, b)",
  '    raise ArgumentError, "zero" if b.zero?',
  "",
  "    a / b",
  "  end",
  "end",
].join("\n");

// 1  export function formatCents(cents: number): string {
// 2    if (cents < 0) {
// 3      return `-${formatCents(-cents)}`;
// 4    }
// 5    return `$${(cents / 100).toFixed(2)}`;
// 6  }
// 7
// 8  export class Cart {
// 9    private items: number[] = [];
// 10
// 11   add(price: number): void {
// 12     this.items.push(price);
// 13   }
// 14
// 15   total(): number {
// 16     return this.items.reduce((a, b) => a + b, 0);
// 17   }
// 18 }
const tsSource = [
  "export function formatCents(cents: number): string {",
  "  if (cents < 0) {",
  "    return `-${formatCents(-cents)}`;",
  "  }",
  "  return `$${(cents / 100).toFixed(2)}`;",
  "}",
  "",
  "export class Cart {",
  "  private items: number[] = [];",
  "",
  "  add(price: number): void {",
  "    this.items.push(price);",
  "  }",
  "",
  "  total(): number {",
  "    return this.items.reduce((a, b) => a + b, 0);",
  "  }",
  "}",
].join("\n");

// def build spans lines 2..14, longer than the maxLines used in the test.
const longRubySource = [
  "class Report",
  "  def build(rows)",
  "    out = []",
  "    rows.each do |row|",
  "      next if row.nil?",
  "      out << row.to_s",
  "    end",
  '    out << "a"',
  '    out << "b"',
  '    out << "c"',
  '    out << "d"',
  '    out << "e"',
  "    out",
  "  end",
  "end",
].join("\n");

describe("uncoveredLines", () => {
  it("returns instrumented lines with zero hits in ascending order", () => {
    expect(uncoveredLines(coverage("a.rb", { 9: 0, 3: 1, 5: 0, 1: 2 }))).toEqual([5, 9]);
  });

  it("returns an empty list when there is no coverage for the file", () => {
    expect(uncoveredLines(undefined)).toEqual([]);
  });
});

describe("numberLines", () => {
  it("prefixes each line with its 1-based number", () => {
    expect(numberLines(["a", "b", "c"], 2, 3)).toBe("2: b\n3: c");
  });
});

describe("buildSegments (ruby)", () => {
  it("expands a cluster to the enclosing def and names the symbol", () => {
    const segments = buildSegments({
      path: "app/services/calculator.rb",
      source: rubySource,
      coverage: coverage("app/services/calculator.rb", { 2: 1, 3: 1, 6: 1, 7: 0, 9: 0 }),
      maxLines: 50,
      maxPerFile: 8,
    });
    expect(segments).toHaveLength(1);
    const segment = segments[0]!;
    expect(segment.path).toBe("app/services/calculator.rb");
    expect(segment.symbol).toBe("divide");
    expect(segment.startLine).toBe(6);
    expect(segment.endLine).toBe(10);
    expect(segment.uncoveredLines).toEqual([7, 9]);
    expect(segment.text).toBe(
      [
        "6:   def divide(a, b)",
        '7:     raise ArgumentError, "zero" if b.zero?',
        "8: ",
        "9:     a / b",
        "10:   end",
      ].join("\n"),
    );
  });

  it("merges uncovered lines separated by three or fewer intervening lines", () => {
    // Lines 3 and 7 have three lines between them, so they stay in one cluster.
    const merged = buildSegments({
      path: "a.rb",
      source: rubySource,
      coverage: coverage("a.rb", { 3: 0, 7: 0 }),
      maxLines: 5,
      maxPerFile: 8,
    });
    expect(merged).toHaveLength(1);
    expect(merged[0]!.uncoveredLines).toEqual([3, 7]);
  });

  it("splits clusters separated by more than three lines", () => {
    const segments = buildSegments({
      path: "a.rb",
      source: rubySource,
      coverage: coverage("a.rb", { 3: 0, 9: 0 }),
      maxLines: 4,
      maxPerFile: 8,
    });
    expect(segments).toHaveLength(2);
    expect(segments.map((s) => s.uncoveredLines)).toEqual([[3], [9]]);
  });

  it("keeps one segment when two uncovered runs expand to the same def", () => {
    const segments = buildSegments({
      path: "a.rb",
      source: longRubySource,
      coverage: coverage("a.rb", { 3: 0, 13: 0 }),
      maxLines: 50,
      maxPerFile: 8,
    });
    expect(segments).toHaveLength(1);
    expect(segments[0]!.startLine).toBe(2);
    expect(segments[0]!.endLine).toBe(14);
    expect(segments[0]!.uncoveredLines).toEqual([3, 13]);
    expect(segments[0]!.symbol).toBe("build");
  });

  it("falls back to cluster plus context when the enclosing def exceeds maxLines", () => {
    const segments = buildSegments({
      path: "a.rb",
      source: longRubySource,
      coverage: coverage("a.rb", { 8: 0, 9: 0, 10: 0 }),
      maxLines: 8,
      maxPerFile: 8,
    });
    expect(segments).toHaveLength(1);
    const segment = segments[0]!;
    expect(segment.endLine - segment.startLine + 1).toBeLessThanOrEqual(8);
    expect(segment.startLine).toBeLessThan(8);
    expect(segment.endLine).toBeGreaterThan(10);
    expect(segment.uncoveredLines).toEqual([8, 9, 10]);
    expect(segment.symbol).toBe("build");
    expect(segment.text.split("\n")).toHaveLength(segment.endLine - segment.startLine + 1);
  });

  it("never runs past the end of the file", () => {
    const segments = buildSegments({
      path: "a.rb",
      source: "a = 1\nb = 2\n",
      coverage: coverage("a.rb", { 2: 0 }),
      maxLines: 50,
      maxPerFile: 8,
    });
    expect(segments[0]!.startLine).toBe(1);
    expect(segments[0]!.endLine).toBeLessThanOrEqual(3);
  });
});

describe("buildSegments (typescript)", () => {
  it("expands to the enclosing function declaration", () => {
    const segments = buildSegments({
      path: "src/lib/money.ts",
      source: tsSource,
      coverage: coverage("src/lib/money.ts", { 1: 4, 2: 4, 3: 0, 5: 4 }),
      maxLines: 50,
      maxPerFile: 8,
    });
    expect(segments).toHaveLength(1);
    expect(segments[0]!.symbol).toBe("formatCents");
    expect(segments[0]!.startLine).toBe(1);
    expect(segments[0]!.endLine).toBe(6);
  });

  it("expands to the enclosing class method", () => {
    const segments = buildSegments({
      path: "src/lib/cart.ts",
      source: tsSource,
      coverage: coverage("src/lib/cart.ts", { 11: 1, 12: 0 }),
      maxLines: 50,
      maxPerFile: 8,
    });
    expect(segments[0]!.symbol).toBe("add");
    expect(segments[0]!.startLine).toBe(11);
    expect(segments[0]!.endLine).toBe(13);
  });

  it("handles an arrow function assigned to a const", () => {
    const source = [
      "export const clamp = (n: number, lo: number, hi: number): number => {",
      "  if (n < lo) {",
      "    return lo;",
      "  }",
      "  return Math.min(n, hi);",
      "};",
    ].join("\n");
    const segments = buildSegments({
      path: "src/clamp.ts",
      source,
      coverage: coverage("src/clamp.ts", { 1: 2, 3: 0 }),
      maxLines: 50,
      maxPerFile: 8,
    });
    expect(segments[0]!.symbol).toBe("clamp");
    expect(segments[0]!.startLine).toBe(1);
    expect(segments[0]!.endLine).toBe(6);
  });

  it("ranks branchy holes above longer straight-line ones and caps at maxPerFile", () => {
    const source = [
      "export function a(n: number) {",
      "  if (n > 0) return 1;",
      "}",
      "",
      "export function b() {",
      "  const x = 1;",
      "  const y = 2;",
      "  return x + y;",
      "}",
      "",
      "export function c() {",
      "  const p = 1;",
      "  const q = 2;",
      "  const r = 3;",
      "  const s = 4;",
      "  return p + q + r + s;",
      "}",
    ].join("\n");
    const segments = buildSegments({
      path: "src/many.ts",
      source,
      coverage: coverage("src/many.ts", { 2: 0, 8: 0, 13: 0, 14: 0, 15: 0 }),
      maxLines: 50,
      maxPerFile: 2,
    });
    // c has the most uncovered lines and none of them decide anything, so it is
    // the one dropped by the cap.
    expect(segments).toHaveLength(2);
    expect(segments.map((s) => s.symbol)).toEqual(["a", "b"]);
    expect(segments[0]!.uncoveredLines).toEqual([2]);
  });

  it("returns nothing when the file has no coverage entry or nothing is uncovered", () => {
    const args = { path: "src/lib/cart.ts", source: tsSource, maxLines: 50, maxPerFile: 8 };
    expect(buildSegments({ ...args, coverage: undefined })).toEqual([]);
    expect(buildSegments({ ...args, coverage: coverage("src/lib/cart.ts", { 1: 1, 2: 3 }) })).toEqual([]);
  });

  it("falls back to a context window for a file with no detectable declarations", () => {
    const source = Array.from({ length: 20 }, (_, i) => `value${i + 1} = ${i};`).join("\n");
    const segments = buildSegments({
      path: "src/consts.txt",
      source,
      coverage: coverage("src/consts.txt", { 10: 0 }),
      maxLines: 50,
      maxPerFile: 8,
    });
    expect(segments).toHaveLength(1);
    expect(segments[0]!.startLine).toBe(5);
    expect(segments[0]!.endLine).toBe(15);
    expect(segments[0]!.symbol).toBeUndefined();
  });
});

  it("falls back to a context window when a ruby def has no matching end", () => {
    const source = ["def broken(rows)", ...Array.from({ length: 11 }, (_, i) => `  x${i + 1} = ${i}`)].join("\n");
    const segments = buildSegments({
      path: "a.rb",
      source,
      coverage: coverage("a.rb", { 8: 0 }),
      maxLines: 50,
      maxPerFile: 8,
    });
    expect(segments).toHaveLength(1);
    expect(segments[0]!.startLine).toBe(3);
    expect(segments[0]!.endLine).toBe(12);
    expect(segments[0]!.uncoveredLines).toEqual([8]);
    expect(segments[0]!.symbol).toBeUndefined();
  });

  it("falls back to a context window when a declaration's braces never close", () => {
    const source = [
      "export function broken(n: number) {",
      "  if (n > 0) {",
      "    return n;",
      "  }",
      "  const x = 1;",
      "  const y = 2;",
    ].join("\n");
    const segments = buildSegments({
      path: "src/broken.ts",
      source,
      coverage: coverage("src/broken.ts", { 1: 1, 3: 0 }),
      maxLines: 50,
      maxPerFile: 8,
    });
    expect(segments).toHaveLength(1);
    expect(segments[0]!.symbol).toBeUndefined();
    expect(segments[0]!.startLine).toBe(1);
    expect(segments[0]!.endLine).toBe(6);
    expect(segments[0]!.uncoveredLines).toEqual([3]);
  });

  it("stops trimming instead of spinning when the cluster bounds stop shrinking the window", () => {
    // A coverage entry whose line number reports inconsistent values: the clip
    // loop sees a window it can neither trim from the left (`leading` is not
    // positive) nor balance against the right, so it bails out of the loop and
    // falls back to the hard `maxLines` clamp.
    const source = Array.from({ length: 30 }, (_, i) => `value${i + 1} = ${i};`).join("\n");
    let reads = 0;
    const flakyLine = {
      valueOf() {
        reads += 1;
        // 1-2: range filter, 3: window start, 4: window end, 5: loop condition.
        if (reads <= 5) return 10;
        if (reads === 6) return NaN; // the `leading` computation
        return 0;
      },
    };

    const segments = buildSegments({
      path: "src/flaky.txt",
      source,
      coverage: { path: "src/flaky.txt", lines: new Map([[flakyLine, 0]]) } as unknown as FileCoverage,
      maxLines: 3,
      maxPerFile: 8,
    });

    expect(segments).toHaveLength(1);
    // Window opened at 5..15, the loop bailed out, and the clamp cut it to 3 lines.
    expect(segments[0]!.startLine).toBe(5);
    expect(segments[0]!.endLine).toBe(7);
    expect(segments[0]!.symbol).toBeUndefined();
    expect(segments[0]!.text).toBe("5: value5 = 4;\n6: value6 = 5;\n7: value7 = 6;");
  });

describe("buildSegments on a group longer than maxLines", () => {
  const segmentsOf = (path: string, source: string, maxLines: number, maxPerFile = Infinity) =>
    buildSegments({ path, source, coverage: allUncovered(path, source), maxLines, maxPerFile });

  /** Every line of the source at zero, blank ones left out as a coverage tool does. */
  function allUncovered(path: string, source: string): FileCoverage {
    const lines = source.split("\n").flatMap((text, i) => (text.trim() === "" ? [] : [[i + 1, 0] as const]));
    return { path, lines: new Map(lines) };
  }

  /** `count` statements at one indent. */
  const body = (indent: string, count: number): string[] => Array.from({ length: count }, (_, i) => `${indent}use(${i});`);

  const pythonSource = Array.from({ length: 9 }, (_, i) => [`def step_${i}(n):`, ...Array.from({ length: 8 }, (_v, j) => `    n = n + ${j}`), "    return n", ""])
    .flat()
    .join("\n");
  const rubyLong = [
    "class Report",
    ...Array.from({ length: 9 }, (_, i) => [`  def step_${i}(n)`, ...Array.from({ length: 8 }, (_v, j) => `    n += ${j}`), "    n", "  end", ""]).flat(),
    "end",
  ].join("\n");
  const src = import.meta.dirname;
  const ownSources = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
    .map((f): [string, string] => [f, readFileSync(join(src, f), "utf8")]);

  it.each([...ownSources, ["steps.py", pythonSource], ["report.rb", rubyLong]] as [string, string][])(
    "asks only for lines it shows, within the limit, and for each line once: %s",
    (path, source) => {
      const segments = segmentsOf(path, source, 50);
      for (const s of segments) {
        expect(s.endLine - s.startLine + 1).toBeLessThanOrEqual(50);
        expect(s.uncoveredLines.filter((n) => n < s.startLine || n > s.endLine)).toEqual([]);
      }
      const asked = segments.flatMap((s) => s.uncoveredLines).sort((a, b) => a - b);
      expect(asked).toEqual(uncoveredLines(allUncovered(path, source)));
    },
  );

  it("gives two short functions that together exceed the limit a segment each", () => {
    const source = ["function first() {", ...body("  ", 5), "}", "", "function second() {", ...body("  ", 6), "}"].join("\n");
    const segments = segmentsOf("src/two.ts", source, 10);
    expect(segments.map((s) => [s.symbol, s.startLine, s.endLine])).toEqual([
      ["second", 9, 16],
      ["first", 1, 7],
    ]);
  });

  it("leaves the same two functions in one segment when they fit", () => {
    const source = ["function first() {", ...body("  ", 5), "}", "", "function second() {", ...body("  ", 6), "}"].join("\n");
    const segments = segmentsOf("src/two.ts", source, 16);
    expect(segments.map((s) => [s.symbol, s.startLine, s.endLine])).toEqual([[undefined, 1, 16]]);
  });

  it("splits a class over the limit by method and keeps its other lines in pieces of their own", () => {
    const source = ["class Cart {", "  add() {", ...body("    ", 6), "  }", "  drop() {", ...body("    ", 5), "  }", "}"].join("\n");
    const segments = segmentsOf("src/cart.ts", source, 10);
    expect(segments.map((s) => [s.symbol, s.uncoveredLines])).toEqual([
      ["add", [2, 3, 4, 5, 6, 7, 8, 9]],
      ["drop", [10, 11, 12, 13, 14, 15, 16]],
      ["Cart", [1]],
      ["Cart", [17]],
    ]);
  });

  it("splits a ruby class over the limit by method", () => {
    const symbols = segmentsOf("report.rb", rubyLong, 50).map((s) => s.symbol);
    expect(symbols.filter((s) => s?.startsWith("step_"))).toHaveLength(9);
  });

  it("cuts one function over the limit into runs that carry its name", () => {
    const source = ["function long() {", ...body("  ", 23), "}"].join("\n");
    const segments = segmentsOf("src/long.ts", source, 10);
    expect(segments.map((s) => s.symbol)).toEqual(["long", "long", "long"]);
    expect(segments.map((s) => [s.uncoveredLines[0], s.uncoveredLines.at(-1)])).toEqual([[1, 10], [11, 20], [21, 25]]);
  });

  it("finds the function a group starts inside, and asks for nothing in a covered one before it", () => {
    const source = ["function covered() {", ...body("  ", 3), "}", "function first() {", ...body("  ", 6), "}", "const LIMIT = 3;", "function second() {", ...body("  ", 6), "}"].join("\n");
    const all = allUncovered("src/tail.ts", source);
    // `covered` ran, and so did the first two lines of `first`.
    for (let n = 1; n <= 7; n += 1) all.lines.set(n, 1);
    const segments = buildSegments({ path: "src/tail.ts", source, coverage: all, maxLines: 10, maxPerFile: 8 });
    expect(segments.map((s) => [s.symbol, s.uncoveredLines])).toEqual([
      ["second", [15, 16, 17, 18, 19, 20, 21, 22]],
      ["first", [8, 9, 10, 11, 12, 13]],
      [undefined, [14]],
    ]);
  });

  it("still ranks the pieces and stops at maxPerFile", () => {
    const source = Array.from({ length: 4 }, (_, i) => [`function f${i}() {`, ...body("  ", 3 + i), "}"]).flat().join("\n");
    expect(segmentsOf("src/four.ts", source, 10, 2).map((s) => s.symbol)).toEqual(["f3", "f2"]);
  });
});

describe("blockSpanAt (ruby)", () => {
  const path = "spec/lib/fees_spec.rb";
  const lines = readFileSync(join(resolve(import.meta.dirname, "..", "fixtures", "audit-rspec"), path), "utf8").split(/\r?\n/);
  const at = (needle: string): number => lines.findIndex((l) => l.includes(needle)) + 1;

  it("bounds each do case to its own end", () => {
    expect(blockSpanAt(path, lines, at('it "adds the fee and rounds"'))).toEqual({ start: 12, end: 14 });
    expect(blockSpanAt(path, lines, at('it "leaves the amount alone"'))).toEqual({ start: 18, end: 22 });
    expect(blockSpanAt(path, lines, at('it "bands a large amount"'))).toEqual({ start: 34, end: 36 });
  });

  it("bounds nothing for a brace one-liner, which would otherwise reach a later end", () => {
    const brace = at('it("is a module")');
    expect(blockSpanAt(path, lines, brace)).toBeUndefined();
    // The same line with a `do` on it gets past the guard and is bounded by the
    // end that closes the next describe: the span, taking a sibling case with it,
    // that the guard keeps a cut or a rewrite from reaching.
    const opened = [...lines];
    opened[brace - 1] = `${opened[brace - 1]} do`;
    expect(blockSpanAt(path, opened, brace)).toEqual({ start: brace, end: at('describe ".band_for"') + 7 });
  });

  it("bounds a do opener with block arguments", () => {
    expect(blockSpanAt("a_spec.rb", ['it "x" do |example|', "  1", "end"], 1)).toEqual({ start: 1, end: 3 });
  });
});

describe("blockSpanAt (rust)", () => {
  const path = "tests/fees.rs";
  const lines = readFileSync(join(resolve(import.meta.dirname, "..", "fixtures", "audit-rust"), path), "utf8").split(/\r?\n/);

  it("spans a case from its attribute line to the closing brace of its fn", () => {
    expect(blockSpanAt(path, lines, 8)).toEqual({ start: 8, end: 11 });
    expect(blockSpanAt(path, lines, 23)).toEqual({ start: 23, end: 28 });
  });

  it("bounds a case with three attribute lines, and gives four none, which leaves that case untouched", () => {
    const withAttrs = (n: number) => [...Array.from({ length: n }, () => "#[test]"), "fn f() {", "    g();", "}"];
    expect(blockSpanAt("src/a.rs", withAttrs(3), 1)).toEqual({ start: 1, end: 6 });
    expect(blockSpanAt("src/a.rs", withAttrs(4), 1)).toBeUndefined();
  });
});

describe("blockSpanAt (python)", () => {
  const path = "tests/test_fees.py";
  const fixture = readFileSync(join(resolve(import.meta.dirname, "..", "fixtures", "audit-pytest"), path), "utf8").split(/\r?\n/);
  const at = (lines: readonly string[], needle: string): number => lines.findIndex((l) => l.includes(needle)) + 1;
  const span = (lines: string[], needle: string) => blockSpanAt("t/test_a.py", lines, at(lines, needle));

  it("bounds each case of the fixture spec, a decorated one from its decorator and a method within its class", () => {
    expect(blockSpanAt(path, fixture, at(fixture, "def test_adds_fee_and_rounds"))).toEqual({ start: 11, end: 12 });
    expect(blockSpanAt(path, fixture, at(fixture, "def test_waives_member_fee"))).toEqual({ start: 23, end: 28 });
    expect(blockSpanAt(path, fixture, at(fixture, "def test_leaves_amount_alone"))).toEqual({ start: 34, end: 37 });
    expect(blockSpanAt(path, fixture, at(fixture, "def test_clamps_below_zero"))).toEqual({ start: 40, end: 42 });
  });

  it("bounds a module-level case and leaves its trailing blank lines out", () => {
    const lines = ["def test_a():", "    x = 1", "    assert x == 1", "", "", "def test_b():", "    pass"];
    expect(span(lines, "def test_a")).toEqual({ start: 1, end: 3 });
    expect(span(lines, "def test_b")).toEqual({ start: 6, end: 7 });
  });

  it("keeps a blank line inside the body and leaves only the trailing ones out", () => {
    const lines = ["def test_a():", "    x = 1", "", "    assert x == 1", "", "x = 2"];
    expect(span(lines, "def test_a")).toEqual({ start: 1, end: 4 });
  });

  it("starts at the first of several decorators", () => {
    const lines = ["import pytest", "", "@pytest.mark.slow", "@pytest.mark.parametrize('a', [1])", "def test_a(a):", "    assert a"];
    expect(span(lines, "def test_a")).toEqual({ start: 3, end: 6 });
  });

  it("starts at a decorator whose arguments span several lines, not at the line that closes them", () => {
    const lines = ["@pytest.mark.parametrize(", "    'a',", "    [1, 2],", ")", "def test_a(a):", "    assert a"];
    expect(span(lines, "def test_a")).toEqual({ start: 1, end: 6 });
  });

  it("does not take in the decorator of an earlier function", () => {
    const lines = ["@pytest.fixture", "def helper():", "    return 1", "@pytest.mark.slow", "def test_a():", "    assert helper()"];
    expect(span(lines, "def test_a")).toEqual({ start: 4, end: 6 });
    expect(span(lines.filter((l) => l !== "@pytest.mark.slow"), "def test_a")).toEqual({ start: 4, end: 5 });
  });

  it("does not take in a decorator at another indent", () => {
    const lines = ["class TestA:", "    @staticmethod", "    def helper():", "        return 1", "@pytest.mark.slow", "def test_a():", "    pass"];
    expect(blockSpanAt("t/test_a.py", lines, 6)).toEqual({ start: 5, end: 7 });
    expect(blockSpanAt("t/test_a.py", lines, 3)).toEqual({ start: 2, end: 4 });
  });

  it("bounds a class method without its sibling or the class body after it", () => {
    const lines = ["class TestA:", "    def test_one(self):", "        assert 1", "", "    def test_two(self):", "        assert 2", "", "    limit = 3", "", "x = 1"];
    expect(span(lines, "def test_one")).toEqual({ start: 2, end: 3 });
    expect(span(lines, "def test_two")).toEqual({ start: 5, end: 6 });
  });

  it("reads a signature that continues over several lines", () => {
    const lines = ["def test_a(", "    a,", "    b,", "):", "    assert a == b", "", "x = 1"];
    expect(span(lines, "def test_a")).toEqual({ start: 1, end: 5 });
  });

  it("keeps the lines of a triple-quoted string the body opened, whatever their indent", () => {
    const lines = ['def test_a():', '    text = """', "first", "second(", '"""', "    assert text", "", "x = 1"];
    expect(span(lines, "def test_a")).toEqual({ start: 1, end: 6 });
  });

  it("gives no span when a string in the body holds a def, class or decorator line at the def's indent: the accepted limit", () => {
    for (const opener of ["def not_a_case():", "class NotOne:", "@not_a_decorator", "async def nor_this():"]) {
      const lines = ['def test_a():', '    """Docstring.', opener, '"""', "    assert 1", "", "x = 1"];
      expect(span(lines, "def test_a")).toBeUndefined();
    }
  });

  it("keeps continuation lines that only start with the letters of an opener", () => {
    const lines = ["def test_a():", "    rows = [", "default_row,", "classes_seen,", "definitely,", "    ]", "    assert rows", "", "x = 1"];
    expect(span(lines, "def test_a")).toEqual({ start: 1, end: 7 });
  });

  it("keeps the lines of a bracket the body opened, whatever their indent", () => {
    const lines = ["def test_a():", "    rows = [", "1,", "2,", "]", "    assert rows", "x = 1"];
    expect(span(lines, "def test_a")).toEqual({ start: 1, end: 6 });
  });

  it("does not read a bracket inside a string or a comment as open", () => {
    const lines = ["def test_a():", "    assert '(' == '(' # [", "x = 1"];
    expect(span(lines, "def test_a")).toEqual({ start: 1, end: 2 });
  });

  it("does not read a bracket after an escaped quote as open", () => {
    const lines = ["def test_a():", '    assert "say \\"(\\"" == x', "x = 1"];
    expect(span(lines, "def test_a")).toEqual({ start: 1, end: 2 });
  });

  it("gives no span when a one-quote string is left open at the end of a line", () => {
    const lines = ["def test_a():", "    s = 'unclosed", "x = 1"];
    expect(span(lines, "def test_a")).toBeUndefined();
    expect(span(["def test_a():", "    s = 'one", "two'", "z = 1"], "def test_a")).toBeUndefined();
    // A backslash carries it on, which Python accepts.
    expect(span(["def test_a():", "    s = 'one \\", "two'", "x = 1"], "def test_a")).toEqual({ start: 1, end: 3 });
  });

  it("gives no span for a stray closing bracket, which no valid body holds", () => {
    const lines = ["def test_a():", "    x = 1)", "    y = (", "2)", "    assert y", "z = 1"];
    expect(span(lines, "def test_a")).toBeUndefined();
    expect(span(["def test_a():", '    assert f"{x)(}"', "z = 1"], "def test_a")).toBeUndefined();
    expect(span(["def test_a():", '    assert f"{x)}"', "z = 1"], "def test_a")).toBeUndefined();
    expect(span(["def test_a():", '    assert f"{x]}"', "z = 1"], "def test_a")).toBeUndefined();
  });

  describe("f-strings", () => {
    // The redundant case holds a Python 3.12 f-string whose field reuses the
    // string's own quote. Read as ending the string, the `(` would stay open
    // and the span would run to the end of the file, taking both later cases.
    const spec = [
      "def test_weak():",
      "    band_for(900)",
      "",
      "def test_kept_one():",
      "    assert add_fee(200, 0.05) == 210",
      "",
      "def test_redundant():",
      '    label = f"{"(" + str(amount)}"',
      "    assert label",
      "",
      "def test_kept_two():",
      "    assert clamp(-5) == 0",
      "",
      "def test_kept_three():",
      "    assert clamp(7) == 7",
    ];

    it("reads a field that reuses the string's quote, so a cut keeps the cases after it", () => {
      const at7 = blockSpanAt("t/test_a.py", spec, 7);
      expect(at7).toEqual({ start: 7, end: 9 });
      const cut = cutSpans(spec.join("\n"), [at7!]);
      expect(cut).toContain("def test_kept_two():");
      expect(cut).toContain("def test_kept_three():");
      expect(cut).not.toContain("test_redundant");
    });

    it("reads doubled braces as literal text, not a field", () => {
      expect(span(["def test_a():", '    assert f"{{(}}" == "{(}"', "x = 1"], "def test_a")).toEqual({ start: 1, end: 2 });
    });

    it("reads an f-string nested two deep in fields", () => {
      expect(span(["def test_a():", '    assert f"{f"{f"{"("}"}"}" == "("', "x = 1"], "def test_a")).toEqual({ start: 1, end: 2 });
    });

    it("reads a format spec, nested field included, as part of its field", () => {
      expect(span(["def test_a():", '    assert f"{x:(>{w}}" == y', "x = 1"], "def test_a")).toEqual({ start: 1, end: 2 });
      expect(span(["def test_a():", "    assert f\"{x:'<9}\" == y", "x = 1"], "def test_a")).toEqual({ start: 1, end: 2 });
      expect(span(["def test_a():", '    assert f"{d["k"]!r:>{w}}" == y', "x = 1"], "def test_a")).toEqual({ start: 1, end: 2 });
    });

    it("keeps a field that spans lines inside a triple-quoted f-string, whatever their indent", () => {
      const lines = ["def test_a():", '    s = f"""a {', "x + (1", ")", '} b"""', "    assert s", "", "y = 1"];
      expect(span(lines, "def test_a")).toEqual({ start: 1, end: 6 });
    });

    // A backslash before a brace in an f-string is no escape of the brace: the
    // field still opens. Read as an escape, the field's quotes would close the
    // string and open a triple-quoted one that a sibling's comment closes.
    const raw = [
      "def test_a():",
      `    x = rf"\\{'" """'}"`,
      "    assert x",
      "",
      "",
      "def test_b():",
      "    y = 1",
      '    assert y  # """',
      "",
      "",
      "def test_c():",
      "    assert True",
    ];

    it("opens a field after a backslash in a raw f-string, so a cut keeps the cases after it", () => {
      const first = blockSpanAt("t/test_a.py", raw, 1);
      expect(first).toEqual({ start: 1, end: 3 });
      const cut = cutSpans(raw.join("\n"), [first!]);
      expect(cut).toContain("def test_b():");
      expect(cut).toContain("def test_c():");
      expect(cut).toContain('    assert y  # """');
      expect(cut).not.toContain("test_a");
    });

    it("opens a field after a backslash in an f-string that is not raw", () => {
      const lines = ["def test_a():", `    x = f"\\{6}(" + f"\\{'" """'}"`, "    assert x", "", "def test_b():", '    y = 1  # """', "", "x = 1"];
      expect(blockSpanAt("t/test_a.py", lines, 1)).toEqual({ start: 1, end: 3 });
      expect(blockSpanAt("t/test_a.py", lines, 5)).toEqual({ start: 5, end: 6 });
    });

    it("reads a named character as one escape, braces included", () => {
      expect(span(["def test_a():", '    assert f"\\N{BULLET} {x}(" == y', "x = 1"], "def test_a")).toEqual({ start: 1, end: 2 });
      // In a raw f-string the same text is a backslash, an N and a field.
      expect(span(["def test_a():", '    assert rf"\\N{(x)}" == y', "x = 1"], "def test_a")).toEqual({ start: 1, end: 2 });
      // There the field may hold a closing brace in a string, which a named
      // character read would have ended on.
      expect(span(["def test_a():", '    assert rf"\\N{"}("}" == y', "x = 1"], "def test_a")).toEqual({ start: 1, end: 2 });
    });

    it("keeps an escaped quote from closing a raw string", () => {
      expect(span(["def test_a():", "    assert r\"\\\"(\" == y", "x = 1"], "def test_a")).toEqual({ start: 1, end: 2 });
      expect(span(["def test_a():", '    assert r"\\\\" == "\\\\"', "x = 1"], "def test_a")).toEqual({ start: 1, end: 2 });
    });

    it("leaves a string with no f prefix free of fields, and reads a prefix only at a word's start", () => {
      expect(span(["def test_a():", '    assert rb"{(" and elif_ == "{("', "x = 1"], "def test_a")).toEqual({ start: 1, end: 2 });
      expect(span(["def test_a():", '    assert y if"{(" else z', "x = 1"], "def test_a")).toEqual({ start: 1, end: 2 });
    });
  });

  describe("fail closed", () => {
    it("gives no span when something the body opened is still open at the end of the file", () => {
      expect(span(["def test_a():", "    x = (", "        1,", "    assert x"], "def test_a")).toBeUndefined();
      expect(span(["def test_a():", '    s = """', "        open"], "def test_a")).toBeUndefined();
    });

    it("gives no span when a def, class or decorator opener at the def's indent falls inside the span", () => {
      expect(span(["def test_a():", "    x = [", "def test_b():", "    ]", "z = 1"], "def test_a")).toBeUndefined();
      expect(span(["class T:", "    def test_a(self):", "        x = [", "    @deco", "        ]", "z = 1"], "def test_a")).toBeUndefined();
      expect(span(["def test_a():", "    x = (", "class C:", "    )", "z = 1"], "def test_a")).toBeUndefined();
    });
  });

  it("reads a form feed as whitespace, so a lone form feed line does not end the body", () => {
    const lines = ["def test_a():", "    x = 1", "\f", "    assert x", "", "y = 1"];
    expect(span(lines, "def test_a")).toEqual({ start: 1, end: 4 });
    // A form feed in the indent resets the column, as Python reads it.
    expect(span(["def test_a():", "    x = 1", "\f    assert x", "y = 1"], "def test_a")).toEqual({ start: 1, end: 3 });
    expect(span(["def test_a():", "    x = 1", "    \fy = 1"], "def test_a")).toEqual({ start: 1, end: 2 });
  });

  it("reads a file's lexical state once for every case in it", () => {
    const lines: string[] = [];
    for (let n = 0; n < 2000; n += 1) lines.push(`def test_${n}():`, "    x = (", "        1,", "    )", "    assert x", "", "", "", "", "");
    // Two copies of the same text, as callers that split the file per case pass.
    const copies = [lines.join("\n").split("\n"), lines.join("\n").split("\n")];
    const before = pythonLinesRead();
    for (let n = 0; n < 2000; n += 1) expect(blockSpanAt("t/test_a.py", copies[n % 2]!, n * 10 + 1)).toEqual({ start: n * 10 + 1, end: n * 10 + 5 });
    expect(pythonLinesRead() - before).toBe(lines.length);
    // Another text is read afresh.
    blockSpanAt("t/test_a.py", ["def test_a():", "    pass"], 1);
    expect(pythonLinesRead() - before).toBe(lines.length + 2);
  });

  it("does not read a backslash at the end of a comment as a continuation", () => {
    const lines = ["def test_a():", "    assert 1  # see \\", "x = 1"];
    expect(span(lines, "def test_a")).toEqual({ start: 1, end: 2 });
  });

  it("leaves out a trailing line of only spaces, even one indented under the def", () => {
    expect(span(["def test_a():", "    assert 1", "    ", "x = 1"], "def test_a")).toEqual({ start: 1, end: 2 });
  });

  it("keeps a comment indented under the def at the end of its body", () => {
    const lines = ["def test_a():", "    assert 1", "    # the last word", "", "x = 1"];
    expect(span(lines, "def test_a")).toEqual({ start: 1, end: 3 });
  });

  it("keeps a line joined to the body by a backslash", () => {
    const lines = ["def test_a():", "    x = 1 + \\", "2", "    assert x == 3", "x = 1"];
    expect(span(lines, "def test_a")).toEqual({ start: 1, end: 4 });
  });

  it("leaves a trailing comment at the def's indent out", () => {
    const lines = ["def test_a():", "    assert 1", "# a note on test_b", "def test_b():", "    assert 2"];
    expect(span(lines, "def test_a")).toEqual({ start: 1, end: 2 });
  });

  it("bounds an async def and a one-line def", () => {
    expect(span(["async def test_a():", "    assert 1"], "def test_a")).toEqual({ start: 1, end: 2 });
    expect(span(["def test_a(): assert 1", "x = 1"], "def test_a")).toEqual({ start: 1, end: 1 });
  });

  it("bounds a case at the end of a file with no newline, and one read from CRLF text", () => {
    expect(blockSpanAt("t/test_a.py", "def test_a():\n    assert 1".split(/\r?\n/), 1)).toEqual({ start: 1, end: 2 });
    const crlf = "@pytest.mark.parametrize(\r\n    'a', [1],\r\n)\r\ndef test_a(a):\r\n    assert a\r\n\r\nx = 1\r\n";
    expect(blockSpanAt("t/test_a.py", crlf.split(/\r?\n/), 4)).toEqual({ start: 1, end: 5 });
    expect(blockSpanAt("t/test_a.py", "def test_a():\r\n    x = 1 + \\\r\n2\r\nx = 1".split(/\r?\n/), 1)).toEqual({ start: 1, end: 3 });
    // Lines that kept a carriage return may not be Python's lines, so they get none.
    expect(blockSpanAt("t/test_a.py", crlf.split("\n"), 4)).toBeUndefined();
  });

  it("takes in a decorator a blank line parts from its def, so a cut never leaves it on the next case", () => {
    const lines = ["class TestA:", "    @pytest.mark.xfail(strict=False)", "", "    def test_one(self):", "        assert 1", "", "    def test_two(self):", "        assert 2"];
    const one = blockSpanAt("t/test_a.py", lines, 4);
    expect(one).toEqual({ start: 2, end: 5 });
    const cut = cutSpans(lines.join("\n"), [one!]);
    expect(cut).not.toContain("xfail");
    expect(cut.split("\n")).toEqual(["class TestA:", "    def test_two(self):", "        assert 2"]);
  });

  it("takes in every decorator of a chain with blank lines and comments between them", () => {
    const lines = ["x = 1", "", "@pytest.mark.slow", "", "# why", "@pytest.mark.parametrize(", "    'a', [1],", ")", "", "def test_a(a):", "    assert a"];
    expect(blockSpanAt("t/test_a.py", lines, 10)).toEqual({ start: 3, end: 11 });
  });

  it("gives no span when a decorator above the chain sits at another indent", () => {
    expect(blockSpanAt("t/test_a.py", ["  @odd", "@pytest.mark.slow", "def test_a():", "    pass"], 3)).toBeUndefined();
  });

  it("does not read a line inside a string above as a decorator", () => {
    const lines = ['X = """', '@fake # """', "def test_b():", "    assert 1"];
    expect(blockSpanAt("t/test_a.py", lines, 3)).toEqual({ start: 3, end: 4 });
    const inside = ['X = """', "@fake", "def test_b():", "    assert 1", '"""'];
    expect(blockSpanAt("t/test_a.py", inside, 3)).toBeUndefined();
  });

  it("gives no span when a removal would drop a line above as a comment that is code", () => {
    const star = ["ARGS = [1,", "          *EXTRA]", "def test_a():", "    assert ARGS"];
    expect(blockSpanAt("t/test_a.py", star, 3)).toBeUndefined();
    const floor = ["N = (10", "        // 2)", "def test_a():", "    assert N"];
    expect(blockSpanAt("t/test_a.py", floor, 3)).toBeUndefined();
    const closing = ['DOC = """', '# text"""', "def test_a():", "    assert DOC"];
    expect(blockSpanAt("t/test_a.py", closing, 3)).toBeUndefined();
    // A starred assignment opens with `*` outside any bracket and is still code.
    expect(blockSpanAt("t/test_a.py", ["*rest, last = [1, 2]", "def test_a():", "    assert last"], 2)).toBeUndefined();
    // A real comment above is fine: the cut takes it with the case.
    expect(blockSpanAt("t/test_a.py", ["x = 1", "# about test_a", "def test_a():", "    pass"], 3)).toEqual({ start: 3, end: 4 });
  });

  it("gives no span for a def that continues a line", () => {
    expect(blockSpanAt("t/test_a.py", ["x = 1 + \\", "def test_a():", "    pass"], 2)).toBeUndefined();
  });

  describe("line and comment characters Python and JS read differently", () => {
    it("reads a comment holding U+2028 between a decorator and its def as a comment, so the cut takes the decorator", () => {
      const lines = ["class TestC:", '    @pytest.mark.filterwarnings("ignore")', "    # see below \u2028", "    def test_one(self):", "        assert 1", "", "    def test_two(self):", "        assert 2"];
      const one = blockSpanAt("t/test_a.py", lines, 4);
      expect(one).toEqual({ start: 2, end: 5 });
      const cut = cutSpans(lines.join("\n"), [one!]).split("\n");
      expect(cut).toEqual(["class TestC:", "    def test_two(self):", "        assert 2"]);
    });

    it("reads a column-0 comment holding U+2028 or U+2029 inside a body as a comment, so the span keeps the body's tail", () => {
      for (const odd of ["\u2028", "\u2029", "\u0085", "\v"]) {
        const lines = ["def test_a():", "    x = 1", `# c${odd}`, "    y = 2", "", "def test_b():", "    pass"];
        const a = blockSpanAt("t/test_a.py", lines, 1);
        expect(a).toEqual({ start: 1, end: 4 });
        const cut = cutSpans(lines.join("\n"), [a!]);
        expect(cut).not.toContain("y = 2");
        expect(cut).toContain("def test_b():");
      }
      const oneLine = ["class C: pass", "def test_a(): x = 1", "# c\u2028", "    y = 2", "", "z = 1"];
      const span2 = blockSpanAt("t/test_a.py", oneLine, 2);
      expect(span2).toEqual({ start: 2, end: 4 });
      expect(cutSpans(oneLine.join("\n"), [span2!])).not.toContain("y = 2");
    });

    it("refuses a line above the span that removal drops as a comment unless it opens with Python whitespace and #", () => {
      expect(blockSpanAt("t/test_a.py", ["x = 1", "\u00a0# not Python whitespace", "def test_a():", "    pass"], 3)).toBeUndefined();
    });

    it("gives no span anywhere in a file with a carriage return in any line, which Python reads as a line break", () => {
      const lines = [
        "class TestC:",
        "    def test_leaves_amount_alone(self):",
        "        assert amount == 200  # note\r    def test_hidden_extra(self):",
        "        assert clamp(3) == 3",
        "",
        "    def test_clamps_below_zero(self):",
        "        assert clamp(-5) == 0",
      ];
      expect(blockSpanAt("t/test_a.py", lines, 2)).toBeUndefined();
      expect(blockSpanAt("t/test_a.py", lines, 6)).toBeUndefined();
      // The same file with the hidden line on its own keeps its spans.
      const split = lines.join("\n").split(/\r\n|\r|\n/);
      expect(blockSpanAt("t/test_a.py", split, 2)).toEqual({ start: 2, end: 3 });
    });

    it("keeps every span of a CRLF file split as callers split it, and gives none to lines that kept their carriage return", () => {
      const crlf = ["class TestC:", "    def test_one(self):", "        assert 1", "", "    def test_two(self):", "        assert 2", ""].join("\r\n");
      const lines = crlf.split(/\r?\n/);
      expect(blockSpanAt("t/test_a.py", lines, 2)).toEqual({ start: 2, end: 3 });
      expect(blockSpanAt("t/test_a.py", lines, 5)).toEqual({ start: 5, end: 6 });
      expect(blockSpanAt("t/test_a.py", crlf.split("\n"), 2)).toBeUndefined();
    });

    it("gives no span when a line ends in a backslash and two carriage returns, which Python reads as an empty line joined", () => {
      const text = [
        "class TestC:",
        "    def test_leaves_amount_alone(self):",
        "        amount = 200",
        "        assert amount == 200 \\\r\r",
        '    pytestmark = [pytest.mark.filterwarnings("ignore")]',
        "",
        "    def test_clamps_below_zero(self):",
        "        assert clamp(-5) == 0",
      ].join("\n");
      const lines = text.split(/\r?\n/);
      expect(lines[3]?.endsWith("\r")).toBe(true);
      expect(blockSpanAt("t/test_a.py", lines, 2)).toBeUndefined();
      expect(blockSpanAt("t/test_a.py", lines, 7)).toBeUndefined();
    });

    it("gives no span anywhere in a file that opens with a byte order mark, which Python strips", () => {
      const lines = ["\uFEFF@(lambda f: f)", "def test_dup_alone():", "    assert 1", "", "def test_zz_kept():", "    assert 2"];
      expect(blockSpanAt("t/test_a.py", lines, 2)).toBeUndefined();
      expect(blockSpanAt("t/test_a.py", lines, 5)).toBeUndefined();
      expect(blockSpanAt("t/test_a.py", ["@(lambda f: f)", ...lines.slice(1)], 2)).toEqual({ start: 1, end: 3 });
    });
  });

  it("gives no span for a line that is not a def", () => {
    expect(blockSpanAt("t/test_a.py", ["@pytest.mark.slow", "def test_a():", "    pass"], 1)).toBeUndefined();
    expect(blockSpanAt("t/test_a.py", ["class TestA:", "    def test_a(self):", "        pass"], 1)).toBeUndefined();
    expect(blockSpanAt("t/test_a.py", ["x = 1"], 1)).toBeUndefined();
  });
});
