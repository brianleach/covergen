/**
 * What the existing end to end specs already reach. This is the "coverage" half
 * of explore mode and it never needs a browser: it is text over the repo's own
 * spec files, looking for the three things a Playwright spec says about a flow.
 *
 *   page.goto("/settings/profile")                 -> this spec visits that route
 *   expect(page).toHaveURL("/settings/profile")    -> this spec arrived at it
 *   getByRole("button", { name: "Save" })          -> this spec addresses that element
 *
 * A template literal segment collapses to :id, as normalizeRoute collapses a
 * crawled URL, so `goto(\`/items/${id}\`)` and a crawl of /items/7 agree they are
 * one route. Over-reading is the safe direction: a spec falsely credited with a
 * route costs one flow that never gets generated, while a missed one costs a
 * duplicate spec the gate still has to pass.
 */

import { glob, readFile } from "node:fs/promises";
import { join } from "node:path";
import { normalizeRoute } from "./explore.js";
import type { FlowElement, SpecCoverage } from "./explore.js";

/** One spec file as the scanner sees it. */
export interface SpecFile {
  /** Path as the report should print it, usually relative to the repo cwd. */
  path: string;
  text: string;
}

/** goto with a plain quoted argument, or a template literal. */
const GOTO = /\bgoto\s*\(\s*(?:"([^"]*)"|'([^']*)'|`([^`]*)`)/g;
/** getByRole("button", { name: "Save" }), with the name optional and possibly a regex. */
const BY_ROLE = /\bgetByRole\s*\(\s*(?:"([^"]*)"|'([^']*)')\s*(?:,\s*\{([^}]*)\})?/g;
const NAME_OPTION = /\bname\s*:\s*(?:"([^"]*)"|'([^']*)'|`([^`]*)`|\/(.*?)\/[a-z]*)/;

/** The two calls that say where the page ended up. */
const ARRIVAL = /\.\s*(?:toHaveURL|waitForURL)\s*\(\s*/g;
const NEGATED = /\.\s*not\s*$/;
/** What may stand before a `/` that opens a regex. After anything else it divides. */
const BEFORE_REGEX = /(?:^|[(,=:[!&|?{};+\-*%<>~^]|\b(?:return|await|case|typeof))\s*$/;
const REGEX = /\/(?![/*])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\[\n])+\//y;

/** The end of an address in a regex that allows a trailing slash, a query or a hash, as the explore prompt writes it. */
const OPEN_END = "\\/?(?:[?#]|$)";
/** Any one segment in a regex, as the explore prompt writes `:id`. */
const ANY_ID = "[^/?#]+";
/** A regex that is only a path: plain characters and escaped punctuation, nothing that varies. */
const LITERAL_PATH = /^\/(?:[\w~%@,:;&=!'/-]|\\[.*+?^${}()|[\]])+$/;

const collapse = (value: string): string => value.trim().replaceAll(/\s+/g, " ");

/** `/items/${id}/edit` -> `/items/:id/edit`, before normalizeRoute sees it. */
function stripInterpolation(raw: string): string {
  return raw.replaceAll(/\$\{[^}]*\}/g, ":id");
}

/**
 * The text with comments, string contents and regex bodies replaced by spaces.
 * Delimiters and newlines stay, so every offset and line is unchanged. It reads
 * regex literals, which `blankOut` in explore-steps.ts does not: the slashes that
 * end `/\/settings\//` would otherwise open a comment and hide the rest of the line.
 */
export function maskLiterals(text: string): string {
  let out = "";
  const blank = (end: number) => {
    out += text.slice(out.length, end).replaceAll(/[^\n]/g, " ");
  };
  while (out.length < text.length) {
    const i = out.length;
    const c = text[i] ?? "";
    const two = text.slice(i, i + 2);
    if (two === "//" || two === "/*") {
      const close = two === "//" ? text.indexOf("\n", i) : text.indexOf("*/", i + 2);
      blank(close === -1 ? text.length : two === "//" ? close : close + 2);
    } else if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < text.length && text[j] !== c && (c === "`" || text[j] !== "\n")) j += text[j] === "\\" ? 2 : 1;
      out += c;
      blank(Math.min(j, text.length));
      if (text[j] === c) out += c;
    } else if (c === "/" && BEFORE_REGEX.test(out.slice(-80))) {
      REGEX.lastIndex = i;
      const body = REGEX.exec(text)?.[0];
      out += c;
      if (body) {
        blank(i + body.length - 1);
        out += c;
      }
    } else {
      out += c;
    }
  }
  return out;
}

/** The route an address names, or undefined when it is off the base origin or not an address. */
function routeOf(address: string, baseUrl: string): string | undefined {
  try {
    if (new URL(address, baseUrl).origin !== new URL(baseUrl).origin) return undefined;
    return normalizeRoute(address, baseUrl);
  } catch {
    return undefined;
  }
}

/** An address as written, and what it fits when that may be more than one page. */
interface Address {
  path: string;
  fits?: RegExp;
}

const escaped = (path: string): string => path.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A plain address. With an interpolated segment it fits any value there. */
function plainAddress(raw: string): Address {
  const path = stripInterpolation(raw);
  return raw.includes("${") ? { path, fits: new RegExp(`^${escaped(path).replaceAll(":id", ".+")}$`, "i") } : { path };
}

/** The address in the literal that is the whole first argument at `open`, or undefined when that argument names no one page. */
function arrivalAddress(text: string, masked: string, open: number): Address | undefined {
  const quote = masked[open] ?? "";
  if (!"\"'`/".includes(quote) || quote === "") return undefined;
  const close = masked.indexOf(quote, open + 1);
  const flags = masked.slice(close + 1).match(/^([a-z]*)\s*[,)]/)?.[1];
  if (close === -1 || flags === undefined) return undefined;
  const raw = text.slice(open + 1, close);
  if (quote === "/") {
    const end = raw.endsWith(OPEN_END) ? -OPEN_END.length : undefined;
    const path = raw.slice(0, end).replace(/^\^/, "").replace(/\$$/, "").replaceAll("\\/", "/").replaceAll(ANY_ID, ":id");
    // A lone slash matches every address that ends in one, so it names no page.
    return LITERAL_PATH.test(path) ? { path: path.replaceAll(/\\(.)/g, "$1"), fits: new RegExp(raw, flags.includes("i") ? "i" : "") } : undefined;
  }
  const { path: full, fits } = plainAddress(raw);
  const bare = full.replace(/[?#].*$/s, "");
  const path = bare.replace(/^\*\*(?=\/.)/, "");
  if (/[*{}]/.test(path)) return undefined;
  if (path !== bare) return { path, fits: new RegExp(`${escaped(path).replaceAll(":id", ".+")}$`, "i") };
  return { path, ...(fits ? { fits } : {}) };
}

/** One place a spec names the page it is on, and where in the text it does. */
export interface SpecAddress {
  route: string;
  index: number;
  /** `goto` opened the route; `arrival` is an address the spec checked or waited for. */
  via: "goto" | "arrival";
  /** Set when the address is a pattern: it may fit routes other than `route`. */
  fits?: RegExp;
}

/**
 * Every address a spec names, gotos first. A `goto` or a check whose argument is
 * a bare variable yields nothing: the scanner cannot know where it went. Neither
 * does a negated check, a pattern with a wildcard in it, or a check in a comment.
 */
export function specAddresses(text: string, baseUrl: string): SpecAddress[] {
  const out: SpecAddress[] = [];
  const add = (address: Address | undefined, index: number, via: SpecAddress["via"]) => {
    const route = address?.path ? routeOf(address.path, baseUrl) : undefined;
    if (route !== undefined) out.push({ route, index, via, ...(address?.fits ? { fits: address.fits } : {}) });
  };
  for (const match of text.matchAll(GOTO)) {
    add(plainAddress(match[1] ?? match[2] ?? match[3] ?? ""), match.index, "goto");
  }
  const masked = maskLiterals(text);
  for (const match of masked.matchAll(ARRIVAL)) {
    if (NEGATED.test(masked.slice(0, match.index))) continue;
    add(arrivalAddress(text, masked, match.index + match[0].length), match.index, "arrival");
  }
  return out;
}

/** Routes and element targets named anywhere in one spec. A route the spec arrived at counts as one it visits. */
export function scanSpec(spec: SpecFile, baseUrl: string): { routes: string[]; targets: string[] } {
  const routes = new Set(specAddresses(spec.text, baseUrl).map((a) => a.route));
  const targets = new Set<string>();
  for (const match of spec.text.matchAll(BY_ROLE)) {
    const role = (match[1] ?? match[2] ?? "").trim();
    if (role.length === 0) continue;
    const options = match[3] ?? "";
    const name = options.match(NAME_OPTION);
    const raw = name ? (name[1] ?? name[2] ?? name[3] ?? name[4] ?? "") : "";
    targets.add(targetKey(role, raw));
  }
  return { routes: [...routes], targets: [...targets] };
}

/** The key both sides compare on: role plus lowercased name, name optional. */
export function targetKey(role: string, name: string): string {
  return `${role.toLowerCase()}:${collapse(name).toLowerCase()}`;
}

/**
 * An index over every spec, answering the two questions buildFlows asks. A
 * role named with no `name` option matches any element of that role, because
 * `getByRole("button")` on a page with one button is exactly that assertion.
 */
export function indexSpecs(specs: readonly SpecFile[], baseUrl: string): SpecCoverage {
  const byRoute = new Map<string, string[]>();
  const targets = new Set<string>();
  const bareRoles = new Set<string>();
  for (const spec of specs) {
    const scanned = scanSpec(spec, baseUrl);
    for (const route of scanned.routes) byRoute.set(route, [...(byRoute.get(route) ?? []), spec.path]);
    for (const target of scanned.targets) {
      targets.add(target);
      if (target.endsWith(":")) bareRoles.add(target.slice(0, -1));
    }
  }
  return {
    specsForRoute: (route) => byRoute.get(route) ?? [],
    addressesElement: (element: FlowElement) =>
      bareRoles.has(element.role.toLowerCase()) || targets.has(targetKey(element.role, element.name)),
  };
}

/** Read the spec files one repo's `explore.spec_glob` matches, in path order. */
export async function loadSpecs(cwd: string, specGlob: string): Promise<SpecFile[]> {
  const paths: string[] = [];
  for await (const entry of glob(specGlob, { cwd })) {
    const rel = (typeof entry === "string" ? entry : String(entry)).replaceAll("\\", "/");
    if (rel.length > 0) paths.push(rel);
  }
  paths.sort();
  return Promise.all(paths.map(async (path) => ({ path, text: await readFile(join(cwd, path), "utf8") })));
}
