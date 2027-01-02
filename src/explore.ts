/**
 * Explore mode: the flow model, the read-only crawl, the ranking, and the
 * uncovered-flow report. Design and rationale in docs/explore-mode.md.
 *
 * There is no lcov here. The unit of coverage is a flow: a route plus the
 * interactive elements on it, covered when an existing end to end spec navigates
 * to the route and names its elements. Everything here is pure apart from the
 * crawl, which drives a PageReader it never constructs, so the whole model is
 * testable against a fixture site with no browser.
 */

import { DESTRUCTIVE, INTERACTIVE } from "./explore-html.js";
import { targetKey } from "./explore-specs.js";
import type { ExploreOptions } from "./types.js";

/** One interactive element, as a Playwright spec would address it. */
export interface FlowElement {
  /** ARIA role: link, button, textbox, checkbox, combobox. */
  role: string;
  /** Accessible name, trimmed and collapsed. Empty when the page gave none. */
  name: string;
  /** True when using it writes: a control inside a form, or a destructive name. */
  mutating: boolean;
  /**
   * Requests the click guard stopped when the crawl clicked this control, here or,
   * when it was not clicked here, on another page. It makes the control `mutating`.
   */
  sent?: number;
  /** The one or two clicks on the page that show this element, in order. Absent when it is there from the start. */
  behind?: Control[];
  /** True when the page holds the element, it is not visible, and no click the crawl made showed it. Set only when it clicks. */
  hidden?: true;
}

/** An element with whether it was on screen when the page was read. */
export interface ListedElement extends FlowElement {
  visible: boolean;
  /** The name the HTML parser gave it, when the accessibility tree has another. */
  parsedName?: string;
  /** What using it does, as far as the page says: its handler, and the form it submits. Compared, never shown. */
  acts?: string;
}

/** A control addressed by role and exact name, which is how a click finds it again. */
export interface Control {
  role: string;
  name: string;
}

/** How a click reached a page no link reaches. */
export interface ClickRoute {
  /** The route the clicks start on, one that opens by its address, in the case that address has. */
  from: string;
  /** The one or two controls clicked, in order. */
  clicks: Control[];
  /** True when opening the page's own address works too. */
  direct: boolean;
  /** What the guard stopped while these clicks were made. A spec that makes them runs with no guard. */
  blocked: number;
}

/** One thing that went wrong in a page while it was read, cleaned for the report. Built in explore-errors.ts. */
export interface PageError {
  text: string;
  /** How many times it happened. */
  count: number;
}

/** What a reader returns for one page: its shape, never its body. */
export interface PageSnapshot {
  /** Absolute URL after redirects. */
  url: string;
  title: string;
  /** Absolute hrefs found on the page, in document order and unfiltered. */
  links: string[];
  elements: FlowElement[];
  /** True when the crawl first reached this page from explore.seed_routes or the sitemap. */
  seeded?: boolean;
  /** HTTP status of the page, when the reader opened it by its address. */
  status?: number;
  /** What went wrong while the page loaded. Absent when nothing watched: a static reader, or a page only clicks open. */
  errors?: PageError[];
  /** The interactive controls in the accessibility tree, so a closed menu's items are not here. */
  visible?: Control[];
  /** The elements again, each paired with the accessibility tree by name, for the click pass. */
  listed?: ListedElement[];
  /** Set when only clicks reached this page. */
  via?: ClickRoute;
}

/** What one click attempt came to. */
export interface ClickResult {
  /** The page after the last click. Absent when a click could not be made. */
  page?: PageSnapshot;
  /** The page just before the last click. Absent when that click was not reached. */
  before?: PageSnapshot;
  /** Requests, sockets and socket messages the guard stopped. */
  blocked: number;
  /**
   * The same count click by click, in order. A click that did not land has no
   * entry, unless something was stopped while it was tried.
   */
  sent: number[];
  /** True when the page had opened a channel the guard cannot see into, so nothing was clicked. */
  unguarded?: boolean;
}

/** Reads pages read-only. One implementation per backend, browser or static. */
export interface PageReader {
  read(url: string): Promise<PageSnapshot>;
  /** Open the page fresh, click one or two controls with writes blocked, and read what is there. */
  click?(url: string, clicks: readonly Control[]): Promise<ClickResult>;
  close(): Promise<void>;
}

/** A route plus its elements, ranked, with the specs that already exercise it. */
export interface Flow {
  /** Normalized pathname, record segments collapsed to :id. */
  route: string;
  url: string;
  title: string;
  elements: FlowElement[];
  value: number;
  /** Which ranking weights fired, so the order can be argued with. */
  reasons: string[];
  /** Spec files whose page.goto reaches this route. */
  coveredBy: string[];
  /** Elements no spec addresses by role and name. */
  uncovered: FlowElement[];
  /** The uncovered elements generation may use: none that stay hidden, and no writes, nor clicks that write to get there, unless `writable`. */
  targets: FlowElement[];
  covered: boolean;
  /** True when explore.allow_mutations covers this route. */
  writable: boolean;
  /** Set when only clicks reached this page. */
  via?: ClickRoute;
  /** What went wrong while the page loaded. For the report alone: no rank, target or prompt uses it. */
  errors?: PageError[];
}

const MONEY = /\b(checkout|billing|payment|pay|invoice|subscription|subscribe|order|cart|refund)\b/;
const AUTH = /\b(login|signin|sign-in|signup|sign-up|register|password|session|auth|verify|mfa|2fa|token|api-key)\b/;

/**
 * Collapse a URL to a route. Query, hash and the trailing slash go, and a segment
 * that identifies one record (digits, a uuid, a long id) becomes :id, so
 * /items/1 and /items/2 are one flow rather than two entries of the same form.
 */
export function normalizeRoute(url: string, base: string): string {
  const segments = new URL(url, base).pathname.split("/").filter((s) => s.length > 0);
  const collapsed = segments.map((s) => {
    const decoded = decodeURIComponent(s);
    if (/^\d+$/.test(decoded)) return ":id";
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(decoded)) return ":id";
    if (/^[0-9a-z]{16,}$/i.test(decoded) && /\d/.test(decoded)) return ":id";
    return decoded.toLowerCase();
  });
  return collapsed.length === 0 ? "/" : `/${collapsed.join("/")}`;
}

/**
 * Match a route against one pattern. `*` stops at a separator, `**` crosses them,
 * everything else is literal. Deliberately small: these patterns are written by
 * the owner about their own routes, not discovered.
 */
export function matchRoute(route: string, pattern: string): boolean {
  const escaped = pattern.replaceAll(/[.+^${}()|[\]\\]/g, "\\$&");
  const body = escaped.split("**").map((part) => part.replaceAll("*", "[^/]*")).join(".*");
  return new RegExp(`^${body}$`).test(route);
}

/** True when the URL is on the base origin, over http, and not ignored. */
export function inScope(url: string, base: string, ignore: readonly string[]): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url, base);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (parsed.origin !== new URL(base).origin) return false;
  return !ignore.some((pattern) => matchRoute(normalizeRoute(parsed.href, base), pattern));
}

/**
 * Breadth first from the base URL, one page per route, by links alone: the reader
 * navigates and reads, it never clicks, fills or submits (crawlSite adds clicks). A route already
 * seen is not read again, so a list of a thousand items costs one page. Stops at
 * `maxPages`, which is the only thing between a crawl and a whole site.
 *
 * `seeds` (seed routes, sitemap entries) queue right after the base URL, for the
 * routes a client-side router reaches without a link; they pass the same scope
 * and ignore checks and the same ceiling. `verify` sees the first page before
 * anything else is read, and stops the crawl by throwing.
 */
export async function crawl(reader: PageReader, opts: CrawlOptions): Promise<PageSnapshot[]> {
  const links = linkCrawl(reader, opts);
  await links.drain();
  return links.pages;
}

export interface CrawlOptions {
  baseUrl: string;
  maxPages: number;
  ignore: readonly string[];
  seeds?: readonly string[];
  verify?: (first: PageSnapshot) => void;
}

/** The link crawl's state, so the click pass can add a page and follow its links under the same rules. */
function linkCrawl(reader: PageReader, opts: CrawlOptions) {
  const seen = new Set<string>();
  const queue: { url: string; seeded: boolean }[] = [{ url: opts.baseUrl, seeded: false }];
  for (const seed of opts.seeds ?? []) {
    try {
      queue.push({ url: new URL(seed, opts.baseUrl).href, seeded: true });
    } catch {
      // A malformed seed is not a route.
    }
  }
  const pages: PageSnapshot[] = [];
  const enqueue = (snapshot: PageSnapshot): void => {
    for (const link of snapshot.links) {
      if (!inScope(link, opts.baseUrl, opts.ignore)) continue;
      if (seen.has(normalizeRoute(link, opts.baseUrl))) continue;
      queue.push({ url: new URL(link, opts.baseUrl).href, seeded: false });
    }
  };
  const drain = async (): Promise<void> => {
    while (queue.length > 0 && pages.length < opts.maxPages) {
      const next = queue.shift() as { url: string; seeded: boolean };
      if (!inScope(next.url, opts.baseUrl, opts.ignore)) continue;
      const route = normalizeRoute(next.url, opts.baseUrl);
      if (seen.has(route)) continue;
      seen.add(route);
      const snapshot = await reader.read(next.url);
      pages.push(next.seeded ? { ...snapshot, seeded: true } : snapshot);
      if (pages.length === 1) opts.verify?.(snapshot);
      enqueue(snapshot);
    }
  };
  return { seen, pages, enqueue, drain };
}

/** What the click pass did, for the report's summary line. */
export interface ClickStats {
  tried: number;
  found: number;
  blocked: number;
  /** Distinct controls, by role and name, left alone because using them writes. */
  skippedMutating: number;
  /** Pages nothing was clicked on, because they had opened a channel the guard cannot see into. */
  unguarded: number;
  /** Controls a click showed, or showed more of, under a role and name already on the page. */
  sameName: number;
}

/** What `explore.max_clicks` came to: absent when it is 0, "untried" when the reader cannot click. */
export type ClickOutcome = ClickStats | "untried" | undefined;

const CLICKABLE = new Set(["button", "tab", "menuitem"]);
const MAX_CLICKS_TO_A_PAGE = 2;
const controlKey = (c: Control): string => `${c.role} ${c.name}`;

/**
 * The visible controls of a page, split into those a click may use and those
 * that write. The parser's `mutating` flag is not enough by itself: the names
 * are corrected from the accessibility tree afterwards, so a control can carry a
 * destructive name with a harmless flag, and one whose name also belongs to a
 * mutating control cannot be told apart from it.
 */
function clickableControls(page: PageSnapshot): { allowed: Control[]; mutating: Control[] } {
  const visible = (page.visible ?? []).filter((c) => CLICKABLE.has(c.role) && c.name.length > 0);
  const count = new Map<string, number>();
  for (const c of visible) count.set(controlKey(c), (count.get(controlKey(c)) ?? 0) + 1);
  const writes = new Set(page.elements.filter((e) => e.mutating).map(controlKey));
  const isMutating = (c: Control): boolean => writes.has(controlKey(c)) || DESTRUCTIVE.test(c.name);
  return {
    allowed: visible.filter((c) => count.get(controlKey(c)) === 1 && !isMutating(c)),
    mutating: visible.filter(isMutating),
  };
}

/** One click still to try: the page it starts from, the clicks that lead there, and the last one to make. */
interface Attempt {
  /** Index of the page the last click is made on, which is the crawl order. */
  page: number;
  url: string;
  from: string;
  clicks: Control[];
  last: Control;
}

/** What one click that landed made the guard stop, 0 included. */
interface Clicked {
  page: PageSnapshot;
  control: Control;
  sent: number;
}

/** What the clicks tried on one page showed that was not there before, by role and name. */
interface Shown {
  elements: Map<string, ListedElement & { behind: Control[] }>;
  /** Names a click put on the page a second time. */
  sameName: Set<string>;
  /** Names already there that a control that writes, or may, came to have too, or instead. */
  writes: Set<string>;
}

// Case is ignored, as getByRole ignores it: two names that differ only there cannot be told apart by a spec.
const nameKey = (c: Control): string => targetKey(c.role, c.name);

/** The path as the site spells it. A click that moves from one record to the next keeps the route and shows another page. */
const pathOf = (url: string): string => new URL(url).pathname.replace(/\/+$/, "");

/** Note the controls one attempt put on `page`, which `behind` are the clicks of. It reads what the attempt returned and clicks nothing. */
function noteShown(shown: Shown, page: PageSnapshot, { before, page: after }: ClickResult, behind: Control[]): void {
  if (!page.listed || !after?.listed) return;
  const samePage = pathOf(after.url) === pathOf(page.url);
  const onScreen = (snapshot: PageSnapshot | undefined, key: string): ListedElement[] => (snapshot?.listed ?? []).filter((e) => e.visible && nameKey(e) === key);
  for (const key of new Set(after.listed.filter((e) => e.visible).map(nameKey))) {
    const now = onScreen(after, key);
    const had = Math.max(onScreen(page, key).length, onScreen(before, key).length);
    const mutating = now.some((e) => e.mutating);
    const listed = [...onScreen(page, key), ...(shown.elements.has(key) ? [shown.elements.get(key) as ListedElement] : [])];
    // No more of them, and still not the same control: a click can put a submit button in the
    // place of a plain one, or give the one there another handler, which nothing has tried.
    const does = onScreen(before, key).map((e) => e.acts);
    const changed = does.length > 0 && now.some((e) => e.acts !== undefined && !does.includes(e.acts));
    if (now.length <= had || !samePage) {
      if (listed.length === 0 || listed.some((e) => e.mutating) || !(mutating || changed)) continue;
      shown.sameName.add(key);
      shown.writes.add(key);
      continue;
    }
    if (had > 0 || now.length > 1) {
      shown.sameName.add(key);
      if (mutating) shown.writes.add(key);
    }
    if (had > 0) continue;
    const known = shown.elements.get(key);
    // The clicks are tried shortest first, so the first way in is the one to keep.
    if (known) known.mutating ||= mutating;
    else shown.elements.set(key, { ...(now[0] as ListedElement), mutating, behind });
  }
}

/** The elements of a page the crawl clicked on: what is on screen, what a click shows and how, and what stays hidden. */
function elementsWithShown(page: PageSnapshot, shown: Shown | undefined): FlowElement[] {
  if (!page.listed) return page.elements;
  const left = new Map(shown?.elements);
  const named = new Set([...page.listed.filter((e) => e.visible).map(nameKey), ...left.keys()]);
  const elements: FlowElement[] = page.listed.flatMap(({ visible, parsedName: _, acts: __, ...element }) => {
    if (visible) return element;
    const found = [...left].find(([key, s]) => key === nameKey(element) || (s.role === element.role && s.parsedName === element.name));
    // Shown under a name that is taken, so it is counted and not listed. If it writes, `writes` has it.
    if (!found) return shown?.sameName.has(nameKey(element)) && named.has(nameKey(element)) ? [] : { ...element, hidden: true };
    const [key, { name, mutating, behind }] = found;
    left.delete(key);
    return { ...element, name, mutating: mutating || element.mutating, behind };
  });
  for (const { role, name, mutating, behind } of left.values()) if (INTERACTIVE.has(role)) elements.push({ role, name, mutating, behind });
  // A spec finds an element by role and name, so it may press the one that writes when it means its namesake.
  const writes = new Set([...(shown?.writes ?? []), ...elements.filter((e) => e.mutating).map(nameKey)]);
  return elements.map((e) => (writes.has(nameKey(e)) ? { ...e, mutating: true } : e));
}

/**
 * The pages with what the clicks showed on them, and every control the crawl saw
 * write marked as one. A control of the same role and name on a page where it was
 * not clicked is taken to do the same, as a header button does.
 */
function withClicks(pages: readonly PageSnapshot[], clicked: readonly Clicked[], shown: ReadonlyMap<PageSnapshot, Shown>): PageSnapshot[] {
  const writers = clicked.filter((c) => c.sent > 0);
  return pages.map((page) => {
    const here = clicked.filter((c) => c.page === page);
    const sentBy = (e: Control): number => {
      const own = here.filter((c) => controlKey(c.control) === controlKey(e));
      return Math.max(0, ...(own.length > 0 ? own : writers.filter((c) => controlKey(c.control) === controlKey(e))).map((c) => c.sent));
    };
    const known = elementsWithShown(page, shown.get(page));
    const listed = new Set(known.map(controlKey));
    const revealed = here.filter((c) => c.sent > 0 && !listed.has(controlKey(c.control))).map((c) => ({ ...c.control, mutating: true }));
    const elements = [...known, ...revealed].map((e) => (sentBy(e) > 0 ? { ...e, mutating: true, sent: sentBy(e) } : e));
    return { ...page, elements };
  });
}

/**
 * The link crawl, then, with `maxClicks` above 0, a bounded pass over the
 * harmless controls of the pages it found, for the routes a client-side router
 * opens from a click. A page found that way joins the crawl: its links are
 * followed and its controls tried, under the same `maxPages`.
 */
export async function crawlSite(
  reader: PageReader,
  opts: CrawlOptions & { maxClicks: number },
): Promise<{ pages: PageSnapshot[]; clicks: ClickOutcome }> {
  const { seen, pages, enqueue, drain } = linkCrawl(reader, opts);
  await drain();
  if (opts.maxClicks <= 0) return { pages, clicks: undefined };
  if (!reader.click) return { pages, clicks: "untried" };

  const routeOf = (url: string): string => normalizeRoute(url, opts.baseUrl);
  const stats: ClickStats = { tried: 0, found: 0, blocked: 0, skippedMutating: 0, unguarded: 0, sameName: 0 };
  const skipped = new Set<string>();
  const tried = new Set<string>();
  const clicked: Clicked[] = [];
  const shown = new Map<PageSnapshot, Shown>();
  let pending: Attempt[] = [];
  const add = (controls: Control[], at: Omit<Attempt, "last">): void => {
    if (at.clicks.length >= MAX_CLICKS_TO_A_PAGE) return;
    pending.push(...controls.map((last) => ({ ...at, last })));
    pending.sort((a, b) => a.page - b.page);
  };
  const addPage = (index: number, start: { url: string; from: string; clicks: Control[] }): void => {
    const { allowed, mutating } = clickableControls(pages[index] as PageSnapshot);
    for (const c of mutating) skipped.add(controlKey(c));
    add(allowed, { page: index, ...start });
  };
  const addFrom = (index: number): void => {
    for (const [i, page] of pages.entries()) {
      if (i >= index) addPage(i, { url: page.url, from: addressOf(routeOf(page.url), page.url), clicks: [] });
    }
  };
  addFrom(0);

  while (stats.tried < opts.maxClicks && pages.length < opts.maxPages && pending.length > 0) {
    // A control on every page, like a header button, comes back only when nothing new is left.
    const next = pending.find((a) => !tried.has(controlKey(a.last))) ?? (pending[0] as Attempt);
    pending = pending.filter((a) => a !== next);
    tried.add(controlKey(next.last));
    stats.tried += 1;
    const clicks = [...next.clicks, next.last];
    const result = await reader.click(next.url, clicks);
    stats.blocked += result.blocked;
    const start = pages.find((p) => p.url === next.url);
    for (const [i, control] of clicks.entries()) {
      const page = i === clicks.length - 1 ? pages[next.page] : start;
      const sent = result.sent[i];
      // No page read means the attempt was cut short, by a script that never returned for one, so a zero proves nothing.
      const known = sent !== undefined && (sent > 0 || result.page !== undefined);
      if (page && known) clicked.push({ page, control, sent });
    }
    if (result.unguarded) {
      stats.unguarded += 1;
      pending = pending.filter((a) => a.url !== next.url);
      continue;
    }
    const after = result.page;
    if (!after || !inScope(after.url, opts.baseUrl, opts.ignore)) continue;
    const route = routeOf(after.url);
    const before = pages[next.page] as PageSnapshot;
    if (route === routeOf(before.url)) {
      const on: Shown = shown.get(before) ?? { elements: new Map(), sameName: new Set(), writes: new Set() };
      shown.set(before, on);
      // The first clicks of a page that does not open by its address only lead to it.
      noteShown(on, before, result, clicks.slice(before.via && !before.via.direct ? before.via.clicks.length : 0));
      const known = new Set((before.visible ?? []).map(controlKey));
      const { allowed, mutating } = clickableControls(after);
      for (const c of mutating) skipped.add(controlKey(c));
      add(allowed.filter((c) => !known.has(controlKey(c))), { page: next.page, url: next.url, from: next.from, clicks });
      continue;
    }
    if (seen.has(route) || pages.some((p) => routeOf(p.url) === route)) continue;

    seen.add(route);
    stats.found += 1;
    // Opened normally when it can be: that read was not limited by the guard.
    const opened = await reader.read(after.url).catch(() => undefined);
    const direct = opened?.status !== undefined && opened.status < 400 && routeOf(opened.url) === route ? opened : undefined;
    const page: PageSnapshot = { ...(direct ?? after), via: { from: next.from, clicks, direct: direct !== undefined, blocked: result.blocked } };
    const index = pages.push(page) - 1;
    addPage(index, direct ? { url: page.url, from: addressOf(route, page.url), clicks: [] } : { url: next.url, from: next.from, clicks });
    enqueue(page);
    await drain();
    addFrom(index + 1);
  }
  for (const { sameName } of shown.values()) stats.sameName += sameName.size;
  return { pages: withClicks(pages, clicked, shown), clicks: { ...stats, skippedMutating: skipped.size } };
}

/**
 * The in-scope `<loc>` entries of a sitemap, once per route: off-origin and
 * ignored entries go, as does a second URL for a route already listed.
 */
export function parseSitemap(xml: string, base: string, ignore: readonly string[] = []): string[] {
  const routes = new Set<string>();
  const out: string[] = [];
  for (const match of xml.matchAll(/<loc>\s*([\s\S]*?)\s*<\/loc>/gi)) {
    const loc = (match[1] ?? "").replaceAll("&amp;", "&");
    if (!inScope(loc, base, ignore)) continue;
    const route = normalizeRoute(loc, base);
    if (routes.has(route)) continue;
    routes.add(route);
    out.push(new URL(loc, base).href);
  }
  return out;
}

/**
 * Fetch /sitemap.xml from the base origin with plain fetch: no browser, no
 * cookies, no session. A missing or unreadable sitemap seeds nothing.
 */
export async function fetchSitemap(base: string, ignore: readonly string[], fetchImpl: typeof fetch = fetch): Promise<string[]> {
  try {
    const response = await fetchImpl(new URL("/sitemap.xml", base).href, { redirect: "follow" });
    return response.ok ? parseSitemap(await response.text(), base, ignore) : [];
  } catch {
    return [];
  }
}

/** How the crawl knew it was logged in: a configured marker, the redirect heuristic, or not at all. */
export type SessionMode = "checked" | "heuristic" | "none";

export function sessionMode(loggedIn: { role: string; name: string } | undefined, hasSession: boolean): SessionMode {
  if (loggedIn) return "checked";
  return hasSession ? "heuristic" : "none";
}

/**
 * Judge the first page. With a `logged_in` marker, the page must show it; with
 * only a storage state, a first page that landed on an auth route other than the
 * base route means the app bounced the crawl to its login page. Returns the
 * failure message, or undefined when the session looks good. The messages name
 * the page, never the session file.
 */
export function sessionFailure(
  first: PageSnapshot,
  opts: { baseUrl: string; loggedIn?: { role: string; name: string }; hasSession: boolean },
): string | undefined {
  const advice = "The saved session is missing or expired; log in again and re-save it.";
  const mode = sessionMode(opts.loggedIn, opts.hasSession);
  if (mode === "checked" && opts.loggedIn) {
    const want = targetKey(opts.loggedIn.role, opts.loggedIn.name);
    if (first.elements.some((e) => targetKey(e.role, e.name) === want)) return undefined;
    return `explore: session check failed: the first page does not show ${opts.loggedIn.role} "${opts.loggedIn.name}". ${advice}`;
  }
  if (mode !== "heuristic") return undefined;
  const landed = normalizeRoute(first.url, opts.baseUrl);
  if (AUTH.test(landed) && landed !== normalizeRoute(opts.baseUrl, opts.baseUrl)) {
    return `explore: session check failed: the first page redirected to ${landed}, which looks like a login page. ${advice}`;
  }
  return undefined;
}

/**
 * Rank a flow by what a regression would cost: entry points, writes, money and
 * auth carry the weight, and the element count only breaks ties, under a square
 * root, so a busy settings page does not outrank checkout on volume alone.
 */
export function rankFlow(route: string, elements: readonly FlowElement[], isEntry: boolean): { value: number; reasons: string[] } {
  const reasons: string[] = [];
  let weight = 1;
  const add = (points: number, reason: string) => {
    weight += points;
    reasons.push(reason);
  };
  if (isEntry) add(2, "entry point");
  if (elements.some((e) => e.mutating)) add(2, "writes");
  if (MONEY.test(route)) add(3, "money");
  if (AUTH.test(route)) add(2, "auth");
  return { value: Math.round(weight * Math.sqrt(1 + elements.length) * 100) / 100, reasons };
}

/** How a spec index answers the two coverage questions. Built in explore-specs.ts. */
export interface SpecCoverage {
  specsForRoute(route: string): string[];
  addressesElement(element: FlowElement): boolean;
}

/** How the crawl reached a page, said beside the ranking reasons. It carries no weight of its own. */
function withArrival(rank: { value: number; reasons: string[] }, page: PageSnapshot): { value: number; reasons: string[] } {
  const arrival = [...(page.seeded ? ["seeded"] : []), ...(page.via ? ["click-only"] : [])];
  return { ...rank, reasons: [...rank.reasons, ...arrival] };
}

/** Crawled pages into ranked flows, with coverage from the specs that exist. */
export function buildFlows(pages: readonly PageSnapshot[], baseUrl: string, specs: SpecCoverage, allowMutations: readonly string[]): Flow[] {
  const entry = normalizeRoute(baseUrl, baseUrl);
  const flows = pages.map((page) => {
    const route = normalizeRoute(page.url, baseUrl);
    const coveredBy = specs.specsForRoute(route);
    const uncovered = page.elements.filter((e) => !specs.addressesElement(e));
    const writable = allowMutations.some((pattern) => matchRoute(route, pattern));
    const writes = new Set(page.elements.filter((e) => e.mutating).map(nameKey));
    // A click that writes writes for a spec too, however harmless what it shows is.
    const harmless = (e: FlowElement): boolean => !e.mutating && !(e.behind ?? []).some((c) => writes.has(nameKey(c)));
    return {
      route,
      url: page.url,
      title: page.title,
      elements: page.elements,
      ...withArrival(rankFlow(route, page.elements, route === entry), page),
      coveredBy,
      uncovered,
      targets: uncovered.filter((e) => !e.hidden && (writable || harmless(e))),
      covered: coveredBy.length > 0 && uncovered.length === 0,
      writable,
      ...(page.via ? { via: page.via } : {}),
      ...(page.errors ? { errors: page.errors } : {}),
    };
  });
  return flows.sort((a, b) => b.value - a.value || a.route.localeCompare(b.route));
}

/** Why a flow cannot be generated against yet, or the empty string when it can. */
export function blockedReason(flow: Flow): string {
  if (flow.covered) return "already covered";
  if (flow.uncovered.length === 0) return "no addressable elements";
  if (flow.uncovered.every((e) => e.hidden)) return "nothing left to test is visible";
  if (flow.targets.length === 0) return "not in explore.allow_mutations";
  // The crawl held these requests back. The gate, and every later run of the spec, would send them.
  if (flow.via && flow.via.blocked > 0 && !flow.writable) return "the clicks that reach it sent requests the crawl blocked, not in explore.allow_mutations";
  return "";
}

/** How clicks reached a page, in words: `button "Menu", then menuitem "Exports" on /`. */
export function clickWords(via: ClickRoute): string {
  return `${controlWords(via.clicks)} on ${via.from}`;
}

/** One or two controls in the order to click them: `button "Menu", then tab "History"`. */
export function controlWords(clicks: readonly Control[]): string {
  return clicks.map((c) => `${c.role} "${c.name}"`).join(", then ");
}

/**
 * The route in the case the address really has, for a spec to open: a route is
 * lowercased and a server may not be. One that collapsed a record id stays a route.
 */
function addressOf(route: string, url: string): string {
  const { pathname } = new URL(url);
  return pathname.toLowerCase() === route ? pathname : route;
}

/** The parts of the address pattern a prompt gives, which the spec scanner reads back as the route. */
export const PATTERN = {
  /** The origin, so the path is read from its start and never inside a query. */
  start: String.raw`^https?:\/\/[^/?#]+`,
  /** What normalizeRoute collapses to `:id`, and nothing else, so `/items/new` is not an item. */
  id: String.raw`(?:\d+|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|(?=[a-z]*\d)[0-9a-z]{16,})`,
  /** A trailing slash, then a query, a hash or the end. */
  end: String.raw`\/?(?:[?#]|$)`,
};

/** A pattern for toHaveURL that fits this route and no other, in any case and with any query. */
function addressPattern(route: string): string {
  const segment = (s: string): string =>
    s === ":id" ? PATTERN.id : encodeURI(s).replaceAll("?", "%3F").replaceAll("#", "%23").replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return `/${PATTERN.start}\\/${route.split("/").filter(Boolean).map(segment).join("\\/")}${PATTERN.end}/i`;
}

/** The steps a spec takes to reach a page by clicking, for the prompt and the repair message. */
export function clickSteps({ route, via }: { route: string; via: ClickRoute }): string {
  const clicks = via.clicks.map((c) => `${c.role} "${c.name}"`).join(", then click ");
  const steps = `page.goto("${via.from}"), click ${clicks}, then expect the page to have a URL matching ${addressPattern(route)} before anything else.`;
  const record = [via.from, ...(via.direct ? [route] : [])].some((r) => r.split("/").includes(":id"));
  return record ? `${steps} Here ":id" stands for one record's id: read it from the page, never write ":id" itself.` : steps;
}

/** How a spec gets to a page no link leads to. */
export function wayIn({ route, url, via }: { route: string; url: string; via: ClickRoute }): string {
  const steps = clickSteps({ route, via });
  return via.direct
    ? `No link leads here. It can be opened by its address, page.goto("${addressOf(route, url)}"), or by clicks: start with ${steps}`
    : `No link leads here and it cannot be opened by its address. Start with ${steps}`;
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

/** One line per page only a click reaches, then what the click pass did. Names and routes only. */
function clickLines(flows: readonly Flow[], clicks: ClickOutcome): string[] {
  if (clicks === undefined) return [];
  if (clicks === "untried") return ["", "clicks: not tried, this reader cannot click"];
  const lines = flows.flatMap(({ route, via }) => {
    if (!via) return [];
    return [`${route}: ${clickWords(via)}${via.direct ? "" : ", cannot be opened directly"}`];
  });
  const writers = new Map<string, { sent: number; routes: string[] }>();
  for (const { route, elements } of flows) {
    for (const { role, name, sent } of elements) {
      if (sent === undefined) continue;
      const key = `${role} "${name}"`;
      const seen = writers.get(key);
      writers.set(key, { sent: Math.max(sent, seen?.sent ?? 0), routes: [...new Set([...(seen?.routes ?? []), route])] });
    }
  }
  for (const [control, { sent, routes }] of writers) lines.push(`${control}: a click sent ${plural(sent, "request")} the crawl blocked, so it counts as a write on ${routes.join(", ")}`);
  for (const { route, elements } of flows) {
    const hidden = elements.filter((e) => e.hidden);
    const more = hidden.length > 4 ? ` and ${hidden.length - 4} more` : "";
    if (hidden.length > 0) lines.push(`${route}: not visible, so not a target: ${hidden.slice(0, 4).map((e) => `${e.role} "${e.name}"`).join(", ")}${more}`);
  }
  const sameName = clicks.sameName > 0 ? `, ${plural(clicks.sameName, "control")} shown under a name already on the page` : "";
  const unguarded = clicks.unguarded > 0 ? `, ${plural(clicks.unguarded, "page")} not clicked because the guard could not cover it` : "";
  lines.push(
    `clicks: ${clicks.tried} tried, ${plural(clicks.found, "page")} found, ${plural(clicks.blocked, "request")} blocked, ${plural(clicks.skippedMutating, "control")} skipped as mutating${sameName}${unguarded}`,
  );
  return ["", ...lines];
}

const MAX_ERRORS_SHOWN = 5;

/** What went wrong in each page as it loaded, and a line that says so when nothing did. Empty when nothing watched. */
function errorLines(flows: readonly Flow[]): string[] {
  const watched = flows.filter((f) => f.errors !== undefined);
  if (watched.length === 0) return [];
  const failing = watched.filter((f) => f.errors?.length);
  const lines = failing.flatMap(({ route, errors = [] }) => [
    ...errors.slice(0, MAX_ERRORS_SHOWN).map((e) => `  ${route}: ${e.text}${e.count > 1 ? ` (${e.count} times)` : ""}`),
    ...(errors.length > MAX_ERRORS_SHOWN ? [`  ${route}: and ${errors.length - MAX_ERRORS_SHOWN} more`] : []),
  ]);
  return ["", `errors while loading: ${failing.length === 0 ? "none on" : `${failing.length} of`} ${plural(watched.length, "page")}`, ...lines];
}

/** The dry-run report: the flow map, covered against uncovered, and what blocks each. */
export function renderReport(
  flows: readonly Flow[],
  opts: { baseUrl: string; pages: number; maxPages: number; session?: SessionMode; clicks?: ClickOutcome },
): string {
  const covered = flows.filter((f) => f.covered).length;
  const lines = [
    `explore ${opts.baseUrl}: ${plural(opts.pages, "route")} crawled (max ${opts.maxPages}), ${covered} covered, ${flows.length - covered} uncovered${opts.session ? `, session: ${opts.session}` : ""}`,
    "",
    ["value".padStart(7), "cov", "route".padEnd(34), "els", "why"].join("  "),
  ];
  for (const flow of flows) {
    const why = [...flow.reasons, blockedReason(flow)].filter((s) => s.length > 0).join(", ");
    const cells = [
      flow.value.toFixed(2).padStart(7),
      (flow.covered ? "yes" : "no").padEnd(3),
      flow.route.slice(0, 34).padEnd(34),
      String(flow.elements.length).padStart(3),
      why,
    ];
    lines.push(cells.join("  "));
  }
  lines.push(...clickLines(flows, opts.clicks), ...errorLines(flows));
  const open = flows.filter((f) => blockedReason(f) === "");
  lines.push("", `${plural(open.length, "flow")} a generation pass would target:`);
  for (const flow of open.slice(0, 10)) {
    const listed = [...flow.targets.filter((e) => !e.behind).slice(0, 4), ...flow.targets.filter((e) => e.behind).slice(0, 4)];
    const missing = listed.map((e) => `${e.role} "${e.name}"${e.behind ? ` behind ${controlWords(e.behind)}` : ""}`).join(", ");
    const seen = flow.coveredBy.length > 0 ? ` (route seen in ${flow.coveredBy.join(", ")})` : "";
    lines.push(`  ${flow.route}${seen}: ${missing}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * The base URL and the storage state path, from the environment variables the
 * config names. A missing session is legal: a site with no login, or a first
 * crawl of the public half. The session value is a path, never a credential, and
 * nothing here reads the file it points at.
 */
export function exploreEnv(options: ExploreOptions, env: NodeJS.ProcessEnv = process.env): { baseUrl: string; storageStatePath?: string } {
  const baseUrl = env[options.baseUrlEnv]?.trim();
  if (!baseUrl) throw new Error(`explore needs a base URL. Set ${options.baseUrlEnv} to the target the owner marked as explorable.`);
  return { baseUrl, storageStatePath: env[options.storageStateEnv]?.trim() || undefined };
}
