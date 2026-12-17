import { describe, expect, it } from "vitest";
import { escapeRegExp, goCases, jsCases, pytestCases, rspecCases } from "./cases.js";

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

describe("rspecCases", () => {
  it("finds it, specify, example and parenthesised forms with their line numbers", () => {
    const text = [
      'RSpec.describe Fees do',
      '  it "adds the fee" do',
      "    expect(1).to eq(1)",
      "  end",
      "  specify 'rounds down' do",
      "  end",
      '  example("handles zero") do |ex|',
      "  end",
      '  scenario "pays in full", :slow do',
      "  end",
      "end",
    ].join("\n");
    expect(rspecCases(text)).toEqual([
      { name: "adds the fee", line: 2 },
      { name: "rounds down", line: 5 },
      { name: "handles zero", line: 7 },
      { name: "pays in full", line: 9 },
    ]);
  });

  it("skips describe and context, a brace one-liner and a nameless it do", () => {
    const text = [
      'describe "fees" do',
      '  context "when large" do',
      '    it("is a module") { expect(Fees).to be_a(Module) }',
      '    it "is positive" { is_expected.to be > 0 }',
      "    it { is_expected.to be_truthy }",
      "    it do",
      "    end",
      "  end",
      "end",
    ].join("\n");
    expect(rspecCases(text)).toEqual([]);
  });

  it("keeps an escaped quote inside the name", () => {
    expect(rspecCases('it "won\\"t raise" do')).toEqual([{ name: 'won\\"t raise', line: 1 }]);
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
