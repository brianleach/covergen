import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { chromium } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { browserAvailable, openBrowserReader } from "./explore-browser.js";
import { parseSnapshot, staticReader } from "./explore-html.js";
import { indexSpecs } from "./explore-specs.js";
import {
  buildFlows,
  blockedReason,
  crawl,
  crawlSite,
  exploreEnv,
  fetchSitemap,
  inScope,
  matchRoute,
  normalizeRoute,
  parseSitemap,
  rankFlow,
  renderReport,
  sessionFailure,
} from "./explore.js";
import type { ClickResult, ClickStats, Control, FlowElement, PageReader, PageSnapshot } from "./explore.js";

/**
 * A tiny site, served over loopback from a temp server, standing in for a web app
 * behind a login: a nav, a list with per-item routes, a settings form that writes,
 * a billing page, and a logout route the crawl must never visit. Inline rather
 * than on disk so the whole target is readable beside the assertions.
 */
const PAGES: Record<string, string> = {
  "/": `<html><head><title>Home</title></head><body><nav>
    <a href="/items">Items</a> <a href="/settings/profile">Profile</a>
    <a href="/billing">Billing</a> <a href="/logout">Log out</a>
    <a href="https://elsewhere.test/docs">Docs</a></nav></body></html>`,
  "/items": `<html><head><title>Items</title></head><body>
    <a href="/items/1">First item</a> <a href="/items/2">Second item</a>
    <a href="/items/new">New item</a></body></html>`,
  "/items/1": `<html><head><title>Item</title></head><body>
    <form action="/items/1/delete" method="post"><button type="submit">Delete item</button></form>
    </body></html>`,
  "/items/2": `<html><head><title>Item</title></head><body>
    <form action="/items/2/delete" method="post"><button type="submit">Delete item</button></form>
    </body></html>`,
  "/items/new": `<html><head><title>New item</title></head><body>
    <form method="post"><input aria-label="Item name"><button type="submit">Create</button></form>
    </body></html>`,
  "/settings/profile": `<html><head><title>Profile</title></head><body>
    <form method="post"><input aria-label="Display name"><button type="submit">Save changes</button></form>
    </body></html>`,
  "/billing": `<html><head><title>Billing</title></head><body>
    <form method="post"><input aria-label="Card number"><button type="submit">Update card</button></form>
    </body></html>`,
  "/logout": `<html><head><title>Logged out</title></head><body>Goodbye</body></html>`,
  // Linked from nowhere: what a client-side router reaches, only a seed finds it.
  "/hidden": `<html><head><title>Reports</title></head><body><a href="/items">Back to items</a></body></html>`,
  // A label the parser resolves, and a button in shadow DOM that page.content() never shows.
  "/client": `<html><head><title>Client</title></head><body>
    <label for="q">Search items</label><input id="q" placeholder="Type here"><x-menu></x-menu>
    <script>customElements.define("x-menu", class extends HTMLElement {
      connectedCallback() { this.attachShadow({ mode: "open" }).innerHTML = "<button>Made in shadow</button>"; }
    });</script></body></html>`,
  "/login": `<html><head><title>Log in</title></head><body>
    <form method="post"><input aria-label="Email"><button type="submit">Log in</button></form></body></html>`,
  "/app": `<html><head><title>Dashboard</title></head><body><button aria-label="Account menu">AM</button></body></html>`,
};

/** Two specs that already exist in the imaginary repo, in the shape a real one has. */
const SPECS = [
  {
    path: "e2e/items.spec.ts",
    text: `test("lists items", async ({ page }) => {
      await page.goto("/items");
      await page.getByRole("link", { name: "New item" }).click();
    });`,
  },
  {
    path: "e2e/profile.spec.ts",
    text: `test("saves the profile", async ({ page }) => {
      await page.goto("/settings/profile");
      await page.getByRole("textbox", { name: "Display name" }).fill("Ada");
      await page.getByRole("button", { name: "Save changes" }).click();
    });`,
  },
];

const IGNORE = ["/logout"];

let server: Server;
let base = "";

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname.replace(/(.)\/$/, "$1");
    if (path === "/app" && !(req.headers.cookie ?? "").includes("session=ok")) {
      res.writeHead(302, { location: "/login" });
      res.end();
      return;
    }
    if (path === "/sitemap.xml") {
      const origin = `http://${req.headers.host}`;
      res.writeHead(200, { "content-type": "application/xml" });
      res.end(`<urlset><url><loc>${origin}/hidden</loc></url><url><loc> ${origin}/hidden/ </loc></url>
        <url><loc>https://elsewhere.test/hidden</loc></url><url><loc>${origin}/logout</loc></url></urlset>`);
      return;
    }
    const body = PAGES[path];
    res.writeHead(body ? 200 : 404, { "content-type": "text/html" });
    res.end(body ?? "<html><title>Not found</title></html>");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

afterAll(async () => {
  await new Promise<void>((done) => server.close(() => done()));
});

describe("normalizeRoute", () => {
  it("drops the query, the hash and the trailing slash", () => {
    expect(normalizeRoute("https://app.test/items/?page=2#top", "https://app.test")).toBe("/items");
    expect(normalizeRoute("https://app.test", "https://app.test")).toBe("/");
  });

  it("collapses the segments that identify one record", () => {
    const b = "https://app.test";
    expect(normalizeRoute("/items/42/edit", b)).toBe("/items/:id/edit");
    expect(normalizeRoute("/u/3f2504e0-4f89-11d3-9a0c-0305e82c3301", b)).toBe("/u/:id");
    expect(normalizeRoute("/orders/a1b2c3d4e5f60718", b)).toBe("/orders/:id");
    expect(normalizeRoute("/Settings/Profile", b)).toBe("/settings/profile");
  });
});

describe("matchRoute and inScope", () => {
  it("matches a literal, a segment wildcard and a crossing wildcard", () => {
    expect(matchRoute("/logout", "/logout")).toBe(true);
    expect(matchRoute("/admin/users/:id", "/admin/**")).toBe(true);
    expect(matchRoute("/admin/users/:id", "/admin/*")).toBe(false);
    expect(matchRoute("/items", "/admin/**")).toBe(false);
  });

  it("keeps the crawl on one origin and off the ignored routes", () => {
    const b = "https://app.test/";
    expect(inScope("https://app.test/items", b, IGNORE)).toBe(true);
    expect(inScope("https://elsewhere.test/items", b, IGNORE)).toBe(false);
    expect(inScope("mailto:someone@example.test", b, IGNORE)).toBe(false);
    expect(inScope("https://app.test/logout", b, IGNORE)).toBe(false);
  });
});

/** A reader over PAGES that records what it was asked for, and never writes. */
function fakeReader(read: string[]): PageReader {
  return {
    async read(url) {
      read.push(url);
      return parseSnapshot(PAGES[new URL(url).pathname] ?? "", url);
    },
    async close() {},
  };
}

describe("crawl", () => {
  it("stops at max_pages", async () => {
    const read: string[] = [];
    const pages = await crawl(fakeReader(read), { baseUrl: "https://app.test/", maxPages: 3, ignore: IGNORE });
    expect(pages.length).toBe(3);
    expect(read.map((u) => new URL(u).pathname)).toEqual(["/", "/items", "/settings/profile"]);
  });

  it("reads one page per record route and never visits an ignored one", async () => {
    const read: string[] = [];
    await crawl(fakeReader(read), { baseUrl: "https://app.test/", maxPages: 20, ignore: IGNORE });
    expect(read.filter((u) => u.includes("/items/"))).toEqual(["https://app.test/items/1", "https://app.test/items/new"]);
    expect(read.some((u) => u.endsWith("/logout"))).toBe(false);
  });
});

describe("rankFlow", () => {
  it("puts a money write above a read-only page of the same size, and says why", () => {
    const money = rankFlow("/billing/checkout", [{ role: "textbox", name: "Card", mutating: true }], false);
    expect(money.value).toBeGreaterThan(rankFlow("/about", [{ role: "link", name: "Home", mutating: false }], false).value);
    expect(money.reasons).toEqual(["writes", "money"]);
    expect(rankFlow("/", [], true).reasons).toEqual(["entry point"]);
    expect(rankFlow("/login", [], false).reasons).toEqual(["auth"]);
  });
});

describe("the dry run over the fixture site", () => {
  it("crawls read-only, matches the existing specs, and reports the uncovered flows", async () => {
    const reader = staticReader();
    const pages = await crawl(reader, { baseUrl: base, maxPages: 25, ignore: IGNORE });
    const routes = pages.map((p) => normalizeRoute(p.url, base));
    expect(routes).toEqual(["/", "/items", "/settings/profile", "/billing", "/items/:id", "/items/new"]);

    const flows = buildFlows(pages, base, indexSpecs(SPECS, base), ["/settings/**"]);
    const byRoute = new Map(flows.map((f) => [f.route, f]));

    // The profile spec names the route and both of its controls, so nothing is left.
    expect(byRoute.get("/settings/profile")?.covered).toBe(true);
    // The items spec reaches the route but only addresses one of its three links.
    const items = byRoute.get("/items");
    expect(items?.coveredBy).toEqual(["e2e/items.spec.ts"]);
    expect(items?.covered).toBe(false);
    expect(items?.targets.map((e) => e.name)).toEqual(["First item", "Second item"]);
    // Billing is untouched, ranks on money, and its writes are not allowlisted.
    const billing = byRoute.get("/billing");
    expect(billing?.coveredBy).toEqual([]);
    expect(billing?.reasons).toEqual(["writes", "money"]);
    expect(blockedReason(billing as never)).toBe("not in explore.allow_mutations");
    // The record route's only control deletes, so a dry run offers nothing there.
    expect(byRoute.get("/items/:id")?.targets).toEqual([]);

    const report = renderReport(flows, { baseUrl: base, pages: pages.length, maxPages: 25 });
    expect(report).toContain("6 routes crawled (max 25), 1 covered, 5 uncovered");
    expect(report).toContain("/items/new");
    expect(report).toContain("2 flows a generation pass would target:");
  });
});

describe("seeded routes", () => {
  it("crawls a route only a seed reaches, marks it seeded, and keeps max_pages the ceiling", async () => {
    const read: string[] = [];
    const pages = await crawl(fakeReader(read), { baseUrl: "https://app.test/", maxPages: 20, ignore: IGNORE, seeds: ["/hidden", "/logout"] });
    expect(read.map((u) => new URL(u).pathname).slice(0, 2)).toEqual(["/", "/hidden"]);
    expect(read.some((u) => u.endsWith("/logout"))).toBe(false);
    const flows = buildFlows(pages, "https://app.test/", indexSpecs([], "https://app.test/"), []);
    expect(flows.find((f) => f.route === "/hidden")?.reasons).toContain("seeded");
    expect(flows.find((f) => f.route === "/items")?.reasons).not.toContain("seeded");

    const capped: string[] = [];
    await crawl(fakeReader(capped), { baseUrl: "https://app.test/", maxPages: 2, ignore: IGNORE, seeds: ["/hidden", "/billing", "/items/new"] });
    expect(capped.map((u) => new URL(u).pathname)).toEqual(["/", "/hidden"]);
  });

  it("reads a sitemap down to the in-scope routes, once each", async () => {
    const xml = `<urlset><url><loc>https://app.test/a</loc></url><url><loc>https://app.test/a/</loc></url>
      <url><loc>https://other.test/a</loc></url><url><loc>https://app.test/logout</loc></url><url><loc>https://app.test/b?x=1&amp;y=2</loc></url></urlset>`;
    expect(parseSitemap(xml, "https://app.test/", IGNORE)).toEqual(["https://app.test/a", "https://app.test/b?x=1&y=2"]);
  });

  it("fetches the fixture sitemap and seeds only the in-scope route", async () => {
    const seeds = await fetchSitemap(base, IGNORE);
    expect(seeds).toEqual([`${base}hidden`]);
    expect(await fetchSitemap("http://127.0.0.1:1/", IGNORE)).toEqual([]);
    const pages = await crawl(staticReader(), { baseUrl: base, maxPages: 25, ignore: IGNORE, seeds });
    expect(pages.filter((p) => p.seeded).map((p) => normalizeRoute(p.url, base))).toEqual(["/hidden"]);
  });
});

describe("the session check", () => {
  const SENTINEL = "/outside/SENTINEL-state-path.json";
  const withCookie: typeof fetch = (input, init) => fetch(input, { ...init, headers: { cookie: "session=ok" } });

  it("catches the bounce to a login page when no marker is configured", async () => {
    const { storageStatePath } = exploreEnv(
      { baseUrlEnv: "X_BASE", storageStateEnv: "X_STATE", allowMutations: [], maxPages: 5, ignorePatterns: [], specGlob: "", seedRoutes: [], sitemap: false, testCommand: [], specDir: "e2e", k: 3, timeoutMs: 1 },
      { X_BASE: `${base}app`, X_STATE: SENTINEL },
    );
    const read: string[] = [];
    const reader: PageReader = { read: (url) => (read.push(url), staticReader().read(url)), close: async () => {} };
    let message = "";
    await expect(
      crawl(reader, {
        baseUrl: `${base}app`,
        maxPages: 25,
        ignore: IGNORE,
        verify: (first) => {
          message = sessionFailure(first, { baseUrl: `${base}app`, hasSession: storageStatePath !== undefined }) ?? "";
          if (message) throw new Error(message);
        },
      }),
    ).rejects.toThrow(/session check failed/);
    expect(read.length).toBe(1);
    expect(message).toContain("redirected to /login");
    expect(message).not.toContain("SENTINEL");
  });

  it("passes with the marker on the first page and fails without it, with the documented message", async () => {
    const loggedIn = { role: "button", name: "account MENU" };
    const good = await staticReader(withCookie).read(`${base}app`);
    expect(sessionFailure(good, { baseUrl: `${base}app`, loggedIn, hasSession: true })).toBeUndefined();
    const bounced = await staticReader().read(`${base}app`);
    const message = sessionFailure(bounced, { baseUrl: `${base}app`, loggedIn: { role: "button", name: "Account menu" }, hasSession: true });
    expect(message).toBe(
      'explore: session check failed: the first page does not show button "Account menu". The saved session is missing or expired; log in again and re-save it.',
    );
    expect(message).not.toContain("SENTINEL");
    // No session and no marker: nothing to check, and the public home page passes.
    expect(sessionFailure(await staticReader().read(base), { baseUrl: base, hasSession: false })).toBeUndefined();
  });

  it("names the mode in the report header and never the session file", () => {
    const report = renderReport([], { baseUrl: base, pages: 1, maxPages: 5, session: "heuristic" });
    expect(report).toContain("session: heuristic");
    expect(report).not.toContain("SENTINEL");
  });
});

describe("exploreEnv", () => {
  const options = {
    baseUrlEnv: "X_BASE",
    storageStateEnv: "X_STATE",
    allowMutations: [],
    maxPages: 5,
    ignorePatterns: [],
    specGlob: "e2e/**/*.spec.ts",
    seedRoutes: [],
    sitemap: false,
    testCommand: ["npx", "playwright", "test"],
    specDir: "e2e",
    k: 3,
    timeoutMs: 120_000,
  };

  it("reads both from the environment and treats a missing session as legal", () => {
    expect(exploreEnv(options, { X_BASE: "https://app.test" })).toEqual({ baseUrl: "https://app.test", storageStatePath: undefined });
    expect(exploreEnv(options, { X_BASE: "https://app.test", X_STATE: "/outside/state.json" }).storageStatePath).toBe("/outside/state.json");
  });

  it("refuses to guess the target", () => {
    expect(() => exploreEnv(options, {})).toThrow(/X_BASE/);
  });
});

/** A page of an invented app: the controls it shows, the links it has, and where a click on each control goes. */
interface AppPage {
  controls?: string[];
  /** Control name to a route, or to the controls a click reveals. */
  on?: Record<string, string | string[]>;
  links?: string[];
  mutating?: string[];
  /** What the server answers for the address. Default 200. */
  status?: number;
  /** Opened a worker or the like, so the reader refuses to click. */
  unguarded?: boolean;
}

/** A reader over an invented app that can click, recording every call it gets. */
function clickingReader(app: Record<string, AppPage>, calls: string[]): PageReader & { click: NonNullable<PageReader["click"]> } {
  const origin = "https://app.test";
  const shot = (route: string, revealed: string[] = []): PageSnapshot => {
    const page = app[route] ?? {};
    const visible: Control[] = [...(page.controls ?? []), ...revealed].map((name) => ({ role: "button", name }));
    const elements: FlowElement[] = visible.map((c) => ({ ...c, mutating: page.mutating?.includes(c.name) ?? false }));
    return { url: origin + route, title: route, links: (page.links ?? []).map((l) => origin + l), elements, visible };
  };
  return {
    async read(url) {
      const route = new URL(url).pathname;
      calls.push(`read ${route}`);
      return { ...shot(route), status: app[route]?.status ?? 200 };
    },
    async click(url, clicks): Promise<ClickResult> {
      let route = new URL(url).pathname;
      calls.push(`click ${route} ${clicks.map((c) => c.name).join(" > ")}`);
      if (app[route]?.unguarded) return { blocked: 0, sent: [], unguarded: true };
      let revealed: string[] = [];
      for (const { name } of clicks) {
        const to = app[route]?.on?.[name];
        if (typeof to === "string") route = to;
        revealed = Array.isArray(to) ? to : [];
      }
      return { page: shot(route, revealed), blocked: 0, sent: clicks.map(() => 0) };
    },
    async close() {},
  };
}

describe("the click pass", () => {
  const site = { baseUrl: "https://app.test/", maxPages: 20, ignore: IGNORE };
  const run = async (app: Record<string, AppPage>, opts: { maxClicks: number; maxPages?: number }) => {
    const calls: string[] = [];
    const { pages, clicks } = await crawlSite(clickingReader(app, calls), { ...site, ...opts });
    const flows = buildFlows(pages, site.baseUrl, indexSpecs([], site.baseUrl), []);
    const report = renderReport(flows, { baseUrl: site.baseUrl, pages: pages.length, maxPages: 20, clicks });
    return { calls, clicked: calls.filter((c) => c.startsWith("click ")), pages, flows, clicks: clicks as ClickStats, report };
  };
  const via = (pages: PageSnapshot[], route: string) => pages.find((p) => new URL(p.url).pathname === route)?.via;

  it("at 0 makes the same calls and prints the same bytes as the link crawl", async () => {
    const app: Record<string, AppPage> = {
      "/": { controls: ["Reports"], on: { Reports: "/reports" }, links: ["/items"] },
      "/items": { controls: ["Filter"] },
    };
    const calls: string[] = [];
    const before = await crawl(clickingReader(app, calls), site);
    const off = await run(app, { maxClicks: 0 });
    expect(off.calls).toEqual(calls);
    expect(off.calls).toEqual(["read /", "read /items"]);
    expect(off.clicks).toBeUndefined();
    // The report main printed for these two pages, byte for byte.
    expect(off.report).toBe(
      [
        "explore https://app.test/: 2 routes crawled (max 20), 0 covered, 2 uncovered",
        "",
        "  value  cov  route                               els  why",
        "   4.24  no   /                                     1  entry point",
        "   1.41  no   /items                                1  ",
        "",
        "2 flows a generation pass would target:",
        '  /: button "Reports"',
        '  /items: button "Filter"',
        "",
      ].join("\n"),
    );
    expect(renderReport(buildFlows(before, site.baseUrl, indexSpecs([], site.baseUrl), []), { baseUrl: site.baseUrl, pages: 2, maxPages: 20 })).toBe(off.report);
  });

  it("says clicks were not tried when the reader cannot click", async () => {
    const { pages, clicks } = await crawlSite(fakeReader([]), { ...site, maxClicks: 5 });
    expect(clicks).toBe("untried");
    expect(renderReport([], { baseUrl: site.baseUrl, pages: pages.length, maxPages: 20, clicks })).toContain("clicks: not tried");
  });

  it("finds a page behind one click and behind two, after the link crawl, and reports how", async () => {
    const { calls, pages, flows, clicks, report } = await run(
      {
        "/": { controls: ["Reports", "Menu"], on: { Reports: "/reports", Menu: ["Exports"], Exports: "/exports" }, links: ["/items"] },
        "/items": {},
        "/exports": { status: 404 },
      },
      { maxClicks: 10 },
    );
    expect(calls.slice(0, 3)).toEqual(["read /", "read /items", "click / Reports"]);
    expect(calls).toContain("click / Menu > Exports");
    expect(via(pages, "/reports")).toEqual({ from: "/", clicks: [{ role: "button", name: "Reports" }], direct: true, blocked: 0 });
    expect(via(pages, "/exports")?.direct).toBe(false);
    expect(via(pages, "/items")).toBeUndefined();
    const reasons = Object.fromEntries(flows.map((f) => [f.route, f.reasons]));
    expect(reasons).toEqual({ "/": ["entry point"], "/items": [], "/reports": ["click-only"], "/exports": ["click-only"] });
    // No weight: a click-only page is worth what the same page found by a link is.
    expect(flows.find((f) => f.route === "/reports")?.value).toBe(flows.find((f) => f.route === "/items")?.value);
    expect(report).toContain('\n/reports: button "Reports" on /\n');
    expect(report).toContain('\n/exports: button "Menu", then button "Exports" on /, cannot be opened directly\n');
    expect(clicks).toEqual({ tried: 3, found: 2, blocked: 0, skippedMutating: 0, unguarded: 0 });
    expect(report).toContain("\nclicks: 3 tried, 2 pages found, 0 requests blocked, 0 controls skipped as mutating\n");
  });

  it("keeps what the guard stopped on the way, and does not target such a page unless it is writable", async () => {
    const app: Record<string, AppPage> = { "/": { controls: ["Reports"], on: { Reports: "/reports" } }, "/reports": { controls: ["Filter"] } };
    const inner = clickingReader(app, []);
    const reader: PageReader = { ...inner, click: async (url, clicks) => ({ ...(await inner.click!(url, clicks)), blocked: 2, sent: [2] }) };
    const { pages } = await crawlSite(reader, { ...site, maxClicks: 1 });
    expect(via(pages, "/reports")?.blocked).toBe(2);
    const reason = (allow: string[], list = pages) => {
      const flow = buildFlows(list, site.baseUrl, indexSpecs([], site.baseUrl), allow).find((f) => f.route === "/reports");
      return blockedReason(flow as never);
    };
    expect(reason([])).toBe("the clicks that reach it sent requests the crawl blocked, not in explore.allow_mutations");
    expect(reason(["/reports"])).toBe("");
    const quiet = await run(app, { maxClicks: 1 });
    expect(reason([], quiet.pages)).toBe("");
  });

  it("counts a control whose click sent something as a write, on the page and wherever it was not clicked", async () => {
    const app: Record<string, AppPage> = {
      "/": { controls: ["Account", "Menu"], on: { Menu: ["Share"] }, links: ["/a", "/b"] },
      "/a": { controls: ["Account"] },
      "/b": { controls: ["Account", "Filter"] },
    };
    const inner = clickingReader(app, []);
    // Account writes on / and not on /a; Share, shown by Menu, writes too.
    const reader: PageReader = {
      ...inner,
      async click(url, clicks) {
        const sent: number[] = clicks.map((c) => ((c.name === "Account" && url.endsWith("test/")) || c.name === "Share" ? 2 : 0));
        return { ...(await inner.click!(url, clicks)), blocked: sent.reduce((a, b) => a + b, 0), sent };
      },
    };
    // Five clicks: Account, Menu, Filter and Share once each, then Account again on /a. /b keeps its own untried.
    const { pages, clicks } = await crawlSite(reader, { ...site, maxClicks: 5 });
    const flows = buildFlows(pages, site.baseUrl, indexSpecs([], site.baseUrl), ["/b"]);
    const targets = Object.fromEntries(flows.map((f) => [f.route, f.targets.map((e) => e.name)]));
    expect(targets).toEqual({ "/": ["Menu"], "/a": ["Account"], "/b": ["Account", "Filter"] });
    expect(flows.find((f) => f.route === "/b")?.elements.find((e) => e.name === "Account")).toMatchObject({ mutating: true, sent: 2 });
    expect(flows.find((f) => f.route === "/")?.elements.find((e) => e.name === "Share")).toMatchObject({ mutating: true, sent: 2 });
    const report = renderReport(flows, { baseUrl: site.baseUrl, pages: 3, maxPages: 20, clicks });
    expect(report).toContain('\nbutton "Account": a click sent 2 requests the crawl blocked, so it counts as a write on /, /b\n');
  });

  it("blames the click that sent something, not the one after it, and clears a control only by a click that landed", async () => {
    const app: Record<string, AppPage> = { "/": { controls: ["Account"], on: { Account: ["Log"] }, links: ["/a"] }, "/a": { controls: ["Account"] } };
    for (const [onA, read] of [[[], true], [[0], false], [[0], true]] as const) {
      const cleared = onA.length > 0 && read;
      const inner = clickingReader(app, []);
      const reader: PageReader = {
        ...inner,
        async click(url, clicks) {
          const { page } = await inner.click!(url, clicks);
          if (url.endsWith("/a")) return { ...(read ? { page } : {}), blocked: 0, sent: [...onA] };
          return { page, blocked: 2, sent: clicks.map((_, i) => (i === 0 ? 2 : 0)) };
        },
      };
      const { pages } = await crawlSite(reader, { ...site, maxClicks: 3 });
      const element = (i: number, name: string) => pages[i]?.elements.find((e) => e.name === name);
      expect(element(0, "Account")).toMatchObject({ mutating: true, sent: 2 });
      expect(element(0, "Log")).toBeUndefined();
      expect(element(1, "Account")?.sent).toBe(cleared ? undefined : 2);
    }
  });

  it("starts a click path in the case the address has", async () => {
    const { pages } = await run({ "/": { links: ["/Boards"] }, "/Boards": { controls: ["Reports"], on: { Reports: "/reports" } } }, { maxClicks: 3 });
    expect(via(pages, "/reports")?.from).toBe("/Boards");
  });

  it("is not direct when the address opens on another route, or does not open at all", async () => {
    const app: Record<string, AppPage> = { "/": { controls: ["Reports"], on: { Reports: "/reports" } } };
    for (const reply of ["elsewhere", "throws"]) {
      const inner = clickingReader(app, []);
      const reader: PageReader = {
        ...inner,
        async read(url) {
          if (!url.endsWith("/reports")) return inner.read(url);
          if (reply === "throws") throw new Error("net::ERR_ABORTED");
          return inner.read("https://app.test/");
        },
      };
      const { pages } = await crawlSite(reader, { ...site, maxClicks: 1 });
      expect(via(pages, "/reports")?.direct).toBe(false);
      expect(pages[1]?.url).toBe("https://app.test/reports");
    }
  });

  it("does not call a page a link reaches click-only, even when a click reaches it too", async () => {
    const { pages, clicks } = await run({ "/": { controls: ["Items"], on: { Items: "/items" }, links: ["/items"] }, "/items": {} }, { maxClicks: 5 });
    expect(pages).toHaveLength(2);
    expect(via(pages, "/items")).toBeUndefined();
    expect(clicks.found).toBe(0);
  });

  it("knows a page by the address a link asked for and by the one it was sent on to", async () => {
    for (const to of ["/old", "/new"]) {
      const inner = clickingReader({ "/": { controls: ["Go"], on: { Go: to }, links: ["/old"] } }, []);
      const reader: PageReader = { ...inner, read: (url) => inner.read(url.replace("/old", "/new")) };
      const { pages } = await crawlSite(reader, { ...site, maxClicks: 5 });
      expect(pages.map((p) => new URL(p.url).pathname), to).toEqual(["/", "/new"]);
      expect(pages[1]?.via, to).toBeUndefined();
    }
  });

  it("follows the links and the controls of a page it found, from the page that opens when it does not itself", async () => {
    const { calls, pages, clicked } = await run(
      {
        "/": { controls: ["Wizard"], on: { Wizard: "/wizard" } },
        "/wizard": { controls: ["Next"], on: { Next: "/wizard/two" }, links: ["/help"], status: 404 },
        "/wizard/two": { controls: ["Finish"], on: { Finish: "/wizard/three" }, status: 404 },
      },
      { maxClicks: 10 },
    );
    expect(calls).toContain("read /help");
    expect(via(pages, "/help")).toBeUndefined();
    expect(via(pages, "/wizard/two")).toMatchObject({ from: "/", clicks: [{ name: "Wizard" }, { name: "Next" }] });
    // /wizard/three would be a third click from a page that opens, so it is out of reach.
    expect(clicked).toEqual(["click / Wizard", "click / Wizard > Next"]);
  });

  it("starts the count again on a page that opens directly", async () => {
    const { clicked } = await run(
      { "/": { controls: ["A"], on: { A: ["B"], B: "/b" } }, "/b": { controls: ["C"], on: { C: "/c" } } },
      { maxClicks: 10 },
    );
    expect(clicked).toEqual(["click / A", "click / A > B", "click /b C"]);
  });

  it("stops at max_clicks and at max_pages", async () => {
    const app: Record<string, AppPage> = { "/": { controls: ["A", "B", "C"], on: { A: "/a", B: "/b", C: "/c" } } };
    expect((await run(app, { maxClicks: 2 })).clicked).toEqual(["click / A", "click / B"]);
    const capped = await run(app, { maxClicks: 10, maxPages: 2 });
    expect(capped.pages).toHaveLength(2);
    expect(capped.clicked).toEqual(["click / A"]);
    expect((await run(app, { maxClicks: 10, maxPages: 1 })).clicked).toEqual([]);
  });

  it("tries a control it has clicked elsewhere only after every new one", async () => {
    const { clicked } = await run(
      { "/": { controls: ["Header", "One"], links: ["/x", "/y"] }, "/x": { controls: ["Header", "Two"] }, "/y": { controls: ["Header", "Three"] } },
      { maxClicks: 6 },
    );
    expect(clicked).toEqual(["click / Header", "click / One", "click /x Two", "click /y Three", "click /x Header", "click /y Header"]);
  });

  it("leaves alone a mutating control, a destructive name, a nameless one, a doubled one and one not visible", async () => {
    const calls: string[] = [];
    const inner = clickingReader({ "/": {} }, calls);
    const el = (role: string, name: string, mutating = false): FlowElement => ({ role, name, mutating });
    const elements = [
      el("button", "Save", true),
      // The parser flagged this one harmless before its name was corrected.
      el("button", "Log out"),
      // The same name on a harmless and a mutating control: no telling which is which.
      el("tab", "Archive"),
      el("tab", "Archive", true),
      el("button", ""),
      el("button", "Twice"),
      el("button", "Twice"),
      el("menuitem", "Closed menu item"),
      el("textbox", "Search"),
      el("button", "Filter"),
    ];
    const visible = [...elements.filter((e) => e.name !== "Closed menu item" && e.name !== "Archive"), el("tab", "Archive")].map(({ role, name }) => ({ role, name }));
    const reader: PageReader = { ...inner, read: async (url) => ({ url, title: "", links: [], elements, visible, status: 200 }) };
    const { clicks } = await crawlSite(reader, { ...site, maxClicks: 20 });
    expect(calls).toEqual(["click / Filter"]);
    expect((clicks as ClickStats).skippedMutating).toBe(3);
  });

  it("drops a page whose click landed on an ignored route or off the origin", async () => {
    const { pages, clicks } = await run({ "/": { controls: ["Bye"], on: { Bye: "/logout" } } }, { maxClicks: 5 });
    expect(pages).toHaveLength(1);
    expect(clicks.found).toBe(0);
  });

  it("gives up on a page the guard cannot cover after one try, and says so", async () => {
    const { clicked, clicks, report } = await run(
      { "/": { controls: ["A", "B"], unguarded: true, links: ["/x"] }, "/x": { controls: ["C"] } },
      { maxClicks: 9 },
    );
    expect(clicked).toEqual(["click / A", "click /x C"]);
    expect(clicks.unguarded).toBe(1);
    expect(report).toContain("1 page not clicked because the guard could not cover it");
  });
});

// CI has no browser. The crawl, the matching and the report are proven above
// without one; this is the seam that says the browser reader returns the same
// snapshot shape from the same site when a browser does exist.
const hasBrowser = await browserAvailable();

describe.skipIf(!hasBrowser)("the browser reader", () => {
  it("reads the fixture site through Chromium and agrees with the static reader", async () => {
    const reader = await openBrowserReader();
    try {
      const fromBrowser = await reader.read(base);
      const fromStatic: PageSnapshot = await staticReader().read(base);
      expect(fromBrowser.title).toBe(fromStatic.title);
      expect(fromBrowser.elements).toEqual(fromStatic.elements);
    } finally {
      await reader.close();
    }
  }, 60_000);
});

describe.skipIf(!hasBrowser)("the browser reader's aria correction", () => {
  it("names the labelled input and adds the shadow DOM button, counting both", async () => {
    const counts: { corrected: number; appended: number }[] = [];
    const reader = await openBrowserReader({ onNames: (c) => counts.push(c) });
    try {
      const page = await reader.read(`${base}client`);
      expect(page.elements).toEqual([
        { role: "textbox", name: "Search items", mutating: false },
        { role: "button", name: "Made in shadow", mutating: true },
      ]);
      expect(counts).toEqual([{ corrected: 0, appended: 1 }]);
    } finally {
      await reader.close();
    }
  }, 60_000);
});

const BAR = `<button type="button" id="account">Account</button><button type="button">Filter</button><script>
  document.getElementById("account").onclick = () => { fetch("/seen", { method: "POST" }).catch(() => {}); navigator.sendBeacon("/seen", "x"); };
</script>`;
const COVER = `<div style="position:fixed;inset:0;z-index:9"></div>`;

/**
 * An app whose controls do what a click can do to a server. Every request,
 * socket and socket message is recorded, so a write that got past the guard shows.
 */
const CLICK_APP: Record<string, string> = {
  "/bar": `<body>${BAR}<a href="/bar-worker">Worker</a><a href="/bar-covered">Covered</a></body>`,
  "/bar-worker": `<body>${BAR}<script>new Worker("/worker.js")</script></body>`,
  "/bar-covered": `<body>${BAR}${COVER}</body>`,
  "/bar-noisy": `<body>${BAR}${COVER}<script>setTimeout(() => fetch("/seen", { method: "POST" }).catch(() => {}), 2500)</script></body>`,
  "/": `<html><body>
    <div role="tablist"><button role="tab" type="button" data-to="/reports">Reports</button></div>
    <button type="button" data-to="/team">Team</button>
    <button type="button" onclick="document.querySelector('[role=menu]').hidden = false">Menu</button>
    <div role="menu" hidden><button role="menuitem" type="button" data-to="/exports">Exports</button></div>
    <a href="/linked">Linked</a> <button type="button" data-to="/linked">Also linked</button>
    <script>for (const el of document.querySelectorAll("[data-to]")) el.onclick = () => history.pushState({}, "", el.dataset.to);</script></body></html>`,
  "/writes": `<html><body><button type="button">Share board</button><button type="button">Leave board</button>
    <script>
      const open = new WebSocket("ws://" + location.host + "/live");
      open.onopen = () => open.send("loaded");
      const [share, leave] = document.querySelectorAll("button");
      share.onclick = () => {
        fetch("/api/share", { method: "POST", body: "{}" }).catch(() => {});
        navigator.sendBeacon("/api/seen", "x");
        open.send("shared on the open socket");
        const fresh = new WebSocket("ws://" + location.host + "/new");
        fresh.onopen = () => fresh.send("shared on a new socket");
        const frame = document.createElement("iframe");
        document.body.append(frame);
        frame.contentWindow.fetch("/api/frame", { method: "POST" }).catch(() => {});
        try { new Worker("/worker.js"); } catch {}
        try { new frame.contentWindow.Worker("/worker.js"); } catch {}
      };
      leave.onclick = () => { location.href = "/next"; };
      addEventListener("pagehide", () => {
        navigator.sendBeacon("/api/left", "x");
        fetch("/api/left-fetch", { method: "POST", keepalive: true }).catch(() => {});
        const xhr = new XMLHttpRequest();
        xhr.open("POST", "/api/left-xhr");
        xhr.send("x");
      });
      document.addEventListener("visibilitychange", () => navigator.sendBeacon("/api/hidden", "x"));
    </script></body></html>`,
  "/next": `<html><body><script>new Worker("/worker.js").postMessage("write");</script></body></html>`,
  "/doors": `<html><body>
    <button type="button" onclick="location.href='/logout'">Exit</button>
    <button type="button" onclick="location.href='/bounce'">Bounce</button>
    <button type="button" onclick="location.href='/hop'">Hop</button>
    <button type="button" onclick="location.href='/away'">Away</button>
    <button type="button" onclick="location.href='http://localhost:' + location.port + '/elsewhere'">Partner</button>
    <button type="button" onclick="fetch('/clicked?logout')">Log out</button>
    <form action="/clicked"><button name="form">Apply</button></form>
    <button form="late" onclick="fetch('/clicked?owned')">Owned</button><form id="late" action="/clicked"></form>
    <button type="button" disabled>Off</button>
    <button type="button" onclick="fetch('/clicked?twin')">Twin</button><button type="button" onclick="fetch('/clicked?twin')">Twin</button>
    </body></html>`,
  "/memory": `<html><body><button type="button">Remember</button><p></p><script>
      const seen = localStorage.getItem("seen") ?? document.cookie;
      document.querySelector("button").onclick = () => {
        history.pushState({}, "", seen ? "/remembered" : "/fresh");
        localStorage.setItem("seen", "yes"); document.cookie = "seen=yes";
      };</script></body></html>`,
  "/worker": `<html><body><button type="button">Go</button><script>
      const worker = new Worker("/worker.js");
      document.querySelector("button").onclick = () => worker.postMessage("write");</script></body></html>`,
  "/shared": `<html><body><button type="button">Go</button><script>
      const worker = new SharedWorker("/shared.js");
      document.querySelector("button").onclick = () => worker.port.postMessage("write");</script></body></html>`,
  "/service": `<html><body><button type="button">Go</button><script>
      navigator.serviceWorker.register("/service.js");
      document.querySelector("button").onclick = async () => (await navigator.serviceWorker.getRegistration())?.active?.postMessage("write");</script></body></html>`,
  "/forever": `<html><body><button type="button" onclick="setTimeout(() => { for (;;); }, 100)">Go</button></body></html>`,
  "/linked": `<html><body>Linked</body></html>`,
};

/** Script for the home of one way to write, run by a click on "Go". `frame` is an iframe the page loaded with. */
const WAYS_TO_WRITE: Record<string, string> = {
  // The address change shows the script got past the call, so a browser without fetchLater fails the test.
  "a deferred fetch": `fetchLater("/api/w", { method: "POST", body: "x" }); history.pushState({}, "", "/done");`,
  "a deferred fetch on the way out": `fetchLater("/api/w", { method: "POST", body: "x" }); location.href = "/done";`,
  "a frame's deferred fetch": `frame.fetchLater("/api/w", { method: "POST", body: "x" }); document.querySelector("iframe").remove(); history.pushState({}, "", "/done");`,
  "a ping clicked while leaving": `addEventListener("pagehide", () => {
      const a = document.createElement("a"); a.href = "#x"; a.ping = "/api/w"; document.body.append(a); a.click();
    }); location.href = "/done";`,
  "a frame's beacon and fetch while leaving": `addEventListener("pagehide", () => {
      frame.navigator.sendBeacon("/api/w", "x"); frame.fetch("/api/w", { method: "POST", keepalive: true });
    }); location.href = "/done";`,
  "a Request, an XHR, a ping and two forms": `fetch(new Request("/api/w", { method: "PUT", keepalive: true })).catch(() => {});
    const xhr = new XMLHttpRequest(); xhr.open("DELETE", "/api/w"); xhr.send();
    document.body.insertAdjacentHTML("beforeend", '<a href="#x" ping="/api/w">x</a><form action="/api/w" method="post" target="f1"></form>' +
      '<form action="/api/w" target="f2"><button formmethod="post"></button></form><iframe name="f1"></iframe><iframe name="f2"></iframe>');
    document.querySelector("a").click(); document.forms[0].submit(); document.forms[1].requestSubmit(document.forms[1].elements[0]);
    history.pushState({}, "", "/done");`,
};
/** Writes on every tick from the click until the document is gone, so some fall in the gap where the next page commits. */
const WRITE_ACROSS_COMMIT = `setInterval(() => {
    navigator.sendBeacon("/api/w", "x"); frame.navigator.sendBeacon("/api/w", "x");
    fetch("/api/w", { method: "POST", body: "x" }).catch(() => {}); fetch("/api/w", { method: "POST", body: "x", keepalive: true }).catch(() => {});
  }, 1); location.href = "/done";`;
/** A page whose sandboxed frame writes to a socket, itself or from a worker, once "Go" adds the frame or tells it to. */
function sandboxPage(way: string, host: string): string {
  const socket = `const s = new WebSocket("ws://${host}/sandboxed"); s.onopen = () => s.send("from a sandbox");`;
  const worker = `const w = new Worker(URL.createObjectURL(new Blob([${JSON.stringify(`onmessage = () => { ${socket} };`)}]))); onmessage = () => w.postMessage(1);`;
  const script = way === "present worker" ? worker : way === "added socket" ? socket : `const s = new WebSocket("ws://${host}/live"); onmessage = () => s.send("from a sandbox");`;
  const frame = `<iframe sandbox="allow-scripts" srcdoc="${`<script>${script}</script>`.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"></iframe>`;
  const act = way === "added socket" ? `document.body.insertAdjacentHTML("beforeend", ${JSON.stringify(frame).replaceAll("</", "<\\/")});` : `frames[0].postMessage(1, "*");`;
  return `<html><body>${way === "added socket" ? "" : frame}<button type="button">Go</button><script>document.querySelector("button").onclick = () => { ${act} };</script></body></html>`;
}
const writer = (script: string): string => `<html><body><iframe srcdoc="<p>x</p>"></iframe><button type="button">Go</button><script>
  document.querySelector("button").onclick = () => { const frame = document.querySelector("iframe").contentWindow; ${script} };</script></body></html>`;

/** The headless shell calls itself HeadlessChrome over the protocol; full Chrome does not, headless or not. */
async function isFullChrome(): Promise<boolean> {
  const browser = await chromium.launch({ executablePath: process.env.COVERGEN_BROWSER_PATH?.trim() || undefined });
  const { product } = await (await browser.newBrowserCDPSession()).send("Browser.getVersion");
  await browser.close();
  return !product.startsWith("Headless");
}
const fullChrome = hasBrowser && (await isFullChrome());

describe.skipIf(!hasBrowser)("clicking in a real browser", () => {
  const seen: string[] = [];
  const sockets = new Set<Duplex>();
  let app: Server;
  let origin = "";
  let reader: PageReader & { click: NonNullable<PageReader["click"]> };
  const button = (name: string): Control => ({ role: "button", name });
  const writes = () => seen.filter((line) => !/^(GET|HEAD) /.test(line) && line !== "WS /live" && line !== "MSG loaded");

  beforeAll(async () => {
    app = createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://localhost").pathname;
      seen.push(`${req.method} ${req.url}`);
      const redirect = { "/bounce": "/logout", "/hop": "/linked", "/away": `http://localhost:${(app.address() as AddressInfo).port}/elsewhere` }[path];
      if (redirect) return void res.writeHead(302, { location: redirect }).end();
      if (path.endsWith(".js")) {
        res.writeHead(200, { "content-type": "text/javascript" });
        const write = `const s = new WebSocket("ws://" + location.host + "/worker-socket"); s.onopen = () => s.send("from a worker"); fetch("/api/worker", { method: "POST" });`;
        return void res.end(path === "/shared.js" ? `onconnect = (e) => { e.ports[0].onmessage = () => { ${write} }; };` : `onmessage = () => { ${write} };`);
      }
      if (path.startsWith("/sandbox/")) {
        return void res.writeHead(200, { "content-type": "text/html" }).end(sandboxPage(decodeURIComponent(path.slice(9)), req.headers.host ?? ""));
      }
      const way = path === "/across" ? WRITE_ACROSS_COMMIT : WAYS_TO_WRITE[decodeURIComponent(path.slice(1))];
      if (way) return void res.writeHead(200, { "content-type": "text/html" }).end(writer(way));
      // Slow enough that the page being left is still writing when this one commits.
      if (path === "/done") return void setTimeout(() => res.writeHead(200, { "content-type": "text/html" }).end("Done"), 20);
      const body = CLICK_APP[path];
      res.writeHead(body ? 200 : 404, { "content-type": "text/html" });
      res.end(body ?? "<html><title>Not found</title></html>");
    });
    // The smallest WebSocket server that can say what it was sent: one masked text frame per message.
    app.on("upgrade", (req, socket) => {
      seen.push(`WS ${req.url}`);
      sockets.add(socket);
      const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      socket.on("error", () => undefined);
      socket.on("data", (frame: Buffer) => {
        if (((frame[0] ?? 0) & 15) !== 1) return;
        const mask = frame.subarray(2, 6);
        const text = frame.subarray(6, 6 + ((frame[1] ?? 0) & 127)).map((byte, i) => byte ^ (mask[i % 4] ?? 0));
        seen.push(`MSG ${Buffer.from(text).toString("utf8")}`);
      });
    });
    await new Promise<void>((done) => app.listen(0, "127.0.0.1", done));
    origin = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
    reader = (await openBrowserReader({ timeoutMs: 10_000, scope: { baseUrl: `${origin}/`, ignore: IGNORE } })) as typeof reader;
  });
  afterAll(async () => {
    await reader.close();
    app.closeAllConnections();
    // An upgraded connection is no longer the server's to close.
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((done) => app.close(() => done()));
  });

  it("has no click without a scope to hold the clicks to", async () => {
    const plain = await openBrowserReader();
    await plain.close();
    expect(plain.click).toBeUndefined();
  }, 60_000);

  it("finds the pages behind a tab, a button and a two-click menu item, and not one a link reaches", async () => {
    const { pages, clicks } = await crawlSite(reader, { baseUrl: `${origin}/`, maxPages: 20, ignore: IGNORE, maxClicks: 10 });
    const found = Object.fromEntries(pages.filter((p) => p.via).map((p) => [new URL(p.url).pathname, p.via]));
    expect(found).toEqual({
      "/reports": { from: "/", clicks: [{ role: "tab", name: "Reports" }], direct: false, blocked: 0 },
      "/team": { from: "/", clicks: [button("Team")], direct: false, blocked: 0 },
      "/exports": { from: "/", clicks: [button("Menu"), { role: "menuitem", name: "Exports" }], direct: false, blocked: 0 },
    });
    expect(pages.map((p) => new URL(p.url).pathname)).toContain("/linked");
    expect((clicks as ClickStats).found).toBe(3);
  }, 120_000);

  it("lets no write out of a harmless-looking button: POST, beacon, open socket, new socket, frame or worker", async () => {
    seen.length = 0;
    const result = await reader.click(`${origin}/writes`, [button("Share board")]);
    // The page loaded as it normally does, its own socket message included.
    expect(seen).toEqual(expect.arrayContaining(["WS /live", "MSG loaded"]));
    expect(writes()).toEqual([]);
    expect(seen).not.toContain("GET /worker.js");
    expect(result.page?.url).toBe(`${origin}/writes`);
    expect(result.blocked).toBe(5);
  }, 60_000);

  it("lets nothing out while the page is being left, nor from the page it opens", async () => {
    seen.length = 0;
    const result = await reader.click(`${origin}/writes`, [button("Leave board")]);
    expect(result.page?.url).toBe(`${origin}/next`);
    expect(writes()).toEqual([]);
  }, 60_000);

  it.each(Object.keys(WAYS_TO_WRITE))("lets no write out by %s", async (way) => {
    seen.length = 0;
    const result = await reader.click(`${origin}/${encodeURIComponent(way)}`, [button("Go")]);
    expect(result.page?.url).toBe(`${origin}/done`);
    expect(writes()).toEqual([]);
    // Two forms, a ping, an XHR and a fetch: each is counted, once.
    if (way.startsWith("a Request")) expect(result.blocked).toBe(5);
  }, 60_000);

  // Only full Chrome gives a sandboxed frame a process of its own, where its script beat the guard.
  it.skipIf(!fullChrome)(`holds the sockets and workers of a sandboxed frame${fullChrome ? "" : " (skipped: needs full Chrome, and this is the headless shell; set COVERGEN_BROWSER_PATH to one)"}`, async () => {
    for (const way of ["added socket", "present socket", "present worker"]) {
      for (let i = 0; i < 3; i += 1) {
        seen.length = 0;
        const result = await reader.click(`${origin}/sandbox/${encodeURIComponent(way)}`, [button("Go")]);
        expect(result, way).toMatchObject(way === "present worker" ? { unguarded: true, blocked: 0 } : { blocked: 1 });
        await new Promise((done) => setTimeout(done, 50));
        expect(seen.filter((line) => line.startsWith("MSG")), way).toEqual([]);
      }
    }
  }, 60_000);

  it("gives up on a click whose script never returns", async () => {
    const hasty = await openBrowserReader({ timeoutMs: 3_000, scope: { baseUrl: `${origin}/`, ignore: IGNORE } });
    try {
      const started = performance.now();
      expect(await hasty.click?.(`${origin}/forever`, [button("Go")])).toEqual({ blocked: 0, sent: [0] });
      expect(performance.now() - started).toBeLessThan(15_000);
    } finally {
      await hasty.close();
    }
  }, 40_000);

  it("lets no write out as the next page commits, over and over", async () => {
    seen.length = 0;
    for (let i = 0; i < 12; i += 1) {
      const result = await reader.click(`${origin}/across`, [button("Go")]);
      expect(result.page?.url).toBe(`${origin}/done`);
      expect(result.blocked).toBeGreaterThan(4);
    }
    expect(writes()).toEqual([]);
  }, 120_000);

  it("does not follow a click to an ignored route or off the origin, straight or through a redirect", async () => {
    for (const [name, asked] of [["Exit", undefined], ["Bounce", "GET /bounce"], ["Away", "GET /away"], ["Partner", undefined]] as const) {
      seen.length = 0;
      const result = await reader.click(`${origin}/doors`, [button(name)]);
      expect(result.page?.url, name).toBe(`${origin}/doors`);
      expect(result.blocked, name).toBe(1);
      expect(seen.filter((l) => l !== "GET /doors" && l !== "GET /favicon.ico"), name).toEqual(asked ? [asked] : []);
    }
    // A redirect that stays inside is followed.
    expect((await reader.click(`${origin}/doors`, [button("Hop")])).page?.url).toBe(`${origin}/linked`);
  }, 120_000);

  it("does not click a control a form owns, a disabled one, or one of two with the same name", async () => {
    seen.length = 0;
    for (const name of ["Apply", "Owned", "Off", "Twin"]) {
      expect((await reader.click(`${origin}/doors`, [button(name)])).page, name).toBeUndefined();
    }
    const { clicks } = await crawlSite(reader, { baseUrl: `${origin}/doors`, maxPages: 5, ignore: IGNORE, maxClicks: 20 });
    // Exit, Bounce, Hop, Away, Partner, Owned and Off were tried; Log out, Apply and the twins never were.
    expect((clicks as ClickStats).tried).toBe(7);
    expect((clicks as ClickStats).skippedMutating).toBe(2);
    expect(seen.filter((l) => l.includes("/clicked"))).toEqual([]);
  }, 180_000);

  it("forgets what one click stored before the next", async () => {
    for (let i = 0; i < 2; i += 1) {
      expect((await reader.click(`${origin}/memory`, [button("Remember")])).page?.url).toBe(`${origin}/fresh`);
    }
  }, 60_000);

  it("does not click on a page that has opened a worker, whose sockets nothing here can see", async () => {
    for (const path of ["/worker", "/shared"]) {
      seen.length = 0;
      expect(await reader.click(origin + path, [button("Go")]), path).toEqual({ blocked: 0, sent: [], unguarded: true });
      expect(writes(), path).toEqual([]);
    }
  }, 120_000);

  it("does not take a click that never landed as proof that a control sends nothing", async () => {
    // Account writes on /bar, and is not clicked on a page with a worker nor under a cover that outlasts the click.
    const tried: [string, ClickResult][] = [];
    const watched: PageReader = {
      ...reader,
      async click(url, controls) {
        const result = await reader.click(url, controls);
        tried.push([`${new URL(url).pathname} ${controls.map((c) => c.name).join(" > ")}`, result]);
        return result;
      },
    };
    const { pages } = await crawlSite(watched, { baseUrl: `${origin}/bar`, maxPages: 20, ignore: IGNORE, maxClicks: 4 });
    expect(tried).toEqual([
      ["/bar Account", expect.objectContaining({ sent: [2] })],
      ["/bar Filter", expect.objectContaining({ sent: [0] })],
      ["/bar-worker Account", { blocked: 0, sent: [], unguarded: true }],
      ["/bar-covered Account", { blocked: 0, sent: [] }],
    ]);
    expect(pages.map((p) => [new URL(p.url).pathname, p.elements.find((e) => e.name === "Account")?.sent])).toEqual([
      ["/bar", 2],
      ["/bar-worker", 2],
      ["/bar-covered", 2],
    ]);
  }, 120_000);

  it("counts click by click what was stopped", async () => {
    const result = await reader.click(`${origin}/bar`, [button("Account"), button("Filter")]);
    expect(result).toMatchObject({ blocked: 2, sent: [2, 0] });
    // A request stopped while a click is being tried is that click's, whether or not it lands.
    expect(await reader.click(`${origin}/bar-noisy`, [button("Account")])).toEqual({ blocked: 1, sent: [1] });
  }, 60_000);

  it("runs no service worker, whose requests the guard would not see", async () => {
    seen.length = 0;
    expect((await reader.click(`${origin}/service`, [button("Go")])).page?.url).toBe(`${origin}/service`);
    expect(writes()).toEqual([]);
  }, 60_000);
});
