import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { browserAvailable, openBrowserReader } from "./explore-browser.js";
import { shownMessage, shownUrl } from "./explore-errors.js";
import { buildFlowPromptBlocks } from "./explore-prompt.js";
import { indexSpecs } from "./explore-specs.js";
import { buildFlows, renderReport, type PageError, type PageSnapshot } from "./explore.js";
import { journalFlowMap } from "./journal.js";

const ORIGIN = "https://app.test";

describe("shownUrl", () => {
  it("drops the query, the hash, the user and the site's own origin, and collapses ids", () => {
    expect(shownUrl(`${ORIGIN}/api/items/42?token=abc#x`, ORIGIN)).toBe("/api/items/:id");
    expect(shownUrl("https://ada:pw@cdn.test/lib.js?v=3", ORIGIN)).toBe("https://cdn.test/lib.js");
  });

  it("never throws, since it runs inside an event handler", () => {
    expect(shownUrl(`${ORIGIN}/%E0%A4%A`, ORIGIN)).toBe("an address that cannot be read");
    expect(shownUrl("", ORIGIN)).toBe("an address that cannot be read");
    expect(shownUrl("data:text/plain,hello", ORIGIN)).toBe("data:");
  });
});

describe("shownMessage", () => {
  it("keeps the first line, short, with its URLs cleaned", () => {
    expect(shownMessage(`\n  Cannot load ${ORIGIN}/api/me?key=1 for now\n    at app.js:1`, ORIGIN)).toBe("Cannot load /api/me for now");
    expect(shownMessage("no ".repeat(200), ORIGIN)).toHaveLength(163);
    expect(shownMessage(" \n ", ORIGIN)).toBe("no message");
  });

  it("strips the codes a terminal would act on", () => {
    expect(shownMessage("\u001b[2Jgone\u0007 \u202ebad", ORIGIN)).toBe("[2Jgone bad");
  });

  it("leaves out a message that holds something shaped like a credential", () => {
    for (const secret of ["no account for ada@example.test", "sent Bearer abcdefgh12345", `bad key ${"0123456789abcdef".repeat(2)}`, 'said "ada@example.test"']) {
      expect(shownMessage(secret, ORIGIN)).toBe("message left out, it holds something shaped like a credential");
    }
  });
});

describe("the errors in the report", () => {
  const page = (path: string, errors?: PageError[]): PageSnapshot => ({
    url: `${ORIGIN}${path}`,
    title: path,
    links: [],
    elements: [{ role: "button", name: "Go", mutating: false }],
    ...(errors ? { errors } : {}),
  });
  const flowsOf = (...pages: PageSnapshot[]) => buildFlows(pages, ORIGIN, indexSpecs([], ORIGIN), []);
  const report = (...pages: PageSnapshot[]) => renderReport(flowsOf(...pages), { baseUrl: ORIGIN, pages: pages.length, maxPages: 9 });

  it("lists them by route, counts repeats and caps a noisy page", () => {
    const noisy = Array.from({ length: 7 }, (_, i) => ({ text: `console error: no ${i}`, count: 1 }));
    const text = report(page("/a", [{ text: "HTTP 500 on GET /api", count: 3 }]), page("/b", noisy), page("/c", []));
    expect(text).toContain("\nerrors while loading: 2 of 3 pages\n  /a: HTTP 500 on GET /api (3 times)\n  /b: console error: no 0\n");
    expect(text).toContain("\n  /b: console error: no 4\n  /b: and 2 more\n");
    expect(text).not.toContain("  /c:  ");
  });

  it("says when the pages had none, and says nothing when nothing watched", () => {
    expect(report(page("/a", []), page("/b"))).toContain("\nerrors while loading: none on 1 page\n");
    expect(report(page("/a"))).not.toContain("errors while loading");
  });

  it("changes no rank or target, and reaches neither the prompt nor the journal", () => {
    const [plain] = flowsOf(page("/a"));
    const flows = flowsOf(page("/a", [{ text: "uncaught Error: marker", count: 1 }]));
    const { errors, ...rest } = flows[0]!;
    expect(errors).toHaveLength(1);
    expect(rest).toEqual(plain);
    const blocks = buildFlowPromptBlocks({ flow: flows[0]!, flows, explore: { baseUrlEnv: "B", storageStateEnv: "S", specDir: "e2e" } as never, idiomPack: "", specPath: "e2e/a.spec.ts" } as never);
    expect(JSON.stringify(blocks)).not.toContain("marker");
    expect(JSON.stringify(journalFlowMap(flows, 9))).not.toContain("marker");
  });
});

const hasBrowser = await browserAvailable();

describe.skipIf(!hasBrowser)("errors in a real browser", () => {
  let server: Server;
  let origin = "";

  beforeAll(async () => {
    server = createServer((req, res) => {
      const { pathname } = new URL(req.url ?? "/", "http://localhost");
      const bodies: Record<string, string> = {
        "/": `<title>Fine</title><script>console.warn("only a warning"); console.log("only a log")</script>`,
        "/broken": `<title>Broken</title><button>Retry</button><script>
          fetch("/api/orders/42?token=abc"); fetch("/api/orders/43?token=abc");
          console.error("cart is", "empty");
          Promise.reject(new TypeError("rejected late"));
          setTimeout(() => { throw new RangeError("thrown late"); });
          setTimeout(() => { throw "a bare string"; });
          fetch("http://127.0.0.1:1/down?k=1", { mode: "no-cors" }).catch(() => {});
        </script>`,
      };
      const body = bodies[pathname];
      res.writeHead(body ? 200 : pathname.startsWith("/api/") ? 503 : 404, { "content-type": "text/html" });
      res.end(body ?? "<title>Not here</title>");
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((done) => server.close(() => done())));

  it("sees exceptions, rejections, console errors and failed responses, each once", async () => {
    const reader = await openBrowserReader();
    try {
      const { errors } = await reader.read(`${origin}/broken`);
      const byText = Object.fromEntries((errors ?? []).map((e) => [e.text, e.count]));
      expect(byText).toMatchObject({
        "HTTP 503 on GET /api/orders/:id": 2,
        "console error: cart is empty": 1,
        "uncaught TypeError: rejected late": 1,
        "uncaught RangeError: thrown late": 1,
      });
      const texts = Object.keys(byText);
      expect(texts.some((t) => /^uncaught .*a bare string$/.test(t))).toBe(true);
      expect(texts.some((t) => /^console error: Failed to load resource: net::\S+ \(http:\/\/127\.0\.0\.1:1\/down\)$/.test(t))).toBe(true);
      expect(texts).toHaveLength(6);

      expect((await reader.read(`${origin}/`)).errors).toEqual([]);
      expect((await reader.read(`${origin}/gone`)).errors).toEqual([{ text: "HTTP 404 on GET /gone", count: 1 }]);
    } finally {
      await reader.close();
    }
  }, 60_000);
});
