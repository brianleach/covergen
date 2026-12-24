import { describe, expect, it } from "vitest";
import { buildFlows, wayIn } from "./explore.js";
import type { Flow, FlowElement, PageSnapshot } from "./explore.js";
import { arrivalViolation, credentialViolation, duplicateViolation, exploreRules, mutationViolation, offSiteViolation } from "./explore-rules.js";
import { indexSpecs, scanSpec } from "./explore-specs.js";
import type { SpecFile } from "./explore-specs.js";

// Synthetic values only.
const BASE = "https://sentinel-app-4d2b.example.test";

const EXISTING: SpecFile[] = [
  { path: "e2e/items.spec.ts", text: 'await page.goto("/items");\nawait page.getByRole("link", { name: "First item" }).click();' },
];

const pages: PageSnapshot[] = [
  { url: `${BASE}/items`, title: "Items", links: [], elements: [{ role: "link", name: "First item", mutating: false }] },
  {
    url: `${BASE}/settings/profile`,
    title: "Profile",
    links: [],
    elements: [
      { role: "textbox", name: "Display name", mutating: true },
      { role: "button", name: "Save changes", mutating: true },
    ],
  },
  {
    url: `${BASE}/billing`,
    title: "Billing",
    links: [],
    elements: [
      { role: "button", name: "Update card", mutating: true },
      { role: "link", name: "Invoices", mutating: false },
    ],
  },
];
const flows: Flow[] = buildFlows(pages, BASE, indexSpecs(EXISTING, BASE), ["/settings/profile"]);
const flowAt = (route: string): Flow => flows.find((f) => f.route === route) as Flow;

const spec = (route: string, ...body: string[]): string =>
  [
    'import { expect, test } from "@playwright/test";',
    "test.use({ storageState: process.env.APP_STORAGE_STATE });",
    'test("flow", async ({ page }) => {',
    `  await page.goto("${route}");`,
    ...body.map((b) => `  ${b}`),
    "});",
  ].join("\n");

const GOOD = spec("/settings/profile", 'await page.getByRole("button", { name: "Save changes" }).click();', 'await expect(page.getByText("Saved")).toBeVisible();');

describe("credential_in_spec", () => {
  const env = "APP_STORAGE_STATE";
  const flagged = [
    'const user = "someone@example.test";',
    'await page.getByLabel("Password").fill("synthetic-pass");',
    'const opts = { password: "synthetic-pass" };',
    'const headers = { "Authorization": "Bearer synthetic0000token" };',
    'const t = "eyJhbGciOi.eyJzdWIiOiIx.c2lnbmF0dXJl";',
    'const k = "0123456789abcdef0123456789abcdef";',
    'const k = "Zx9Qw3Er7Ty1Ui5Op2As8Df4Gh6Jk0LzXcVbNm";',
    'test.use({ storageState: "state.json" });',
    'await context.addCookies([{ name: "sid", value: "x", url: "/" }]);',
    'await page.setExtraHTTPHeaders({ "x-key": "synthetic" });',
  ];
  for (const line of flagged) {
    it(`flags ${line.slice(0, 40)}, never echoing the text`, () => {
      const v = credentialViolation(`// header\n${line}`, env);
      expect(v?.rule).toBe("credential_in_spec");
      expect(v?.line).toBe(2);
      for (const lit of line.match(/"[^"]{4,}"/g) ?? []) expect(v?.message).not.toContain(lit.slice(1, -1));
    });
  }
  it("passes the configured storage state and ordinary literals", () => {
    expect(credentialViolation(GOOD, env)).toBeUndefined();
    expect(credentialViolation('test.use({ storageState: process.env["APP_STORAGE_STATE"] });\nawait page.goto("/settings/profile/notifications");', env)).toBeUndefined();
    expect(credentialViolation("test.use({ storageState: process.env.OTHER });", env)?.rule).toBe("credential_in_spec");
  });
});

describe("off_site", () => {
  it("refuses an absolute goto even on the base origin, and any off-origin URL", () => {
    expect(offSiteViolation(`await page.goto("${BASE}/items");`, BASE)?.message).toBe("page.goto takes a relative path only");
    expect(offSiteViolation("await page.goto(process.env.APP_BASE_URL + '/items');", BASE)?.rule).toBe("off_site");
    expect(offSiteViolation('await expect(page).toHaveURL("https://other.example.test/x");', BASE)?.rule).toBe("off_site");
    expect(offSiteViolation('await page.request.get("https://other.example.test/api");', BASE)?.rule).toBe("off_site");
    expect(offSiteViolation('await page.route("https://other.example.test/**", (r) => r.abort());', BASE)?.rule).toBe("off_site");
    expect(offSiteViolation('await page.evaluate(() => { window.location.href = "https://other.example.test"; });', BASE)?.rule).toBe("off_site");
  });
  it("passes relative navigation and same-origin assertions", () => {
    expect(offSiteViolation(`await page.goto("/items");\nawait expect(page).toHaveURL("${BASE}/items");\nawait page.goto(\`/items/\${id}\`);`, BASE)).toBeUndefined();
  });
});

describe("mutation_not_allowed", () => {
  it("allows the writable target's own mutating element", () => {
    expect(mutationViolation(GOOD, { baseUrl: BASE, flow: flowAt("/settings/profile"), flows })).toBeUndefined();
  });
  it("catches an action through a const and a regex name", () => {
    const code = spec("/billing", 'const update = page.getByRole("button", { name: /update card/i });', "await update.click();");
    expect(mutationViolation(code, { baseUrl: BASE, flow: flowAt("/billing"), flows })?.line).toBe(5);
  });
  it("refuses a destructive name unless the target flow is writable, and ignores elements only asserted", () => {
    const destroy = spec("/items", 'await page.getByRole("button", { name: "Delete item" }).click();');
    expect(mutationViolation(destroy, { baseUrl: BASE, flow: flowAt("/items"), flows })?.rule).toBe("mutation_not_allowed");
    expect(mutationViolation(destroy, { baseUrl: BASE, flow: flowAt("/settings/profile"), flows })).toBeUndefined();
    const looked = spec("/billing", 'await expect(page.getByRole("button", { name: "Update card" })).toBeVisible();');
    expect(mutationViolation(looked, { baseUrl: BASE, flow: flowAt("/billing"), flows })).toBeUndefined();
  });
});

describe("mutation_not_allowed on a page reached by a click", () => {
  const save = { role: "button", name: "Save profile", mutating: true };
  const site: PageSnapshot[] = [
    {
      url: `${BASE}/settings`,
      title: "Settings",
      links: [],
      elements: [
        { role: "link", name: "Profile", mutating: false },
        { role: "link", name: "Team", mutating: false },
      ],
    },
    { url: `${BASE}/settings/profile`, title: "Profile", links: [], elements: [save, { role: "link", name: "Back", mutating: false }] },
    { url: `${BASE}/settings/team`, title: "Team", links: [], elements: [save] },
  ];
  const check = (code: string, writable: string[], target = "/settings") => {
    const map = buildFlows(site, BASE, indexSpecs([], BASE), writable);
    return mutationViolation(code, { baseUrl: BASE, flow: map.find((f) => f.route === target) as Flow, flows: map });
  };
  const OPEN = 'await page.getByRole("link", { name: "Profile" }).click();';
  const SAVE = 'await page.getByRole("button", { name: "Save profile" }).click();';
  const ARRIVED = 'await expect(page).toHaveURL("/settings/profile");';
  const TEAM_TOO = ["/settings/team"];
  const PROFILE = ["/settings/profile"];
  const BOTH = [...PROFILE, ...TEAM_TOO];

  for (const arrival of [ARRIVED, 'await page.waitForURL("**/settings/profile");', "await expect(page).toHaveURL(/\\/settings\\/profile$/);"]) {
    it(`refuses the save after ${arrival}, and allows it on a writable page`, () => {
      const code = spec("/settings", OPEN, arrival, SAVE);
      expect(check(code, [])).toEqual({ rule: "mutation_not_allowed", message: "the spec acts on a mutating element of a route outside allow_mutations", line: 7 });
      expect(check(code, PROFILE)).toBeUndefined();
    });
  }

  it("refuses the save of a spec that never says where it went, and names the route", () => {
    const code = spec("/settings", OPEN, SAVE);
    expect(check(code, [])).toEqual({
      rule: "mutation_not_allowed",
      message: "the spec acts on a mutating element of /settings/profile, which it reaches by a click",
      line: 6,
    });
    expect(check(code, BOTH)).toBeUndefined();
  });

  it("refuses it when a writable page has the same control too, until the spec asserts that page", () => {
    const code = spec("/settings", OPEN, SAVE);
    expect(check(code, TEAM_TOO)?.message).toBe(
      "the spec acts on a mutating element of /settings/profile, which it reaches by a click; if it means the writable /settings/team, assert that address with toHaveURL first",
    );
    const said = spec("/settings", 'await page.getByRole("link", { name: "Team" }).click();', 'await expect(page).toHaveURL("/settings/team");', SAVE);
    expect(check(said, TEAM_TOO)).toBeUndefined();
  });

  it("refuses it through a const declared before the click, and after Enter on the link", () => {
    const early = spec("/settings", 'const save = page.getByRole("button", { name: "Save profile" });', OPEN, "await save.click();");
    expect(check(early, [])?.line).toBe(5);
    expect(check(spec("/settings", OPEN.replace("click()", 'press("Enter")'), SAVE), [])?.line).toBe(6);
  });

  it("needs a click first, and a real one", () => {
    expect(check(spec("/settings", SAVE), [])).toBeUndefined();
    expect(check(spec("/settings", SAVE.replace("click", "check")), [])).toBeUndefined();
    expect(check(spec("/settings", `// ${OPEN}`, SAVE), [])).toBeUndefined();
    expect(check(spec("/settings", OPEN, `// ${SAVE}`), [])).toBeUndefined();
  });

  it("never refuses a harmless link on the way", () => {
    expect(check(spec("/settings", OPEN, 'await page.getByRole("link", { name: "Back" }).click();', 'await page.getByRole("link", { name: "Unknown" }).click();'), [])).toBeUndefined();
  });

  it("allows a save on the writable page the spec opened, though it lands on a read-only page with the same control", () => {
    const lands = 'await expect(page).toHaveURL("/settings/team");';
    expect(check(spec("/settings/profile", SAVE, lands), PROFILE, "/settings/profile")).toBeUndefined();
    expect(check(spec("/settings/profile", SAVE, lands, 'await page.goto("/settings/profile");', SAVE), PROFILE, "/settings/profile")).toBeUndefined();
    expect(check(spec("/settings/profile", SAVE, lands, SAVE), PROFILE, "/settings/profile")?.line).toBe(7);
    const left = 'await page.getByRole("link", { name: "Team" }).click();';
    expect(check(spec("/settings/profile", left, SAVE, lands), PROFILE, "/settings/profile")?.line).toBe(6);
    expect(check(spec("/settings", '// page.goto("/settings/profile");', SAVE, lands), PROFILE)?.line).toBe(6);
    // Two uses of one const: the first on the writable page, the second after landing.
    const held = 'const save = page.getByRole("button", { name: "Save profile" });';
    expect(check(spec("/settings/profile", held, "await save.click();", lands), PROFILE, "/settings/profile")).toBeUndefined();
    expect(check(spec("/settings/profile", held, "await save.click();", lands, "await save.click();"), PROFILE, "/settings/profile")?.line).toBe(5);
    // The writable page the spec names has no such control, and a spec that names no page before the save.
    expect(check(spec("/settings", SAVE, lands), ["/settings"])?.line).toBe(5);
    expect(check([OPEN, SAVE, lands].join("\n"), PROFILE)?.line).toBe(2);
  });

  // The profile page is writable and opened first; the spec ends up on the read-only team page.
  const LANDS = 'await expect(page).toHaveURL("/settings/team");';
  const leaving: [string, string[]][] = [
    ["a button", ['await page.getByRole("button", { name: "Open team" }).click();']],
    ["a tab", ['await page.getByRole("tab", { name: "Team" }).click();']],
    ["getByText", ['await page.getByText("Team").click();']],
    ["a CSS locator", ['await page.locator("a").click();']],
    ["page.click", ['await page.click("text=Team");']],
    ["a filtered link", ['await page.getByRole("link").filter({ hasText: "Team" }).click();']],
    ["a scoped link const", ['const team = page.getByRole("navigation").getByRole("link", { name: "Team" });', "await team.click();"]],
    ["Enter on the keyboard", ['await page.keyboard.press("Enter");']],
    ["dispatchEvent", ['await page.locator("a").dispatchEvent("click");']],
    ["a jump menu", ['await page.getByRole("combobox").selectOption("team");']],
    ["goto of a variable", ["await page.goto(team);"]],
    ["goBack", ["await page.goBack();"]],
    ["a computed method", ['await page["goBack"]();']],
    ["page.evaluate", ["await page.evaluate(leave);"]],
    ["a helper", ["await openTeam(page);"]],
    ["a check of an address it cannot read", ["await expect(page).toHaveURL(team);"]],
    ["a check that it left", ['await expect(page).not.toHaveURL("/settings/profile");']],
    ["a loop", ["for (const n of [1, 2])"]],
    ["a do loop", ["do"]],
    ["page set to another page", ["page = other;"]],
    ["a tagged template", ["await leave`now`;"]],
    ["a helper that is also a predicate", ["const saved = page.waitForResponse(leave);", "await leave(page);"]],
    ["an optional call", ["await leave?.(page);"]],
    ["a function that has not run yet", ["async function save() {"]],
    ["a callback it runs in", ["await page.waitForResponse(async () =>"]],
  ];
  for (const [how, lines] of leaving) {
    it(`refuses a save after the writable page may have been left by ${how}`, () => {
      expect(check(spec("/settings/profile", ...lines, SAVE, LANDS), PROFILE, "/settings/profile")?.line).toBe(5 + lines.length);
    });
  }

  it("refuses a save in a function that is called after the page was left, and one in a second page", () => {
    const later = spec("/settings/profile", `const save = _ => ${SAVE.slice("await ".length)}`, 'await page.getByText("Team").click();', "await save(page);", LANDS);
    expect(check(later, PROFILE, "/settings/profile")?.line).toBe(5);
    const popup = ['const opened = page.waitForEvent("popup");', 'await page.getByText("Team").click();', "const other = await opened;", 'await page.goto("/settings/profile");', SAVE.replace("page", "other"), LANDS.replace("page", "other")];
    expect(check(spec("/settings", ...popup), PROFILE, "/settings/profile")?.line).toBe(9);
  });

  it("refuses a save after an address that does not prove the writable page is open", () => {
    const lines = (address: string) => check(spec("/settings", address, SAVE, LANDS), PROFILE, "/settings/profile")?.line;
    expect(lines('await expect(page).toHaveURL("/settings/profile");')).toBeUndefined();
    expect(lines('await expect.soft(page).toHaveURL("/settings/profile");')).toBe(6);
    expect(lines('expect(page).toHaveURL("/settings/profile");')).toBe(6);
    expect(lines('await page.goto("/settings/profile" + rest);')).toBe(6);
  });

  it("allows filling and checking the writable page before a save that lands on the read-only one", () => {
    const code = spec(
      "/settings/profile",
      'await page.getByRole("textbox", { name: "Display name" }).fill("Sam (demo)");',
      'await page.getByLabel("Public").check();',
      'await expect(page.getByRole("heading", { name: "Profile" })).toBeVisible();',
      'const saved = page.waitForResponse("**/api/profile");',
      SAVE,
      "await saved;",
      LANDS,
    );
    expect(check(code, PROFILE, "/settings/profile")).toBeUndefined();
    const together = `await Promise.all([page.waitForResponse((r) => r.url().includes("/api/profile") && r.ok()), ${SAVE.replace("await ", "").replace(";", "")}]);`;
    expect(check(spec("/settings/profile", together, LANDS), PROFILE, "/settings/profile")).toBeUndefined();
  });

  it("counts only the pages a spec has named by the time it saves, its target included", () => {
    const refused = (...body: string[]) => check(spec("/settings", OPEN, ...body), TEAM_TOO, "/settings/team");
    const named = LANDS;
    expect(refused(SAVE)?.line).toBe(6);
    expect(refused(`// ${named}`, SAVE)?.line).toBe(7);
    expect(refused('// await page.goto("/settings/team");', SAVE)?.line).toBe(7);
    expect(refused(`await note('await page.goto("/settings/team");');`, SAVE)?.line).toBe(7);
    expect(refused(SAVE, 'await page.goto("/settings/team");')?.line).toBe(6);
    expect(refused(SAVE, named)?.line).toBe(6);
    expect(refused(named.replace("expect(", "expect.soft("), SAVE)?.line).toBe(7);
    expect(refused('await page.waitForURL("/settings/team").catch(() => {});', SAVE)?.line).toBe(7);
    expect(refused(`if (wide) { ${named} }`, SAVE)?.line).toBe(7);
    expect(refused(named, SAVE)).toBeUndefined();
    expect(refused('await page.goto("/settings/team");', SAVE)).toBeUndefined();
  });

  // /settings is writable here, /settings/profile and /admin/settings are not, and all three have the button.
  const three: PageSnapshot[] = [
    { url: `${BASE}/settings`, title: "", links: [], elements: [save] },
    { url: `${BASE}/settings/profile`, title: "", links: [], elements: [save] },
    { url: `${BASE}/admin/settings`, title: "", links: [], elements: [save] },
  ];
  const threeMap = buildFlows(three, BASE, indexSpecs([], BASE), ["/settings"]);
  const onSettings = (...body: string[]) =>
    mutationViolation(spec("/settings", ...body, 'await expect(page).toHaveURL("/settings/profile");'), { baseUrl: BASE, flow: threeMap.find((f) => f.route === "/settings") as Flow, flows: threeMap })?.line;
  const AWAY = 'await page.getByText("Profile").click();';
  const HERE = 'await expect(page).toHaveURL("/settings");';

  const loose = [
    "await expect(page).toHaveURL(/\\/settings/);",
    "await expect(page).toHaveURL(/^\\/settings/i);",
    "await page.waitForURL(/\\/settings/);",
    "await expect(page).toHaveURL(/\\/settings$/);",
    'await page.waitForURL("**/settings");',
  ];
  for (const address of loose) {
    it(`does not take ${address} for the writable page, since it fits a read-only one`, () => {
      expect(onSettings(AWAY, address, SAVE)).toBe(7);
      // It still counts as a visit.
      expect(scanSpec({ path: "", text: address }, BASE).routes).toEqual(["/settings"]);
    });
  }

  it("takes a pattern that fits no other known page, and not an interpolated one that does", () => {
    const at = (address: string) => check(spec("/settings", OPEN, address, SAVE, LANDS), PROFILE, "/settings/profile")?.line;
    expect(at("await expect(page).toHaveURL(/\\/profile$/);")).toBe(7);
    expect(at("await expect(page).toHaveURL(/\\/settings\\/profile$/);")).toBeUndefined();
    expect(at('await page.waitForURL("**/settings/profile");')).toBeUndefined();
    const deep = ["/items/7", "/items/7/edit"].map((path) => ({ url: BASE + path, title: "", links: [], elements: [save] }));
    const deepMap = buildFlows(deep, BASE, indexSpecs([], BASE), ["/items/:id"]);
    const landed = spec("/elsewhere", "await expect(page).toHaveURL(/\\/items\\/7/);", SAVE, 'await expect(page).toHaveURL("/items/7/edit");');
    expect(mutationViolation(landed, { baseUrl: BASE, flow: deepMap.find((f) => f.writable) as Flow, flows: deepMap })?.line).toBe(6);
    const items = ["/items/7", "/items/new"].map((path) => ({ url: BASE + path, title: "", links: [], elements: [save] }));
    const map = buildFlows(items, BASE, indexSpecs([], BASE), ["/items/:id"]);
    const code = spec("/elsewhere", "await page.goto(`/items/${id}`);", SAVE, 'await expect(page).toHaveURL("/items/new");');
    expect(mutationViolation(code, { baseUrl: BASE, flow: map.find((f) => f.writable) as Flow, flows: map })?.line).toBe(6);
  });

  const named: [string, string[]][] = [
    ["a bare to* helper", ["await toProfile(page);"]],
    ["a to* method", ["await nav.toProfile();"]],
    ["a bare check helper", ["await check(page);"]],
    ["a check method of a page object", ["await nav.check();"]],
    ["a bare getBy helper", ["await getByNav(page);"]],
    ["a page object that shares a locator's name", ['if (narrow) { const nav = page.getByRole("navigation"); }', "const nav = new Nav(page);", HERE, "await nav.focus();"]],
    ["a constructor", ["new Leave;"]],
  ];
  for (const [how, lines] of named) {
    it(`refuses a save after ${how}`, () => expect(onSettings(...lines, SAVE)).toBe(5 + lines.length));
  }

  const unsettled: [string, string[]][] = [
    ["an if block", [`if (wide) { ${HERE} }`]],
    ["an if with no block", ['if (wide) await page.goto("/settings");']],
    ["an if on the line before", ["if (wide)", 'await page.goto("/settings");']],
    ["an else", ["if (wide) { note(1); } else", 'await page.goto("/settings");']],
    ["a try", [`try { ${HERE} } catch {}`]],
    ["a finally", [`try { note(1); } finally { ${HERE} }`]],
    ["a catch on the call", ['await page.waitForURL("/settings").catch(() => {});']],
    ["an or", ['await page.goto("/settings") || note(1);']],
    ["Promise.allSettled", ['await Promise.allSettled([expect(page).toHaveURL("/settings")]);']],
    ["Promise.any", ['await Promise.any([page.waitForURL("/settings"), page.waitForURL("/x")]);']],
    ["a helper", [`const back = async () => { ${HERE} };`]],
    ["a check of another page", [HERE.replace("page", "other")]],
  ];
  for (const [how, lines] of unsettled) {
    it(`does not take an address in ${how} for where the page is`, () => expect(onSettings(AWAY, ...lines, SAVE)).toBe(6 + lines.length));
  }

  it("does not carry an address from one test into the next", () => {
    const first = spec("/settings/team", 'await page.getByText("x").click();');
    const second = spec("/settings", OPEN, SAVE);
    expect(check(`${first}\n${second}`, TEAM_TOO, "/settings/team")?.line).toBe(12);
  });

  it("allows waiting and typing on the page, and a wait for the landing address beside the save", () => {
    const lines = [
      'await page.waitForSelector("form");',
      'const form = page.getByRole("form");',
      'const title = form.getByLabel("Title");',
      'await title.pressSequentially("Demo");',
      'const sent = page.waitForRequest((r) => r.url().includes("/api"));',
    ];
    expect(onSettings(...lines, SAVE)).toBeUndefined();
    const click = SAVE.replace("await ", "").replace(";", "");
    expect(onSettings(`await Promise.all([page.waitForURL("/settings/profile"), ${click}]);`)).toBeUndefined();
    expect(onSettings(`await Promise.all([${click}, page.waitForURL("/settings/profile")]);`)).toBeUndefined();
    expect(onSettings(`await Promise.all([page.waitForURL("/settings/profile"), page.getByText("Profile").click()]);`, SAVE)).toBe(6);
    expect(onSettings(SAVE.replace("page.", 'page.getByRole("dialog").'))).toBeUndefined();
    expect(onSettings('const form = page.getByRole("form");', 'const save = form.getByRole("button", { name: "Save profile" });', "await save.click();")).toBeUndefined();
  });

  it("is cleared by naming the writable page again right before the save", () => {
    for (const lines of [[AWAY], ["await toProfile(page);"], ['page.on("dialog", accept);', AWAY], ["for (const x of rows) { await open(x); }"]]) {
      expect(onSettings(...lines, SAVE)).toBe(5 + lines.length);
      expect(onSettings(...lines, HERE, SAVE)).toBeUndefined();
    }
  });

  describe("without semicolons", () => {
    // /items/new is writable; /items/:id and /settings/profile are not, and all three have the button.
    const items: PageSnapshot[] = ["/items/new", "/items/7", "/settings/profile"].map((path) => ({ url: BASE + path, title: "", links: [], elements: [save] }));
    const map = buildFlows(items, BASE, indexSpecs([], BASE), ["/items/new"]);
    const line = (...body: string[]) => {
      const code = ["test('flow', async ({ page }) => {", ...body.map((b) => `  ${b}`), "})"].join("\n").replaceAll(";", "");
      return mutationViolation(code, { baseUrl: BASE, flow: map.find((f) => f.writable) as Flow, flows: map })?.line;
    };
    const NEW = 'await page.goto("/items/new")';
    const AT_NEW = 'await expect(page).toHaveURL("/items/new")';
    const TICK = 'await page.getByRole("checkbox", { name: "Public" }).click()';
    const FILL = 'await page.getByLabel("Title").fill("Demo")';
    const LANDED = 'await expect(page).toHaveURL("/items/7")';

    it("allows a save on a page the spec names, however it got there", () => {
      const click = 'await page.getByRole("link", { name: "New item" }).click()';
      expect(line('await page.goto("/items")', click, AT_NEW, SAVE)).toBeUndefined();
      expect(line('await page.goto("/items")', click, 'await page.waitForURL("/items/new")', SAVE)).toBeUndefined();
      expect(line(NEW, TICK, SAVE)).toBeUndefined();
      expect(line(NEW, FILL, SAVE, LANDED)).toBeUndefined();
      expect(line(NEW, TICK, AT_NEW, SAVE, LANDED)).toBeUndefined();
      expect(line(NEW, "// the form", FILL, "// done", SAVE, LANDED)).toBeUndefined();
      expect(line("const title = `Demo`", NEW, SAVE, LANDED)).toBeUndefined();
      expect(line("if (wide) note(1)", NEW, SAVE, LANDED)).toBeUndefined();
    });

    it("still refuses a save after the page may have been left", () => {
      expect(line(NEW, TICK, SAVE, LANDED)).toBe(4);
      expect(line('await page.goto("/items")', TICK, SAVE)).toBe(4);
    });

    const heads = ["if (wide)", "if (is(wide)) // only then", "else", "while (next())", "for (const x of rows)", "for await (const x of rows)", "do", "wide &&", "wide ||", "wide ?", "const back = () =>", "again:"];
    for (const head of heads) {
      it(`does not take an address on the line after ${head} for where the page is`, () => {
        expect(line(NEW, TICK, head, NEW, SAVE, LANDED)).toBe(6);
        expect(line('await page.goto("/items")', TICK, head, NEW, SAVE)).toBe(6);
      });
    }

    const tails = ["|| note(1)", "&& note(1)", ".catch(ignore)", "?.ok()", "? 1 : 2", ", note(1)", "in rows", "// first\n  || note(1)"];
    for (const tail of tails) {
      it(`does not take an address that the next line carries on with ${tail.replace("\n ", "")} for where the page is`, () => {
        const at = 6 + tail.split("\n").length - 1;
        expect(line(NEW, TICK, NEW, tail, SAVE, LANDED)).toBe(at);
        expect(line('await page.goto("/items")', TICK, NEW, tail, SAVE)).toBe(at);
      });
    }
  });

  it("takes dispatchEvent for a click", () => {
    expect(check(spec("/settings", OPEN.replace("click()", 'dispatchEvent("click")'), SAVE), [])?.line).toBe(6);
  });
});

describe("duplicate_flow", () => {
  const ctx = { baseUrl: BASE, flow: flowAt("/items"), existing: EXISTING, acceptedThisRun: [] as SpecFile[] };
  it("passes a spec that reaches a new route or a new target", () => {
    expect(duplicateViolation(spec("/billing", 'await page.getByRole("link", { name: "Invoices" }).click();'), { ...ctx, flow: flowAt("/billing") })).toBeUndefined();
    expect(duplicateViolation(spec("/items", 'await page.getByRole("link", { name: "Second item" }).click();'), ctx)).toBeUndefined();
  });
  it("passes a spec that arrives at an uncovered page, and refuses one that arrives only at covered pages", () => {
    const arrives = (route: string) => spec("/items", 'await page.getByRole("link", { name: "First item" }).click();', `await expect(page).toHaveURL("${route}");`);
    expect(duplicateViolation(arrives("/billing"), ctx)).toBeUndefined();
    expect(duplicateViolation(arrives("/items"), ctx)?.rule).toBe("duplicate_flow");
    const clicked: SpecFile = { path: "e2e/billing.spec.ts", text: arrives("/billing") };
    expect(duplicateViolation(arrives("/billing"), { ...ctx, existing: [...EXISTING, clicked] })?.rule).toBe("duplicate_flow");
  });
  it("counts specs accepted earlier in this run", () => {
    const code = spec("/billing", 'await page.getByRole("link", { name: "Invoices" }).click();');
    const accepted = [{ path: "e2e/covergen/billing.spec.ts", text: code }];
    expect(duplicateViolation(code, { ...ctx, flow: flowAt("/billing"), acceptedThisRun: accepted })?.rule).toBe("duplicate_flow");
  });
});

describe("arriving at a page only clicks found", () => {
  const via = { from: "/items", clicks: [{ role: "button", name: "Menu" }], direct: false, blocked: 0 };
  const log: PageSnapshot = { url: `${BASE}/log`, title: "", links: [], elements: [{ role: "button", name: "Edits", mutating: false }] };
  const known = buildFlows([...pages, { ...log, via }, { ...log, url: `${BASE}/log-archive` }], BASE, indexSpecs([], BASE), []);
  const flow = known.find((f) => f.route === "/log") as Flow;
  const ctx = { baseUrl: BASE, storageStateEnv: "APP_STORAGE_STATE", flow, flows: known, existing: [], acceptedThisRun: [] };
  const menu = 'await page.getByRole("button", { name: "Menu" }).click();';
  const seen = 'await expect(page.getByRole("menuitem", { name: "Log" })).toBeVisible();';
  const reaches = (code: string) => arrivalViolation(code, ctx) === undefined;

  it("refuses a spec that only opened the menu, through the no_assertion rule", () => {
    const rule = exploreRules.find((r) => r.id === "no_assertion");
    expect(rule?.test?.(spec("/items", menu, seen), ctx)).toEqual({ rule: "no_assertion", message: "the spec never opens /log or checks for an address that is only that page", line: 1 });
    // The same spec for a flow a link reached is judged as it was.
    expect(rule?.test?.(spec("/items", menu, seen), { ...ctx, flow: { ...flow, via: undefined } })).toBeUndefined();
  });

  it("takes the prompt's own pattern beside pages that end the same way or share an :id", () => {
    const elements = [{ role: "button", name: "Edits", mutating: false }];
    const at = (path: string, clicked = false): PageSnapshot => ({ url: `${BASE}${path}`, title: "", links: [], elements, ...(clicked ? { via } : {}) });
    for (const [path, ...siblings] of [["/log", "/admin/log", "/team/log"], ["/items/7", "/items/new", "/items/archive2"]] as const) {
      const all = buildFlows([at(path, true), ...siblings.map((s) => at(s))], BASE, indexSpecs([], BASE), []);
      const target = all.find((f) => f.via) as Flow;
      const pattern = wayIn({ ...target, via }).match(/URL matching (\/.*\/i) before/)?.[1];
      const code = spec("/items", menu, `await expect(page).toHaveURL(${pattern});`, 'await page.getByRole("button", { name: "Edits" }).click();', 'await expect(page.getByText("Opened")).toBeHidden();');
      const rule = exploreRules.find((r) => r.id === "no_assertion");
      expect(rule?.test?.(code, { ...ctx, flow: target, flows: all })).toBeUndefined();
    }
  });

  it("takes an address check or a goto on the page, not one in a comment or one that fits another page", () => {
    expect(reaches(spec("/items", menu, "await expect(page).toHaveURL(/\\/log\\/?(?:[?#]|$)/i);"))).toBe(true);
    expect(reaches(spec("/items", menu, 'await page.waitForURL("/log");'))).toBe(true);
    expect(reaches(spec("/log", seen))).toBe(true);
    expect(reaches(spec("/items", menu, '// await page.goto("/log");', seen))).toBe(false);
    expect(reaches(spec("/items", menu, "await expect(page).toHaveURL(/\\/log/);"))).toBe(false);
  });
});

describe("a control the crawl saw write", () => {
  const menu = { role: "button", name: "Menu" };
  const via = { from: "/", clicks: [menu], direct: false, blocked: 2 };
  const at = (elements: FlowElement[], allow: string[]) => {
    const list = buildFlows(
      [
        { url: `${BASE}/`, title: "", links: [], elements },
        { url: `${BASE}/log`, title: "", links: [], elements: [{ role: "button", name: "Edits", mutating: false }], via },
      ],
      BASE,
      indexSpecs([], BASE),
      allow,
    );
    const press = (route: string, name = '"Menu"') =>
      mutationViolation(spec("/", `await page.getByRole("button", { name: ${name} }).click();`), { baseUrl: BASE, flow: list.find((f) => f.route === route) as Flow, flows: list })?.rule;
    return press;
  };
  const sent = { ...menu, mutating: true, sent: 2 };

  it("is refused on a read-only page, and allowed as the way in to a page that is allowed", () => {
    expect(at([sent], [])("/")).toBe("mutation_not_allowed");
    expect(at([sent], [])("/log")).toBe("mutation_not_allowed");
    expect(at([sent], ["/log"])("/log")).toBeUndefined();
    // Only that control by its name, only for that flow, and only when all that is known is what the click sent.
    expect(at([sent], ["/log"])("/")).toBe("mutation_not_allowed");
    expect(at([sent], ["/log"])("/log", "/Menu/")).toBe("mutation_not_allowed");
    expect(at([{ ...menu, mutating: true }], ["/log"])("/log")).toBe("mutation_not_allowed");
  });
});
