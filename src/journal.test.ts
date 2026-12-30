import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";
import { buildFlows } from "./explore.js";
import type { PageSnapshot } from "./explore.js";
import { exploreRuleIds } from "./explore-rules.js";
import { indexSpecs } from "./explore-specs.js";
import {
  driftedAuditSources,
  driftedGapsFiles,
  auditFixBody,
  exploreBody,
  journalBody,
  journalFlowMap,
  journalTitle,
  newJournal,
  readJournal,
  sourceFileHash,
  specFileHash,
  writeJournal,
  JOURNAL_VERSION,
  type RunJournal,
} from "./journal.js";
import { createLogger } from "./logger.js";
import { openPrFromJournal } from "./sweep.js";
import type { RepoConfig } from "./types.js";

// Synthetic values only: neither may ever reach a journal or a PR body.
const BASE = "https://sentinel-journal-77c1.example.test";

const pages: PageSnapshot[] = [
  { url: `${BASE}/`, title: "Home", links: [], elements: [{ role: "link", name: "Items", mutating: false }] },
  { url: `${BASE}/items`, title: "Items", links: [], elements: [{ role: "link", name: "First item", mutating: false }] },
  { url: `${BASE}/billing`, title: "Billing", links: [], elements: [{ role: "link", name: "Invoices", mutating: false }] },
];
const flows = buildFlows(pages, BASE, indexSpecs([{ path: "e2e/items.spec.ts", text: 'await page.goto("/items");\nawait page.getByRole("link", { name: "First item" }).click();' }], BASE), []);

function exploreJournal(): RunJournal {
  return {
    ...newJournal("web", "20261201T000000Z-explor"),
    kind: "explore",
    status: "finished",
    tokens: 1234,
    flowMap: journalFlowMap(flows, 25),
    accepted: [
      {
        spec: "e2e/covergen/billing.spec.ts",
        hash: "h1",
        specHash: "s1",
        source: "/billing",
        newlyCovered: 0,
        flow: { route: "/billing", value: 9.5, reasons: ["money"], passes: 3, actionRemoval: { line: 5, verb: "click" } },
      },
    ],
    rejected: [{ route: "/", verdict: "action_removable", line: 4 }],
  };
}

describe("explore journal fields", () => {
  it("records the flow map by route, capped, and never the crawled URL", () => {
    const map = journalFlowMap(flows, 2);
    expect(map).toHaveLength(2);
    expect(map.map((f) => Object.keys(f).sort())).toEqual([
      ["covered", "reasons", "route", "value"],
      ["covered", "reasons", "route", "value"],
    ]);
    const all = journalFlowMap(flows, 25);
    expect(all.find((f) => f.route === "/items")?.covered).toBe(true);
    expect(JSON.stringify(all)).not.toContain("sentinel-journal");
  });

  it("reads a journal written before explore existed unchanged, still as version 1", async () => {
    const dir = await mkdtemp(join(tmpdir(), "covergen-journal-"));
    const old = {
      version: 1,
      id: "20260921T000000Z-abcdef",
      repo: "r1",
      startedAt: "2026-09-21T00:00:00.000Z",
      updatedAt: "2026-09-21T00:00:00.000Z",
      status: "aborted",
      reason: "SIGINT",
      accepted: [{ spec: "src/a.test.ts", hash: "h", source: "src/a.ts", newlyCovered: 3 }],
      tokens: 10,
    };
    const path = join(dir, "old.json");
    await writeFile(path, JSON.stringify(old), "utf8");
    const read = await readJournal(path);
    expect(JOURNAL_VERSION).toBe(1);
    expect(read).toEqual(old);
    expect(read.kind).toBeUndefined();
    expect(journalTitle(read)).toBe("covergen: 1 test accepted in r1");
    expect(journalBody(read)).toContain("| `src/a.test.ts` | `src/a.ts` |  | 3 |");
  });

  it.each(["unit", "explore", "audit"] as const)("shows why covergen stopped in the PR of a run of kind %s, and never the words of an error", (kind) => {
    const body = (status: RunJournal["status"], reason?: string): string => {
      const journal: RunJournal = { ...newJournal("r1", "j"), kind, status, ...(reason && { reason }) };
      return kind === "audit" ? auditFixBody(journal, new Set()) : kind === "explore" ? exploreBody(journal) : journalBody(journal);
    };
    expect(body("aborted")).toContain("a run that ended aborted.");
    expect(body("aborted", "SIGINT")).toContain("a run that ended aborted: SIGINT");
    expect(body("aborted", "stopped by SIGTERM")).toContain("a run that ended aborted: stopped by SIGTERM");
    expect(body("finished", "--max-fixes 2 reached")).toContain("a run that ended finished: --max-fixes 2 reached");
    const failed = body("aborted", "git add failed: notes.txt is in the way");
    expect(failed).toContain("a run that ended aborted on an error, which that journal holds.");
    expect(failed).not.toContain("notes.txt");
  });

  it("reads a removal journal written before the re-check fields, unchanged, and round-trips the new ones", async () => {
    const dir = await mkdtemp(join(tmpdir(), "covergen-journal-"));
    const entry = { spec: "src/a.test.ts", case: "c", startLine: 3, endLine: 7, verdict: "redundant", caught: 0, planted: 2, uniqueLines: 0, durationMs: 40 };
    const old = { ...newJournal("r1", "old-removal", new Date("2026-09-19T00:00:00.000Z")), status: "finished", removed: [entry] };
    const oldPath = join(dir, "old-removal.json");
    await writeFile(oldPath, JSON.stringify(old), "utf8");
    const read = await readJournal(oldPath);
    expect(JOURNAL_VERSION).toBe(1);
    expect(read).toEqual(old);
    expect(read.removed?.[0]?.rechecked).toBeUndefined();
    expect(read.removed?.[0]?.coverage).toBeUndefined();

    const newPath = join(dir, "runs", "new-removal.json");
    await writeJournal(newPath, { ...old, removed: [{ ...entry, rechecked: 6, coverage: "superset" }] } as RunJournal);
    expect((await readJournal(newPath)).removed).toEqual([{ ...entry, rechecked: 6, coverage: "superset" }]);
  });

  it("round-trips the explore fields through writeJournal and readJournal", async () => {
    const dir = await mkdtemp(join(tmpdir(), "covergen-journal-"));
    const path = join(dir, "runs", "x.json");
    await writeJournal(path, exploreJournal());
    const read = await readJournal(path);
    expect(read).toMatchObject({ kind: "explore", rejected: [{ route: "/", verdict: "action_removable", line: 4 }] });
    expect(read.flowMap).toHaveLength(3);
    expect(await readFile(path, "utf8")).not.toContain("sentinel-journal");
  });
});

describe("exploreBody", () => {
  it("renders the flow map, the specs written with pass^k and action removal, the rejections and the seven rules", () => {
    const body = exploreBody(exploreJournal());
    expect(body).toContain("# covergen explore: 1 end to end spec accepted in web");
    expect(body).toContain("| Route | Value | Why | Covered before | Covered now |");
    expect(body).toMatch(/\| `\/billing` \| [\d.]+ \| [^|]* \| no \| yes \|/);
    expect(body).toMatch(/\| `\/items` \| [\d.]+ \| [^|]* \| yes \| yes \|/);
    expect(body).toMatch(/\| `\/` \| [\d.]+ \| [^|]* \| no \| no \|/);
    expect(body).toContain("| `e2e/covergen/billing.spec.ts` | `/billing` | 3 of 3 | `click` on line 5 |");
    expect(body).toContain("| `/` | `action_removable` (line 4) |");
    for (const id of exploreRuleIds) expect(body).toContain(`\`${id}\``);
    expect(exploreRuleIds).toHaveLength(7);
    expect(body).not.toContain("sentinel-journal");
    expect(body).not.toMatch(/\u2014/);
  });

  it("shows the clicks that reached a page under Why, as text a control's name cannot break out of", () => {
    const at = (name: string, base = BASE): string => {
      const via = { from: "/", clicks: [{ role: "button", name: "Menu" }, { role: "menuitem", name }], direct: false, blocked: 0 };
      const clicked = buildFlows([{ url: `${base}/log`, title: "", links: [], elements: [], via }], base, indexSpecs([], base), []);
      return exploreBody({ ...exploreJournal(), flowMap: journalFlowMap(clicked, 25) });
    };
    expect(at("Log")).toContain('| `/log` | 1.00 | click-only, via `button "Menu", then menuitem "Log" on /` | no | no |');
    expect(at("a|b `@someone`")).toContain("menuitem \"a\\|b '@someone'\" on /` |");
    // The body is a pull request, so a name that is an address or holds the host stays out of it.
    for (const name of ["sam@example.test", `Copy ${BASE}/log`]) {
      const body = at(name);
      expect(body).toContain("via `a control whose name is left out on /`");
      expect(body).not.toContain(name);
      expect(body).not.toContain("sentinel-journal");
    }
    for (const [name, base] of [
      ["Open 127.0.0.1", "http://127.0.0.1:4173"],
      ["Open App.Example.TEST", "https://app.example.test:8443"],
      ["Open b\u00fccher.test", "https://xn--bcher-kva.test"],
    ] as const) {
      expect(at(name, base)).toContain("via `a control whose name is left out on /`");
    }
  });

  it("prints a journal written before the clicks were recorded as it did then", async () => {
    const dir = await mkdtemp(join(tmpdir(), "covergen-journal-"));
    const path = join(dir, "old-explore.json");
    const old = { ...exploreJournal(), flowMap: [{ route: "/", value: 4.24, reasons: ["entry point"], covered: false }, { route: "/log", value: 1, reasons: ["click-only"], covered: true }] };
    await writeFile(path, JSON.stringify(old), "utf8");
    const read = await readJournal(path);
    expect(read).toEqual(old);
    expect(exploreBody(read)).toContain("| `/` | 4.24 | entry point | no | no |\n| `/log` | 1.00 | click-only | yes | yes |\n");
  });

  it("says so when no spec was written", () => {
    const body = exploreBody({ ...exploreJournal(), accepted: [] });
    expect(body).toContain("0 specs written");
    expect(body).toContain("## Specs written\n\nNone.");
  });
});

describe("covergen pr --from an explore journal", () => {
  it("opens the PR with the explore title and body, and a unit journal keeps journalBody", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "covergen-journal-pr-"));
    await mkdir(join(tmp, "web", "e2e", "covergen"), { recursive: true });
    await writeFile(join(tmp, "covergen.yaml"), 'repos:\n  - name: web\n    root: ./web\n    runner: vitest\n    sources: ["src/**/*.ts"]\n', "utf8");
    const config = loadConfig(join(tmp, "covergen.yaml"));
    const repo = config.repos[0] as RepoConfig;
    const spec = "e2e/covergen/billing.spec.ts";
    await writeFile(join(repo.cwd, spec), 'import { test } from "@playwright/test";\n', "utf8");
    const specHash = (await specFileHash(repo.cwd, spec)) as string;
    const base = exploreJournal();
    const journal: RunJournal = { ...base, accepted: base.accepted.map((e) => ({ ...e, specHash })) };
    const seen: { title: string; body: string; files: string[] }[] = [];
    const openPr = async (a: { title: string; body: string; files: string[] }) => {
      seen.push(a);
      return ["https://github.com/example/repo/pull/9"];
    };
    const log = createLogger({ level: "silent" });

    await openPrFromJournal({ config, repo, journal, log, openPr: openPr as never });
    expect(seen[0]?.files).toEqual([spec]);
    expect(seen[0]?.title).toBe("covergen explore: 1 end to end spec accepted in web");
    expect(seen[0]?.body).toBe(exploreBody(journal));

    const unit: RunJournal = { ...journal, kind: undefined, flowMap: undefined, rejected: undefined };
    await openPrFromJournal({ config, repo, journal: unit, log, openPr: openPr as never });
    expect(seen[1]?.body).toBe(journalBody(unit));
  });
});

describe("driftedAuditSources", () => {
  it("names a changed source and a missing one, and nothing for an unchanged one", async () => {
    const dir = await mkdtemp(join(tmpdir(), "covergen-source-drift-"));
    await mkdir(join(dir, "src"), { recursive: true });
    for (const name of ["same.ts", "edited.ts", "gone.ts"]) await writeFile(join(dir, "src", name), `export const ${name.split(".")[0]} = 1;\n`, "utf8");
    const hashes: Record<string, string> = {};
    for (const name of ["same.ts", "edited.ts", "gone.ts"]) hashes[`src/${name}`] = (await sourceFileHash(dir, `src/${name}`)) as string;
    const journal: RunJournal = { ...newJournal("r", "j"), kind: "audit", sourceHashes: hashes, sourceHashKind: "raw" };
    expect(await driftedAuditSources(dir, journal)).toEqual([]);

    await writeFile(join(dir, "src", "edited.ts"), "export const edited = 2;\n", "utf8");
    await rm(join(dir, "src", "gone.ts"));
    expect(await driftedAuditSources(dir, journal)).toEqual([
      "src/edited.ts has changed since the fix run started",
      "src/gone.ts is gone from the checkout",
    ]);
  });

  it("names a source that changed only in whitespace", async () => {
    const dir = await mkdtemp(join(tmpdir(), "covergen-source-drift-raw-"));
    await writeFile(join(dir, "a.ts"), "export const a = 1;\n", "utf8");
    const journal: RunJournal = { ...newJournal("r", "j"), kind: "audit", sourceHashes: { "a.ts": (await sourceFileHash(dir, "a.ts")) as string }, sourceHashKind: "raw" };
    await writeFile(join(dir, "a.ts"), "export  const a = 1;\n", "utf8");
    expect(await driftedAuditSources(dir, journal)).toEqual(["a.ts has changed since the fix run started"]);
  });

  it("refuses every source of a journal whose source hashes are whitespace collapsed, since it cannot show a line kept its place", async () => {
    const dir = await mkdtemp(join(tmpdir(), "covergen-source-drift-legacy-"));
    const original = "export const a = 1;\nexport const b = a + 1;\n";
    await writeFile(join(dir, "a.ts"), original, "utf8");
    const journal: RunJournal = { ...newJournal("r", "j"), kind: "audit", sourceHashes: { "a.ts": (await specFileHash(dir, "a.ts")) as string } };
    const predates = "a.ts was hashed by a journal that predates raw source hashes, so it cannot be shown unchanged: run the audit again";
    // Byte-identical: the collapsed hash matches, but it would match a shifted file just the same.
    expect(await driftedAuditSources(dir, journal)).toEqual([predates]);
    // Two blank lines above the planted line: the collapsed hash still matches, every line has moved.
    await writeFile(join(dir, "a.ts"), `\n\n${original}`, "utf8");
    expect(await specFileHash(dir, "a.ts")).toBe(journal.sourceHashes?.["a.ts"]);
    expect(await driftedAuditSources(dir, journal)).toEqual([predates]);
    await writeFile(join(dir, "a.ts"), "export const a = 2;\n", "utf8");
    expect(await driftedAuditSources(dir, journal)).toEqual([predates]);
    await rm(join(dir, "a.ts"));
    expect(await driftedAuditSources(dir, journal)).toEqual(["a.ts is gone from the checkout"]);
  });

  it("leaves a journal with raw source hashes to the raw comparison alone", async () => {
    const dir = await mkdtemp(join(tmpdir(), "covergen-source-drift-raw-same-"));
    await writeFile(join(dir, "a.ts"), "export const a = 1;\n", "utf8");
    const journal: RunJournal = { ...newJournal("r", "j"), kind: "audit", sourceHashes: { "a.ts": (await sourceFileHash(dir, "a.ts")) as string }, sourceHashKind: "raw" };
    expect(await driftedAuditSources(dir, journal)).toEqual([]);
    await writeFile(join(dir, "a.ts"), "\n\nexport const a = 1;\n", "utf8");
    expect(await driftedAuditSources(dir, journal)).toEqual(["a.ts has changed since the fix run started"]);
  });

  it("finds nothing to check in a journal whose source hashes are collapsed but empty", async () => {
    const dir = await mkdtemp(join(tmpdir(), "covergen-source-drift-legacy-empty-"));
    expect(await driftedAuditSources(dir, { ...newJournal("r", "j"), kind: "audit", sourceHashes: {} })).toEqual([]);
  });

  it("hashes a source over its raw bytes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "covergen-source-hash-"));
    await writeFile(join(dir, "a.ts"), "a  b\n", "utf8");
    await writeFile(join(dir, "b.ts"), "a b\n", "utf8");
    expect(await sourceFileHash(dir, "a.ts")).not.toBe(await sourceFileHash(dir, "b.ts"));
    expect(await specFileHash(dir, "a.ts")).toBe(await specFileHash(dir, "b.ts"));
    expect(await sourceFileHash(dir, "missing.ts")).toBeUndefined();
  });

  it("finds nothing to check in a journal written before sources were hashed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "covergen-source-drift-old-"));
    expect(await driftedAuditSources(dir, { ...newJournal("r", "j"), kind: "audit" })).toEqual([]);
  });
});

describe("a gaps journal", () => {
  it("names each spec and source that changed or went, over raw bytes, and says whether the run wrote or only read the spec", async () => {
    const dir = await mkdtemp(join(tmpdir(), "covergen-gaps-drift-"));
    await mkdir(join(dir, "src"), { recursive: true });
    const files = ["a.test.ts", "b.test.ts", "gone.test.ts", "a.ts", "gone.ts"];
    for (const name of files) await writeFile(join(dir, "src", name), "export const one = 1;\n", "utf8");
    const hash = async (name: string): Promise<string> => (await sourceFileHash(dir, `src/${name}`)) as string;
    const journal: RunJournal = {
      ...newJournal("r", "j"),
      kind: "gaps",
      added: [{ spec: "src/a.test.ts", case: "added", bug: "src/a.ts#m1-numeric", fingerprint: "f", attempts: 1, status: "added", passes: 3 }],
      specHashes: { "src/a.test.ts": await hash("a.test.ts"), "src/b.test.ts": await hash("b.test.ts"), "src/gone.test.ts": await hash("gone.test.ts") },
      specHashKind: "raw",
      sourceHashes: { "src/a.ts": await hash("a.ts"), "src/gone.ts": await hash("gone.ts") },
      sourceHashKind: "raw",
    };
    expect(await driftedGapsFiles(dir, journal)).toEqual([]);

    // Whitespace alone: the hash a spec gets elsewhere would not see either of these.
    await writeFile(join(dir, "src", "a.test.ts"), "export const one = 1;\n\n", "utf8");
    await writeFile(join(dir, "src", "b.test.ts"), "export const one  = 1;\n", "utf8");
    await writeFile(join(dir, "src", "a.ts"), "\nexport const one = 1;\n", "utf8");
    await rm(join(dir, "src", "gone.test.ts"));
    await rm(join(dir, "src", "gone.ts"));
    expect(await driftedGapsFiles(dir, journal)).toEqual([
      "src/a.test.ts has changed since the run wrote it",
      "src/b.test.ts has changed since the run read it",
      "src/gone.test.ts is gone from the checkout",
      "src/a.ts has changed since the run read it",
      "src/gone.ts is gone from the checkout",
    ]);
    expect(await driftedGapsFiles(dir, newJournal("r", "j"))).toEqual([]);
    await rm(dir, { recursive: true, force: true });
  });

  it("is titled by the tests it added, and a journal written before the field existed still loads without one", async () => {
    const journal: RunJournal = {
      ...newJournal("r", "j"),
      kind: "gaps",
      added: [
        { spec: "a.test.ts", case: "x", bug: "a.ts#m1-numeric", fingerprint: "f", attempts: 2, status: "added", passes: 3 },
        { spec: "a.test.ts", bug: "a.ts#m2-numeric", fingerprint: "g", attempts: 4, status: "refused", verdict: "bug_missed", reason: "still passed" },
      ],
    };
    expect(journalTitle(journal)).toBe("covergen audit: 1 test added for bugs the suite missed in r");
    expect(journalTitle({ ...newJournal("r", "j"), kind: "gaps" })).toBe("covergen audit: 0 tests added for bugs the suite missed in r");

    const dir = await mkdtemp(join(tmpdir(), "covergen-gaps-journal-"));
    const path = join(dir, "old.json");
    await writeFile(path, JSON.stringify({ version: JOURNAL_VERSION, id: "old", repo: "r", startedAt: "t", updatedAt: "t", status: "finished", accepted: [], tokens: 5, kind: "audit", rewritten: [] }), "utf8");
    const old = await readJournal(path);
    expect(old.added).toBeUndefined();
    expect(old).toMatchObject({ kind: "audit", rewritten: [], tokens: 5 });
    await writeJournal(path, journal);
    expect((await readJournal(path)).added).toEqual(journal.added);
    await rm(dir, { recursive: true, force: true });
  });
});
