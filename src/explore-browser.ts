/**
 * The browser-backed PageReader: a headless Chromium that carries the owner's
 * session and reads pages, touching them only when explore.max_clicks says so.
 *
 * Credentials never appear here. The session arrives as a Playwright storage
 * state file that lives outside the repo, named by an environment variable, and
 * nothing in this process reads its contents. `read` navigates and calls
 * `content()`; it never clicks, fills or submits. The rendered HTML goes through
 * the same parser the static reader uses, which is what keeps the DOM reading
 * testable without a browser, and one aria snapshot per page then corrects the
 * names against the accessibility tree.
 *
 * `click` runs only when explore.max_clicks is above 0. It opens the page in a
 * browser of its own and, before the first click, blocks everything but GET and
 * HEAD (`guardBrowser`). A site that changes data on a GET can still be changed.
 *
 * Browsers are not bundled. `playwright-core` finds one through
 * PLAYWRIGHT_BROWSERS_PATH, or COVERGEN_BROWSER_PATH names the executable.
 */

import { setTimeout as sleep } from "node:timers/promises";
import type { Browser, BrowserContext, Page, Request } from "playwright-core";
import { watchErrors } from "./explore-errors.js";
import { ACTS_ATTR, listedRoles, listElements, mergeAriaNames, parseAriaSnapshot, parseSnapshot, unquoteAria } from "./explore-html.js";
import { inScope, type ClickResult, type Control, type PageReader, type PageSnapshot } from "./explore.js";

/** The base origin, minus the route patterns a click must not open. */
export interface ClickScope {
  baseUrl: string;
  ignore: readonly string[];
}

export interface BrowserReaderOptions {
  /** Playwright storageState file, outside the repo. Absent means no session. */
  storageStatePath?: string;
  /** Milliseconds one navigation may take. */
  timeoutMs?: number;
  /** Where a click may navigate. Without it the reader has no `click` at all. */
  scope?: ClickScope;
  env?: NodeJS.ProcessEnv;
  /** Told, per page, how many names the accessibility tree corrected and added. Counts only, never names. */
  onNames?: (counts: { corrected: number; appended: number }) => void;
}

/** Longest a click waits for its control to be ready, and longest its effects may take to settle. */
const CLICK_TIMEOUT_MS = 5_000;
/** No request started or ended for this long means the click's effects are in. */
const QUIET_MS = 500;

/**
 * Chrome's own reports (Reporting API, NEL) are POSTs its network service sends
 * beneath any interceptor, on a click's policy violation for one, so the click
 * browser runs without them. A sandboxed frame given a process of its own runs its
 * script before the in-page guard is there, so it stays in its parent's process.
 * Chromium honors only the last --disable-features, so the ones Playwright turns
 * off that bear on how a page loads are repeated here.
 */
const CLICK_BROWSER_ARGS = [
  `--disable-features=${[
    "Reporting",
    "IsolateSandboxedIframes",
    "AvoidCorsURLLoaderRestartOnRedirect",
    "AvoidUnnecessaryBeforeUnloadCheckSync",
    "DestroyProfileOnBrowserClose",
    "HttpsFirstBalancedModeAutoEnable",
    "HttpsUpgrades",
    "MediaRouter",
    "NetworkTimeServiceQuerying",
    "OptimizationHints",
    "PaintHolding",
    "PreconnectToSearch",
    "ThirdPartyStoragePartitioning",
  ].join(",")}`,
];

/**
 * Runs in every frame before the site's own scripts. These channels are not
 * requests, so nothing outside the page can hold them to GET (a worker counts for
 * the sockets it can open): once clicking starts they are refused here.
 * A string, because a bundler's helpers would not exist in the page.
 */
const IN_PAGE_GUARD = `(() => {
  const on = Symbol.for("covergen.clicking");
  const opened = Symbol.for("covergen.channel");
  for (const name of ["Worker", "SharedWorker", "WebSocketStream", "WebTransport", "RTCPeerConnection"]) {
    const Real = window[name];
    if (!Real) continue;
    window[name] = new Proxy(Real, {
      construct(target, args, newTarget) {
        if (window[on]) throw new DOMException("blocked while covergen clicks", "SecurityError");
        window[opened] = true;
        return Reflect.construct(target, args, newTarget);
      },
    });
  }
})()`;
const START_CLICKING = `window[Symbol.for("covergen.clicking")] = true`;
/** Turns the in-page guard on, and says whether the frame had already opened a channel it cannot cover. */
const START_AND_CHECK = `${START_CLICKING}, window[Symbol.for("covergen.channel")] === true`;

/**
 * The page's HTML with what each control does in an attribute: its handler, and
 * where it would submit. Only a handler set as an attribute or as a property can be
 * read. It writes on a copy in a document of its own, where nothing loads or runs.
 */
const HTML_WITH_ACTS = `(() => {
  const copy = document.implementation.createHTMLDocument("").importNode(document.documentElement, true);
  const live = document.documentElement.querySelectorAll("*");
  const own = (el, name) => { try { return el[name]; } catch { return undefined; } };
  copy.querySelectorAll("*").forEach((el, i) => {
    const from = live[i];
    const form = own(from, "form");
    const acts = [
      typeof own(from, "onclick") === "function" ? String(from.onclick) : "",
      form ? [form.getAttribute("method"), form.getAttribute("action")].join(" ") : "",
      from.getAttribute("formmethod"), from.getAttribute("formaction"),
    ].map((part) => part ?? "");
    if (acts.some((part) => part !== "")) el.setAttribute("${ACTS_ATTR}", encodeURIComponent(acts.join("\\n")));
  });
  return copy.outerHTML;
})()`;

/**
 * Install the click guard on a browser that has no page yet. Nothing is blocked
 * until `start`, so the page loads as it does in `read`. After it, and until the
 * browser is gone: only GET and HEAD leave, no navigation goes off the base
 * origin or to an ignored route, no new WebSocket opens and an open one no
 * longer sends.
 */
async function guardBrowser(browser: Browser, context: BrowserContext, scope: ClickScope) {
  let clicking = false;
  let blocked = 0;
  const refuses = (method: string, navigation: boolean, url: string): boolean => {
    if (!clicking) return false;
    const refused = !["GET", "HEAD"].includes(method) || (navigation && !inScope(url, scope.baseUrl, scope.ignore));
    if (refused) blocked += 1;
    return refused;
  };

  // The browser's own interceptor, not a page's: a page's lets go of a document as
  // the next one commits, and never sees a deferred fetch, a shared worker or the
  // hops of a redirect. This one holds every request until it is answered.
  const session = await browser.newBrowserCDPSession();
  session.on("Fetch.requestPaused", ({ requestId, request, resourceType }) => {
    // "Aborted" leaves the page where it was; other reasons commit an error page.
    const answer = refuses(request.method, resourceType === "Document", request.url)
      ? session.send("Fetch.failRequest", { requestId, errorReason: "Aborted" })
      : session.send("Fetch.continueRequest", { requestId });
    // The page dropped the request first, and a paused request that is dropped is never sent.
    answer.catch(() => undefined);
  });
  await session.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });

  await context.addInitScript(IN_PAGE_GUARD);
  await context.routeWebSocket(/.*/, (socket) => {
    if (clicking) {
      blocked += 1;
      void socket.close();
      return;
    }
    const server = socket.connectToServer();
    socket.onMessage((message) => {
      if (clicking) blocked += 1;
      else server.send(message);
    });
  });

  return {
    blocked: () => blocked,
    /** Start blocking. False when a frame had opened a channel the guard cannot cover, or did not answer. */
    async start(timeout: number): Promise<boolean> {
      clicking = true;
      // A second layer over the pages themselves, by the same rule.
      await context.route("**/*", (route) => {
        const request = route.request();
        const answer = refuses(request.method(), request.isNavigationRequest(), request.url()) ? route.abort("aborted") : route.continue();
        return answer.catch(() => undefined);
      });
      await context.addInitScript(START_CLICKING);
      const frames = context.pages().flatMap((page) => page.frames());
      const opened = Promise.all(
        frames.map((frame) => frame.evaluate<boolean>(START_AND_CHECK).catch(() => !frame.isDetached())),
      );
      // Unreferenced, or the losing timer would hold the process open after the run.
      return Promise.race([opened.then((all) => !all.includes(true)), sleep(timeout, false, { ref: false })]);
    },
  };
}

/** Wait until a click's requests are in: networkidle has already fired for the page, so it would not wait. */
function watchQuiet(context: BrowserContext): () => Promise<void> {
  const open = new Set<Request>();
  let last = 0;
  const ended = (request: Request): void => {
    open.delete(request);
    last = performance.now();
  };
  context.on("request", (request) => {
    open.add(request);
    last = performance.now();
  });
  context.on("requestfinished", ended);
  context.on("requestfailed", ended);
  return async () => {
    last = performance.now();
    const deadline = last + CLICK_TIMEOUT_MS;
    while (performance.now() < deadline && (open.size > 0 || performance.now() - last < QUIET_MS)) await sleep(50);
  };
}

/** Click one control no form owns. Playwright throws when two match, and when it stays hidden or disabled. */
async function clickControl(page: Page, control: Control, timeout: number): Promise<boolean> {
  const locator = page.getByRole(control.role as Parameters<Page["getByRole"]>[0], { name: control.name, exact: true });
  // Asked of the page, not of the parser's flag: names are paired with the tree by order, which can shift.
  if (await locator.evaluate((el) => Boolean((el as { form?: unknown }).form ?? el.closest("form")), undefined, { timeout })) return false;
  await locator.click({ timeout });
  return true;
}

/**
 * Launch Chromium and return a reader over it. The caller always closes it;
 * every page shares one context, so the session is loaded once.
 */
export async function openBrowserReader(options: BrowserReaderOptions = {}): Promise<PageReader> {
  const env = options.env ?? process.env;
  const { chromium } = await import("playwright-core");
  const executablePath = env.COVERGEN_BROWSER_PATH?.trim() || undefined;
  const browser = await chromium.launch({ executablePath });
  const session = options.storageStatePath ? { storageState: options.storageStatePath } : {};
  const context = await browser.newContext(session);
  const timeout = options.timeoutMs ?? 30_000;

  const open = async (page: Page, url: string): Promise<number | undefined> => {
    const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout });
    // A client-rendered app paints after domcontentloaded. Settling the
    // network is the cheap approximation; a route that never idles falls
    // back to whatever was rendered by the deadline rather than failing.
    await page.waitForLoadState("networkidle", { timeout }).catch(() => undefined);
    return response?.status();
  };
  /** `acts` is for a page the click guard holds: it also reads what each control does. */
  const snapshotOf = async (page: Page, acts = false): Promise<{ page: PageSnapshot; corrected?: number; appended?: number }> => {
    const { traits, ...snapshot } = parseSnapshot(await page.content(), page.url());
    // A page this fails on is listed without it.
    const html = acts ? await page.evaluate<string>(HTML_WITH_ACTS).catch(() => undefined) : undefined;
    const parsed = html === undefined ? { ...snapshot, traits } : parseSnapshot(html, page.url());
    // One round trip per page, never per element. A page the snapshot fails
    // on keeps the parser's names rather than failing the crawl.
    const tree = await page.locator("body").ariaSnapshot({ timeout }).catch(() => undefined);
    if (tree === undefined) return { page: snapshot };
    const visible = parseAriaSnapshot(tree);
    const { elements, corrected, appended } = mergeAriaNames(snapshot.elements, visible);
    const listed = listElements(parsed, parseAriaSnapshot(unquoteAria(tree), listedRoles(parsed.elements)));
    return { page: { ...snapshot, elements, visible, listed }, corrected, appended };
  };

  const click = (scope: ClickScope): PageReader["click"] => async (url, clicks) => {
    // Its own browser, so nothing a click stores reaches the next one, and a request
    // it left behind dies with the guard still up instead of leaving under the next read.
    const own = await chromium.launch({ executablePath, args: CLICK_BROWSER_ARGS });
    try {
      // A service worker outlives its page and opens sockets nothing here can see.
      const attempt = await own.newContext({ ...session, serviceWorkers: "block", acceptDownloads: false });
      const guard = await guardBrowser(own, attempt, scope);
      const sent: number[] = [];
      const unassigned = (): number => guard.blocked() - sent.reduce((sum, n) => sum + n, 0);
      const run = async (): Promise<Omit<ClickResult, "blocked" | "sent">> => {
        const page = await attempt.newPage();
        await open(page, url);
        if (!(await guard.start(timeout))) return { unguarded: true };
        const quiet = watchQuiet(attempt);
        let before: PageSnapshot | undefined;
        for (const [i, control] of clicks.entries()) {
          // What is there just before the last click was not shown by it, however late it came.
          if (i === clicks.length - 1) before = await snapshotOf(page, true).then((s) => s.page, () => undefined);
          if (!(await clickControl(page, control, Math.min(timeout, CLICK_TIMEOUT_MS)))) return {};
          await quiet();
          sent.push(unassigned());
        }
        return { page: (await snapshotOf(page, true)).page, before };
      };
      // A click that timed out or closed its page found nothing; the crawl behind it still
      // stands. The deadline is for a script that never returns, which no read of the page
      // survives; twice the timeout leaves room for a page whose network never idles.
      const result = await Promise.race([run().catch(() => ({})), sleep(2 * timeout, {}, { ref: false })]);
      // What came after the last count belongs to the click being tried, or else to the last one made.
      const late = unassigned();
      if (late > 0) {
        const at = Math.min(sent.length, clicks.length - 1);
        sent[at] = (sent[at] ?? 0) + late;
      }
      return { ...result, blocked: guard.blocked(), sent };
    } finally {
      await own.close();
    }
  };

  return {
    ...(options.scope ? { click: click(options.scope) } : {}),
    async read(url) {
      const page = await context.newPage();
      // Only here: in `click` the guard fails requests, and the errors that causes are not the site's.
      const errors = watchErrors(page, new URL(url).origin);
      try {
        const status = await open(page, url);
        const { page: snapshot, corrected, appended } = await snapshotOf(page);
        if (corrected !== undefined && appended !== undefined) options.onNames?.({ corrected, appended });
        return { ...snapshot, status, errors: errors() };
      } finally {
        await page.close();
      }
    },
    async close() {
      await context.close();
      await browser.close();
    },
  };
}

/**
 * Whether a browser can actually be launched here. CI has no browser, so the
 * browser-backed tests ask first and skip rather than fail.
 */
export async function browserAvailable(): Promise<boolean> {
  try {
    const reader = await openBrowserReader();
    await reader.close();
    return true;
  } catch {
    return false;
  }
}
