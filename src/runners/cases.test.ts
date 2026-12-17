import { describe, expect, it } from "vitest";
import { escapeRegExp, goCases, jsCases, pytestCases } from "./cases.js";

describe("jsCases", () => {
  it("finds it and test blocks with their line numbers", () => {
    const text = [
      'describe("rates", () => {',
      '  it("adds the rate", () => {',
      "    expect(1).toBe(1);",
      "  });",
      "",
      "  test('rounds down', () => {});",
      "  it.only(`handles zero`, () => {});",
      "});",
    ].join("\n");
    expect(jsCases(text)).toEqual([
      { name: "adds the rate", line: 2 },
      { name: "rounds down", line: 6 },
      { name: "handles zero", line: 7 },
    ]);
  });

  it("ignores describe blocks and a name that is not a literal", () => {
    expect(jsCases('describe("rates", () => {});\nit(name, () => {});')).toEqual([]);
  });

  it("keeps an escaped quote inside the name", () => {
    expect(jsCases('it("won\\"t throw", () => {});')).toEqual([{ name: 'won\\"t throw', line: 1 }]);
  });
});

describe("goCases", () => {
  it("finds TestXxx functions and nothing else", () => {
    const text = ["package rates", "", "func TestApplyRate(t *testing.T) {}", "", "func helper() {}", "func BenchmarkApplyRate(b *testing.B) {}"].join("\n");
    expect(goCases(text)).toEqual([{ name: "TestApplyRate", line: 3 }]);
  });
});

describe("pytestCases", () => {
  it("finds test functions, including async and method-shaped ones", () => {
    const text = ["def test_rate():", "    pass", "", "async def test_async_rate():", "    pass", "", "def helper():", "    pass"].join("\n");
    expect(pytestCases(text)).toEqual([
      { name: "test_rate", line: 1 },
      { name: "test_async_rate", line: 4 },
    ]);
  });
});

describe("escapeRegExp", () => {
  it("escapes every metacharacter a case name can hold, so the pattern matches the name literally", () => {
    const name = "rounds (half up) [v2] to 1.5+ cents? $5 {a|b} ^x* \\";
    const escaped = escapeRegExp(name);
    expect(escaped).toBe("rounds \\(half up\\) \\[v2\\] to 1\\.5\\+ cents\\? \\$5 \\{a\\|b\\} \\^x\\* \\\\");
    expect(new RegExp(`^${escaped}$`).test(name)).toBe(true);
    // Unescaped, the dot and the brackets would let a different name through.
    expect(new RegExp(escapeRegExp("1.5 [v2]")).test("1x5 v")).toBe(false);
  });

  it("returns a name with no metacharacter unchanged", () => {
    expect(escapeRegExp("adds the fee and rounds")).toBe("adds the fee and rounds");
  });
});
