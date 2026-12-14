import { cp, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { generateMutants } from "./mutate.js";
import { lineFingerprint, mutantsById, parseMutantId, qualifiedMutantId } from "./replant.js";

const FIXTURE = resolve(import.meta.dirname, "..", "fixtures", "audit-vitest");
const SOURCE = "src/rates.ts";

async function checkout(): Promise<{ cwd: string }> {
  const dir = await mkdtemp(join(tmpdir(), "covergen-replant-"));
  await cp(FIXTURE, dir, { recursive: true });
  return { cwd: dir };
}

describe("parseMutantId", () => {
  it("splits a qualified id into its file, its bare id and its line", () => {
    expect(parseMutantId("src/a/b.ts#m12-return-err")).toEqual({ path: "src/a/b.ts", mutant: "m12-return-err", line: 12 });
    expect(qualifiedMutantId("src/a/b.ts", "m12-return-err")).toBe("src/a/b.ts#m12-return-err");
  });

  it("refuses an id with no file or no line", () => {
    expect(parseMutantId("m12-relational")).toBeUndefined();
    expect(parseMutantId("src/a.ts#relational")).toBeUndefined();
  });
});

describe("mutantsById", () => {
  it("plants exactly the bug the audit planted, from the id alone", async () => {
    const repo = await checkout();
    const source = await readFile(join(repo.cwd, SOURCE), "utf8");
    const original = generateMutants({ path: SOURCE, source, lines: [3, 8], max: 10 });
    const wanted = original.filter((m) => m.id === "m8-relational" || m.id === "m3-return");
    const out = await mutantsById(repo, [`${SOURCE}#m8-relational`, `${SOURCE}#m3-return`]);
    expect(out.moved).toEqual([]);
    expect(out.mutants.map((m) => m.id)).toEqual([`${SOURCE}#m8-relational`, `${SOURCE}#m3-return`]);
    expect(out.mutants.map((m) => m.mutant.source)).toEqual([wanted[1]?.source, wanted[0]?.source]);
    expect(out.mutants.every((m) => m.path === SOURCE)).toBe(true);
  });

  it("reports an id the edited source no longer reproduces as moved, and still finds the rest", async () => {
    const repo = await checkout();
    const abs = join(repo.cwd, SOURCE);
    // Line 8 loses its comparison, so the relational bug planted there is gone.
    await writeFile(abs, (await readFile(abs, "utf8")).replace("if (amount > 1000) {", "if (isHigh(amount)) {"), "utf8");
    const out = await mutantsById(repo, [`${SOURCE}#m8-relational`, `${SOURCE}#m3-return`]);
    expect(out.moved).toEqual([`${SOURCE}#m8-relational`]);
    expect(out.mutants.map((m) => m.id)).toEqual([`${SOURCE}#m3-return`]);
  });

  it("reports ids for a file that is gone, and malformed ids, as moved", async () => {
    const repo = await checkout();
    const out = await mutantsById(repo, ["src/gone.ts#m1-return", "not-an-id"]);
    expect(out).toEqual({ mutants: [], moved: ["src/gone.ts#m1-return", "not-an-id"] });
  });

  describe("with line fingerprints", () => {
    const IDS = [`${SOURCE}#m8-relational`, `${SOURCE}#m3-return`];

    /** The fingerprints the audit would record for IDS on the untouched fixture. */
    async function fingerprints(cwd: string): Promise<Record<string, string>> {
      const lines = (await readFile(join(cwd, SOURCE), "utf8")).split("\n");
      return { [`${SOURCE}#m8-relational`]: lineFingerprint(lines[7] ?? ""), [`${SOURCE}#m3-return`]: lineFingerprint(lines[2] ?? "") };
    }

    it("finds every fingerprinted id in an unedited file", async () => {
      const repo = await checkout();
      const prints = await fingerprints(repo.cwd);
      expect(prints[`${SOURCE}#m8-relational`]).toBe(lineFingerprint("  if (amount > 1000) {"));
      expect(prints[`${SOURCE}#m8-relational`]).toMatch(/^[0-9a-f]{16}$/);
      const out = await mutantsById(repo, IDS, prints);
      expect(out.moved).toEqual([]);
      expect(out.mutants.map((m) => m.id)).toEqual(IDS);
    });

    it("reports an edited line that still offers the same operator as moved, and finds it without a fingerprint", async () => {
      const repo = await checkout();
      const prints = await fingerprints(repo.cwd);
      const abs = join(repo.cwd, SOURCE);
      await writeFile(abs, (await readFile(abs, "utf8")).replace("if (amount > 1000) {", "if (amount > 2000) {"), "utf8");
      const out = await mutantsById(repo, IDS, prints);
      expect(out.moved).toEqual([`${SOURCE}#m8-relational`]);
      expect(out.mutants.map((m) => m.id)).toEqual([`${SOURCE}#m3-return`]);
      // A report written before fingerprints: the id regenerates on the edited line, as it always did.
      const old = await mutantsById(repo, IDS);
      expect(old.moved).toEqual([]);
      expect(old.mutants.map((m) => m.id)).toEqual(IDS);
    });

    it("reports an id as moved when a line inserted above puts different text under its number", async () => {
      const repo = await checkout();
      const prints = await fingerprints(repo.cwd);
      const abs = join(repo.cwd, SOURCE);
      // The comparison moves to line 9, and the new line 8 offers a relational bug of its own.
      const original = await readFile(abs, "utf8");
      await writeFile(abs, original.replace("  if (amount > 1000) {", "  const big = amount > 10;\n  if (amount > 1000) {"), "utf8");
      const shifted = await mutantsById(repo, [`${SOURCE}#m8-relational`, `${SOURCE}#m3-return`]);
      expect(shifted.mutants.map((m) => m.id)).toContain(`${SOURCE}#m8-relational`);
      const out = await mutantsById(repo, IDS, prints);
      expect(out.moved).toEqual([`${SOURCE}#m8-relational`]);
      expect(out.mutants.map((m) => m.id)).toEqual([`${SOURCE}#m3-return`]);
    });

    it("matches an id with no fingerprint in the map on its line and operator alone", async () => {
      const repo = await checkout();
      const prints = await fingerprints(repo.cwd);
      const abs = join(repo.cwd, SOURCE);
      await writeFile(abs, (await readFile(abs, "utf8")).replace("if (amount > 1000) {", "if (amount > 2000) {"), "utf8");
      const { [`${SOURCE}#m8-relational`]: _dropped, ...partial } = prints;
      const out = await mutantsById(repo, IDS, partial);
      expect(out.moved).toEqual([]);
      expect(out.mutants.map((m) => m.id)).toEqual(IDS);
    });
  });
});
