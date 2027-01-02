import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { asideLines, asidesOf } from "./aside.js";
import { silentLogger } from "./logger.js";

it("puts every version in a file of its own beside the journal, under a name no test runner takes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "covergen-aside-"));
  const asides = asidesOf(join(dir, "runs", "j1.json"), silentLogger());
  expect(asides.has("src/a.test.ts")).toBe(false);
  asides.keeperOf("src/a.test.ts")(Buffer.from("one"));
  asides.keeperOf("src/a.test.ts")(Buffer.from("two"));
  const paths = [1, 2].map((n) => join(dir, "runs", `j1.${n}.a.test.ts.saved`));
  expect(asides.list).toEqual(paths.map((path) => ({ spec: "src/a.test.ts", path })));
  expect(await Promise.all(paths.map((path) => readFile(path, "utf8")))).toEqual(["one", "two"]);
  expect([asides.has("src/a.test.ts"), asides.has("src/b.test.ts")]).toEqual([true, false]);
  expect(asideLines(asides.list)[0]).toBe(`src/a.test.ts was saved while a test was being tried in it. It is back as it was before that test, and the saved version is in ${paths[0]}`);
  expect(asideLines()).toEqual([]);
  await rm(dir, { recursive: true });
});
