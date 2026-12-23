/**
 * What explore makes of a spec that reaches a page by clicking. Text only: an
 * invented three-page flow map, no browser, no model, nothing written.
 *
 *   npx tsx scripts/spec-arrivals-demo.ts
 *
 * Prints the routes each of four specs reaches and what the write rule says of
 * it, then the flow report before and after one of the user's own specs clicks
 * through to /settings/profile. Exits 1 naming every outcome that is not the
 * expected one.
 */

import { buildFlows, renderReport, type Flow, type PageSnapshot } from "../src/explore.js";
import { mutationViolation } from "../src/explore-rules.js";
import { indexSpecs, scanSpec, type SpecFile } from "../src/explore-specs.js";

const BASE = "http://app.example.test/";
const PROFILE = "/settings/profile";

const PAGES: PageSnapshot[] = [
  { url: BASE, title: "Home", links: [], elements: [{ role: "link", name: "Settings", mutating: false }] },
  { url: `${BASE}settings`, title: "Settings", links: [], elements: [{ role: "link", name: "Profile", mutating: false }] },
  {
    url: `${BASE}settings/profile`,
    title: "Profile",
    links: [],
    elements: [
      { role: "textbox", name: "Display name", mutating: true },
      { role: "button", name: "Save profile", mutating: true },
      { role: "link", name: "Back to settings", mutating: false },
    ],
  },
];

const test = (name: string, ...body: string[]): string =>
  ['import { expect, test } from "@playwright/test";', "", `test("${name}", async ({ page }) => {`, ...body.map((line) => `  ${line}`), "});", ""].join("\n");

const saves = (...check: string[]): string =>
  test(
    "the profile saves",
    'await page.goto("/settings");',
    'await page.getByRole("link", { name: "Profile" }).click();',
    ...check,
    'await page.getByRole("button", { name: "Save profile" }).click();',
  );

const SPECS: { name: string; code: string; writable: string[]; expected: string; reaches: string }[] = [
  { name: "address in a string", code: saves(`await expect(page).toHaveURL("${PROFILE}");`), writable: [], expected: "mutation_not_allowed line 7", reaches: `/settings, ${PROFILE}` },
  { name: "address in a regex", code: saves("await expect(page).toHaveURL(/\\/settings\\/profile$/);"), writable: [], expected: "mutation_not_allowed line 7", reaches: `/settings, ${PROFILE}` },
  { name: "address never checked", code: saves(), writable: [], expected: "mutation_not_allowed line 6", reaches: "/settings" },
  { name: "profile page writable", code: saves(`await expect(page).toHaveURL("${PROFILE}");`), writable: [PROFILE], expected: "allowed", reaches: `/settings, ${PROFILE}` },
];

const OWN: SpecFile[] = [
  { path: "e2e/home.spec.ts", text: test("home links to settings", 'await page.goto("/");', 'await page.getByRole("link", { name: "Settings" }).click();') },
];
const CLICKS_THROUGH: SpecFile = {
  path: "e2e/profile.spec.ts",
  text: test(
    "settings opens the profile",
    'await page.goto("/settings");',
    'await page.getByRole("link", { name: "Profile" }).click();',
    `await expect(page).toHaveURL("${PROFILE}");`,
    'await expect(page.getByRole("textbox", { name: "Display name" })).toBeVisible();',
    'await expect(page.getByRole("button", { name: "Save profile" })).toBeVisible();',
    'await expect(page.getByRole("link", { name: "Back to settings" })).toBeVisible();',
  ),
};

const problems: string[] = [];
const say = (line: string) => process.stdout.write(`${line}\n`);

for (const s of SPECS) {
  const flows = buildFlows(PAGES, BASE, indexSpecs([], BASE), s.writable);
  const flow = flows.find((f) => f.route === "/settings") as Flow;
  const found = mutationViolation(s.code, { baseUrl: BASE, flow, flows });
  const verdict = found ? `${found.rule} line ${found.line}` : "allowed";
  const reaches = scanSpec({ path: s.name, text: s.code }, BASE).routes.join(", ");
  say(`spec: ${s.name}`);
  say(`  reaches: ${reaches}`);
  say(`  write rule: ${verdict}${found ? `: ${found.message}` : ""}`);
  if (verdict !== s.expected) problems.push(`${s.name}: expected ${s.expected}, got ${verdict}`);
  if (reaches !== s.reaches) problems.push(`${s.name}: expected to reach ${s.reaches}, got ${reaches}`);
}

for (const [when, specs, covered] of [
  ["before", OWN, false],
  ["after", [...OWN, CLICKS_THROUGH], true],
] as const) {
  const flows = buildFlows(PAGES, BASE, indexSpecs(specs, BASE), []);
  say(`\n${when}: ${specs.map((s) => s.path).join(", ")}`);
  say(renderReport(flows, { baseUrl: BASE, pages: PAGES.length, maxPages: 25 }).trimEnd());
  const profile = flows.find((f) => f.route === PROFILE);
  if (profile?.covered !== covered) problems.push(`${when}: expected ${PROFILE} ${covered ? "covered" : "uncovered"}`);
}

if (problems.length > 0) {
  say(`\nunexpected:\n${problems.map((p) => `  ${p}`).join("\n")}`);
  process.exitCode = 1;
} else {
  say("\nevery outcome is the expected one");
}
