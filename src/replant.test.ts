import { cp, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { generateMutants } from "./mutate.js";
import { mutantsById, parseMutantId, qualifiedMutantId } from "./replant.js";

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
});
