/**
 * The large file demo: an untested file longer than one segment, taken through
 * the pipeline with real vitest and no model.
 *
 *   npx tsx scripts/large-file-demo.ts
 *
 * Writes a small vitest package to a temp directory (the checkout is never
 * written), links this checkout's node_modules into it, commits it there with a
 * fixed synthetic identity, and runs the pipeline on `src/orders.ts`. The
 * replies are canned and picked by the name of the function a request is about,
 * so nothing reaches the network. Prints every request, every verdict and the
 * coverage before and after, and exits 1 when any expected outcome is missing.
 */

import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import pino from "pino";
import { findRepo, loadConfig, type Config } from "../src/config.js";
import { hashCode, shortId, type Generator } from "../src/generate.js";
import { runPipeline } from "../src/pipeline.js";
import type { RepoConfig, RunSummary, Segment } from "../src/types.js";

const CHECKOUT = resolve(import.meta.dirname, "..");
const LIBRARY = join(CHECKOUT, "fixtures", "vitest-esm-lib");
const TARGET = "src/orders.ts";

const ORDERS = `import { applyRate } from "./rates.js";

export interface Line {
  sku: string;
  quantity: number;
  price: number;
}

const FREE_SHIPPING_FROM = 5000;

/** Sum of the lines, before tax. */
export function subtotal(lines: Line[]): number {
  let sum = 0;
  for (const line of lines) {
    if (line.quantity <= 0) {
      throw new RangeError("quantity must be positive");
    }
    sum += line.quantity * line.price;
  }
  return sum;
}

/** Shipping by weight, free above a threshold. */
export function shipping(sum: number, grams: number): number {
  if (sum >= FREE_SHIPPING_FROM) {
    return 0;
  }
  if (grams > 2000) {
    return 900;
  }
  return 400;
}

/** Discount for a coupon code. */
export function discount(sum: number, code: string): number {
  if (code === "TEN") {
    return Math.round(sum * 0.1);
  }
  if (code === "FIVER" && sum > 2000) {
    return 500;
  }
  return 0;
}

/** What the customer pays. */
export function total(lines: Line[], grams: number, code: string): number {
  const sum = subtotal(lines);
  const off = discount(sum, code);
  const taxed = applyRate(sum - off, 0.2);
  return taxed + shipping(sum, grams);
}

/** One label per order size. */
export function sizeOf(lines: Line[]): string {
  const count = lines.reduce((n, line) => n + line.quantity, 0);
  if (count > 10) {
    return "large";
  }
  if (count > 3) {
    return "medium";
  }
  return "small";
}
`;

/** The canned test for each function of the file. */
const REPLIES: Readonly<Record<string, string>> = {
  subtotal: `it("sums quantity times price and refuses an empty line", () => {
  expect(subtotal([{ sku: "a", quantity: 2, price: 300 }, { sku: "b", quantity: 1, price: 50 }])).toBe(650);
  expect(() => subtotal([{ sku: "a", quantity: 0, price: 300 }])).toThrow("quantity must be positive");
});`,
  shipping: `it("charges by weight below the free shipping threshold", () => {
  expect(shipping(5000, 3000)).toBe(0);
  expect(shipping(4999, 2001)).toBe(900);
  expect(shipping(4999, 2000)).toBe(400);
});`,
  discount: `it("applies each coupon only where it holds", () => {
  expect(discount(1000, "TEN")).toBe(100);
  expect(discount(2001, "FIVER")).toBe(500);
  expect(discount(2000, "FIVER")).toBe(0);
});`,
  total: `it("taxes the discounted sum and adds shipping", () => {
  expect(total([{ sku: "a", quantity: 2, price: 500 }], 100, "TEN")).toBe(1480);
});`,
  sizeOf: `it("labels an order by how many items it holds", () => {
  expect(sizeOf([{ sku: "a", quantity: 11, price: 1 }])).toBe("large");
  expect(sizeOf([{ sku: "a", quantity: 10, price: 1 }])).toBe("medium");
  expect(sizeOf([{ sku: "a", quantity: 3, price: 1 }])).toBe("small");
});`,
};

/** Every function the file exports, each of which has to end up with a test. */
export const FUNCTIONS: readonly string[] = Object.keys(REPLIES);

const indent = (code: string): string => code.replace(/^(?=.)/gm, "  ");

/** A canned test as a complete new spec file. It imports every function, since an appended block cannot add an import. */
const asNewFile = (test: string): string =>
  `import { describe, expect, it } from "vitest";
import { ${FUNCTIONS.join(", ")} } from "./orders.js";

describe("orders", () => {
${indent(test)}
});
`;

/** One request the pipeline made, and the form of reply it asked for. */
export interface Request {
  segment: Segment;
  wholeFile: boolean;
}

function replayGenerator(requests: Request[]): Generator {
  return {
    async generate(blocks, segment, specPath, wholeFile) {
      requests.push({ segment, wholeFile });
      const test = REPLIES[segment.symbol ?? ""];
      if (test === undefined) throw new Error(`no canned reply for lines ${segment.startLine} to ${segment.endLine}`);
      const code = wholeFile ? asNewFile(test) : test;
      return {
        id: shortId(),
        hash: hashCode(code),
        segment,
        specPath,
        code,
        wholeFile,
        status: "generated",
        attempts: 1,
        history: [{ role: "user", content: blocks.volatile }],
      };
    },
    async continueChat() {
      throw new Error("the demo has no repair replies");
    },
    usage: () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
  };
}

const GIT_ENV = {
  GIT_AUTHOR_NAME: "covergen demo",
  GIT_AUTHOR_EMAIL: "demo@example.invalid",
  GIT_COMMITTER_NAME: "covergen demo",
  GIT_COMMITTER_EMAIL: "demo@example.invalid",
};

async function writePackage(root: string): Promise<void> {
  await mkdir(join(root, "src"));
  for (const file of ["package.json", "vitest.config.ts", "src/rates.ts", "src/rates.test.ts"]) {
    await cp(join(LIBRARY, file), join(root, file));
  }
  await writeFile(join(root, TARGET), ORDERS);
  await writeFile(join(root, ".gitignore"), "node_modules\n.covergen/\ncoverage/\n");
  await symlink(join(CHECKOUT, "node_modules"), join(root, "node_modules"), "dir");
  const git = (...args: string[]) => promisify(execFile)("git", args, { cwd: root, env: { ...process.env, ...GIT_ENV } });
  await git("init", "--quiet", "--initial-branch=main");
  await git("add", "--", "package.json", "vitest.config.ts", ".gitignore", "src");
  await git("-c", "commit.gpgsign=false", "commit", "--quiet", "--no-verify", "-m", "package");
}

export interface LargeFileRun {
  requests: Request[];
  summary: RunSummary;
}

/** Run the pipeline on a temp package, then remove it. */
export async function runLargeFileDemo(): Promise<LargeFileRun> {
  const loaded = loadConfig(join(CHECKOUT, "fixtures", "covergen.fixtures.yaml"));
  // A canned reply has no second version, so a rejected test is not repaired.
  const config: Config = { ...loaded, gate: { ...loaded.gate, max_repair_rounds: 0 } };
  const root = await mkdtemp(join(tmpdir(), "covergen-large-file-demo-"));
  try {
    await writePackage(root);
    const repo: RepoConfig = { ...findRepo(config, "vitest-esm-lib"), root, cwd: root };
    const requests: Request[] = [];
    const summary = await runPipeline({
      config,
      repo,
      targets: [TARGET],
      dryRun: false,
      log: pino({ level: "silent" }),
      backend: "api",
      apiKey: "unused",
      wrapGenerator: () => replayGenerator(requests),
    });
    return { requests, summary };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** The lines a request asks for that its own text does not show. */
const linesOutside = (s: Segment): number[] => s.uncoveredLines.filter((n) => n < s.startLine || n > s.endLine);

/** Expected outcomes the run did not produce, one line each. */
export function missingOutcomes(run: LargeFileRun): string[] {
  const missing = FUNCTIONS.filter((name) => !run.summary.accepted.some((c) => c.segment.symbol === name)).map(
    (name) => `${name}: an accepted test`,
  );
  for (const { segment } of run.requests) {
    const outside = linesOutside(segment);
    if (outside.length > 0) {
      missing.push(`lines ${segment.startLine} to ${segment.endLine}: no line asked for outside the text (${outside.length} are)`);
    }
  }
  return missing;
}

export function demoOutput(run: LargeFileRun): string {
  const name = (s: Segment): string => s.symbol ?? "(no function)";
  const coverage = run.summary.coverage;
  const lines = (part: { covered: number; total: number } | undefined): string => (part ? `${part.covered}/${part.total}` : "unknown");
  return [
    `## Requests for ${TARGET} (${ORDERS.trimEnd().split("\n").length} lines, no test)`,
    "",
    ...run.requests.map(
      ({ segment: s, wholeFile }) =>
        `lines ${s.startLine} to ${s.endLine}, ${name(s)}: ${s.uncoveredLines.length} lines asked, ${linesOutside(s).length} outside the text, as ${wholeFile ? "a new file" : "a block"}`,
    ),
    "",
    "## Verdicts",
    "",
    ...run.summary.candidates.map((c) => `${name(c.segment)}: ${c.status}, ${c.delta?.newlyCovered.length ?? 0} lines gained`),
    "",
    `${run.requests.length} generator calls, ${run.summary.accepted.length} accepted tests`,
    `coverage before ${lines(coverage?.before.sources)} lines, after ${lines(coverage?.after.sources)}`,
    "",
  ].join("\n");
}

async function main(): Promise<void> {
  const run = await runLargeFileDemo();
  console.log(demoOutput(run));
  const missing = missingOutcomes(run);
  if (missing.length > 0) {
    console.error(`large file demo: missing expected outcomes: ${missing.join("; ")}`);
    process.exitCode = 1;
  } else {
    console.log("large file demo: every expected outcome was produced");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err: unknown) => {
    console.error(`large file demo failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}
