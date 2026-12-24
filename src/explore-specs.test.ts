import { describe, expect, it } from "vitest";
import { buildFlows } from "./explore.js";
import { indexSpecs, maskLiterals, scanSpec, targetKey } from "./explore-specs.js";

const BASE = "https://app.test";

describe("scanSpec", () => {
  it("reads routes out of every goto form and collapses interpolated segments", () => {
    const spec = {
      path: "e2e/items.spec.ts",
      text: [
        'await page.goto("/items");',
        "await page.goto('/settings/profile/');",
        "await page.goto(`/items/${item.id}/edit`);",
        'await page.goto("https://app.test/billing?plan=pro");',
        'await page.goto("https://elsewhere.test/items");',
        "await page.goto(target);",
      ].join("\n"),
    };
    expect(scanSpec(spec, BASE).routes).toEqual(["/items", "/settings/profile", "/items/:id/edit", "/billing"]);
  });

  it("reads role targets with a string name, a regex name, or no name at all", () => {
    const spec = {
      path: "e2e/profile.spec.ts",
      text: [
        'page.getByRole("button", { name: "Save changes" })',
        "page.getByRole('link', { name: /Back to items/i })",
        'page.getByRole("textbox", { name: `Display name` })',
        'page.getByRole("combobox")',
      ].join("\n"),
    };
    expect(scanSpec(spec, BASE).targets).toEqual([
      "button:save changes",
      "link:back to items",
      "textbox:display name",
      "combobox:",
    ]);
  });

  it("credits nothing for a goto it cannot read", () => {
    expect(scanSpec({ path: "e2e/a.spec.ts", text: "await page.goto(url);" }, BASE).routes).toEqual([]);
  });
});

describe("arrivals", () => {
  const routesOf = (text: string): string[] => scanSpec({ path: "e2e/a.spec.ts", text }, BASE).routes;

  const read: [string, string][] = [
    ['await expect(page).toHaveURL("/settings/profile");', "/settings/profile"],
    ["await page.waitForURL('/settings/profile/?tab=1#top', { timeout: 5000 });", "/settings/profile"],
    ["await expect(page).toHaveURL(`/items/${item.id}/edit`);", "/items/:id/edit"],
    ['await expect(page).toHaveURL("https://app.test/billing");', "/billing"],
    ['await expect(page).toHaveURL("/");', "/"],
    ['await page.waitForURL("**/settings/profile");', "/settings/profile"],
    ["await expect(page).toHaveURL(/\\/settings\\/profile$/);", "/settings/profile"],
    ["await expect(page).toHaveURL(/^\\/settings\\/profile$/i, { timeout: 5000 });", "/settings/profile"],
    ["await page.waitForURL(/\\/settings\\//);", "/settings"],
    ['await expect(page)\n  // the profile\n  .toHaveURL(\n    /* here */ "/settings/profile",\n  );', "/settings/profile"],
  ];
  for (const [text, route] of read) {
    it(`reads ${text.replaceAll(/\s+/g, " ")}`, () => expect(routesOf(text)).toEqual([route]));
  }

  const nothing: string[] = [
    "await expect(page).toHaveURL(/\\/$/);",
    "await expect(page).toHaveURL(/\\/items\\/\\d+$/);",
    "await expect(page).toHaveURL(/\\/(settings|billing)$/);",
    "await expect(page).toHaveURL(/settings/);",
    "await expect(page).toHaveURL(/\\/v1.2/);",
    'await expect(page).not.toHaveURL("/settings/profile");',
    'await expect(page)\n  .not\n  .toHaveURL("/settings/profile");',
    'await expect(page).toHaveURL("https://elsewhere.test/items");',
    'await expect(page).toHaveURL("https://app.test.elsewhere.test/items");',
    'await page.waitForURL("**/");',
    'await page.waitForURL("**/items/*");',
    'await page.waitForURL("**");',
    'await expect(page).toHaveURL("");',
    'await expect(page).toHaveURL("/settings/" + tab);',
    "await expect(page).toHaveURL(target);",
    'await page.waitForURL((url) => url.pathname === "/settings");',
    '// await expect(page).toHaveURL("/settings/profile");',
    '/* await page.waitForURL("/settings/profile"); */',
    'await note(\'then .toHaveURL("/settings/profile")\');',
  ];
  for (const text of nothing) {
    it(`gives nothing for ${text.replaceAll(/\s+/g, " ")}`, () => expect(routesOf(text)).toEqual([]));
  }

  it("is not thrown off by a quote or a slash pair inside a regex", () => {
    const text = "await page.getByText(/it's/).click(); await page.waitForURL(/\\/items\\//); await expect(page).toHaveURL('/billing');";
    expect(routesOf(text)).toEqual(["/items", "/billing"]);
    expect(routesOf("a stray ' quote\nawait page.waitForURL('/items');")).toEqual(["/items"]);
  });

  it("keeps every offset when it masks literals, and leaves a division alone", () => {
    const text = 'const half = total / 2; // "a"\nawait go("x\\"y", /[/"]b/, `m\nn`); const q = a / b;';
    const masked = maskLiterals(text);
    expect(masked).toBe(`const half = total / 2; ${" ".repeat(6)}\nawait go("    ", /     /, \` \n \`); const q = a / b;`);
  });

  it("covers a page an existing spec only arrives at", () => {
    const pages = [{ url: `${BASE}/settings/profile`, title: "Profile", links: [], elements: [{ role: "link", name: "Back", mutating: false }] }];
    const text = (check: string) =>
      `await page.goto("/settings");\nawait page.getByRole("link", { name: "Profile" }).click();\n${check}\nawait expect(page.getByRole("link", { name: "Back" })).toBeVisible();`;
    const flowFor = (check: string) => buildFlows(pages, BASE, indexSpecs([{ path: "e2e/profile.spec.ts", text: text(check) }], BASE), [])[0];
    expect(flowFor('await expect(page).toHaveURL("/settings/profile");')).toMatchObject({ covered: true, coveredBy: ["e2e/profile.spec.ts"] });
    expect(flowFor("")).toMatchObject({ covered: false, coveredBy: [] });
  });
});

describe("indexSpecs", () => {
  const specs = [
    { path: "e2e/items.spec.ts", text: 'page.goto("/items"); page.getByRole("link", { name: "New item" });' },
    { path: "e2e/dashboard.spec.ts", text: 'page.goto("/items"); page.getByRole("heading");' },
  ];
  const index = indexSpecs(specs, BASE);

  it("names every spec that reaches a route, and nothing for a route none reach", () => {
    expect(index.specsForRoute("/items")).toEqual(["e2e/items.spec.ts", "e2e/dashboard.spec.ts"]);
    expect(index.specsForRoute("/billing")).toEqual([]);
  });

  it("matches an element on role and name, ignoring case and extra whitespace", () => {
    expect(index.addressesElement({ role: "link", name: "New  Item", mutating: false })).toBe(true);
    expect(index.addressesElement({ role: "link", name: "Delete item", mutating: true })).toBe(false);
  });

  it("treats a role named with no name option as covering that role", () => {
    expect(index.addressesElement({ role: "heading", name: "Anything at all", mutating: false })).toBe(true);
  });
});

describe("targetKey", () => {
  it("is the comparison both sides use", () => {
    expect(targetKey("BUTTON", "  Save   changes ")).toBe("button:save changes");
  });
});
