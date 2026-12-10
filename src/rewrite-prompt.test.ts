import { describe, expect, it } from "vitest";
import type { AuditedCase } from "./audit.js";
import { buildRewriteBlocks, caseLine, coveredPaths, generateRewriteCandidate } from "./rewrite-prompt.js";
import { numberLines } from "./prompt.js";

const specText = [
  'import { describe, expect, it } from "vitest";',
  'import { tierFor } from "./rates.js";',
  "",
  'describe("rates", () => {',
  '  it("handles a high amount", () => {',
  "    tierFor(5000);",
  "    expect(true).toBe(true);",
  "  });",
  "",
  '  it("a sibling", () => {',
  "    expect(1).toBe(1);",
  "  });",
  "});",
  "",
].join("\n");

const sourceText = 'export function tierFor(amount: number): string {\n  if (amount > 1000) {\n    return "high";\n  }\n  return "standard";\n}\n';

const target: AuditedCase = {
  spec: "src/rates.test.ts",
  case: "handles a high amount",
  line: 5,
  verdict: "weak_dynamic",
  flags: ["weak_static", "weak_dynamic"],
  reason: "no-tautology: asserts a literal",
  caught: 0,
  planted: 2,
  coveredLines: 2,
  uniqueLines: 2,
  durationMs: 10,
  covered: ["src/rates.ts:2", "src/rates.ts:3"],
  plantedIds: ["src/rates.ts#m2-relational", "src/rates.ts#m3-return"],
  caughtIds: [],
};

const survivors = [
  { id: "src/rates.ts#m2-relational", line: 2, description: "relational: > to <=" },
  { id: "src/rates.ts#m3-return", line: 3, description: "return: string literal emptied" },
];

const blocks = buildRewriteBlocks({
  idiomPack: "",
  rulesText: "Rules every generated test must follow:\n- no tautologies",
  runner: "vitest",
  spec: target.spec,
  specText,
  target,
  span: { start: 5, end: 8 },
  sources: [{ path: "src/rates.ts", text: sourceText }],
  survivors,
});
const all = [blocks.stable, blocks.semiStable, blocks.volatile].join("\n");

describe("buildRewriteBlocks", () => {
  it("opens the volatile block with the fixed case line a replay keys on", () => {
    expect(blocks.volatile.split("\n")[0]).toBe('Case to rewrite: "handles a high amount" in src/rates.test.ts, lines 5 to 8.');
    expect(caseLine("x", "a.test.ts", { start: 1, end: 2 })).toBe('Case to rewrite: "x" in a.test.ts, lines 1 to 2.');
  });

  it("carries the case text with its own line numbers, its flags, its reason and the lines it covers", () => {
    expect(blocks.volatile).toContain(numberLines('  it("handles a high amount", () => {\n    tierFor(5000);\n    expect(true).toBe(true);\n  });', 5));
    expect(blocks.volatile).toContain("Audit flags: weak_static, weak_dynamic.");
    expect(blocks.volatile).toContain("no-tautology: asserts a literal");
    expect(blocks.volatile).toContain("- src/rates.ts: 2, 3");
  });

  it("lists every planted bug the case let through as line N: description", () => {
    for (const s of survivors) expect(blocks.volatile).toContain(`line ${s.line}: ${s.description}`);
  });

  it("sends the numbered sources and then the whole numbered spec in the semi-stable block", () => {
    expect(blocks.semiStable).toContain(numberLines(sourceText));
    expect(blocks.semiStable).toContain(numberLines(specText));
    expect(blocks.semiStable.indexOf("src/rates.ts")).toBeLessThan(blocks.semiStable.indexOf("src/rates.test.ts"));
  });

  it("states the rewrite rules and the rules registry in the stable block", () => {
    expect(blocks.stable).toContain("You rewrite one existing test case so that it checks what it runs");
    expect(blocks.stable).toContain("- no tautologies");
    expect(blocks.stable).toContain("Keep the case's exact name");
    expect(blocks.stable).toContain("exactly one fenced code block");
    expect(blocks.stable).toContain("There is no idiom pack");
    expect(blocks.stable).not.toContain(target.case);
  });

  it("includes the idiom pack verbatim when there is one", () => {
    const withPack = buildRewriteBlocks({ idiomPack: "Use vi.fn for mocks.", rulesText: "", runner: "vitest", spec: target.spec, specText, target, span: { start: 5, end: 8 }, sources: [], survivors: [] });
    expect(withPack.stable).toContain("Use vi.fn for mocks.");
    expect(withPack.volatile).toContain("(none recorded)");
  });

  it("never uses the unit prompt's uncovered-lines framing", () => {
    expect(all).not.toContain("no test currently executes");
    expect(all).not.toContain("Uncovered lines");
  });
});

describe("coveredPaths", () => {
  it("names each file once, in first-seen order", () => {
    expect(coveredPaths(["b.ts:1", "a.ts:2", "b.ts:3"])).toEqual(["b.ts", "a.ts"]);
  });
});

describe("generateRewriteCandidate", () => {
  const stub = (reply: string) => {
    const calls: unknown[][] = [];
    return { calls, continueChat: async (...a: unknown[]) => (calls.push(a), reply) };
  };

  it("opens a new chat with the volatile block and keeps both turns", async () => {
    const g = stub('```ts\nit("handles a high amount", () => {});\n```');
    const c = await generateRewriteCandidate(g, blocks, target);
    expect(g.calls[0]).toEqual([[], blocks.volatile, { stable: blocks.stable, semiStable: blocks.semiStable }]);
    expect(c).toMatchObject({ status: "generated", spec: target.spec, caseName: target.case, attempts: 1, code: 'it("handles a high amount", () => {});' });
    expect(c.history.map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  it("freezes a reply with no fenced block, with the reason", async () => {
    const c = await generateRewriteCandidate(stub("I cannot."), blocks, target);
    expect(c.status).toBe("frozen");
    expect(c.code).toBe("");
    expect(c.lastError).toContain("no fenced code block");
  });

  it("freezes a reply with two fenced blocks", async () => {
    const c = await generateRewriteCandidate(stub("```\na\n```\n\n```\nb\n```"), blocks, target);
    expect(c.status).toBe("frozen");
    expect(c.lastError).toContain("exactly one fenced code block, got 2");
  });
});
