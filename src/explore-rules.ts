/**
 * The explore gate's rejections, one registry for the prompt and the checks.
 * Each id is a FlowStatus and a row of the table in docs/explore-mode.md ("The
 * gate stays a gate"). The registry feeds the stable prompt block, so the model
 * is told up front what will reject its spec, and the four static rules carry
 * their own `test`, which src/explore-gate.ts runs before any file is written.
 * A violation message names the shape that was found and never the text that
 * matched it, so a credential the model wrote is not repeated into a log.
 */

import type { Flow, FlowElement } from "./explore.js";
import { DESTRUCTIVE } from "./explore-html.js";
import { indexSpecs, maskLiterals, scanSpec, specAddresses, targetKey } from "./explore-specs.js";
import type { SpecAddress, SpecFile } from "./explore-specs.js";
import { countingAssertions, scanSteps } from "./explore-steps.js";
import type { FlowStatus } from "./types.js";

export type ExploreRuleId = Extract<
  FlowStatus,
  "flaky" | "no_assertion" | "action_removable" | "mutation_not_allowed" | "credential_in_spec" | "off_site" | "duplicate_flow"
>;

/** What a static rule sees besides the spec text. */
export interface RuleContext {
  baseUrl: string;
  storageStateEnv: string;
  /** The flow the candidate was generated for. */
  flow: Flow;
  /** Every crawled flow. */
  flows: readonly Flow[];
  existing: readonly SpecFile[];
  /** Specs this run already accepted, which count as existing for duplicate_flow. */
  acceptedThisRun: readonly SpecFile[];
}

export interface RuleViolation {
  rule: ExploreRuleId;
  message: string;
  /** 1-based line in the candidate spec. */
  line: number;
}

export interface ExploreRule {
  id: ExploreRuleId;
  /** One line, written to the model. */
  description: string;
  /** The static check, for the rules that need no run. */
  test?: (code: string, ctx: RuleContext) => RuleViolation | undefined;
}

export const exploreRules: readonly ExploreRule[] = [
  { id: "flaky", description: "The spec must pass three times in a row against the live target, so wait on web-first assertions, never on timers." },
  {
    id: "no_assertion",
    description: "Assert something a regression could break: a visible state change, a network response, or a URL change.",
    test: (code, ctx) => noAssertionViolation(code) ?? arrivalViolation(code, ctx),
  },
  { id: "action_removable", description: "With its main action commented out the spec must fail, so assert the effect of that action, not that the page loaded." },
  {
    id: "mutation_not_allowed",
    description: "Use a mutating element (submit, save, delete) only when the target says the route is writable.",
    test: (code, ctx) => mutationViolation(code, ctx),
  },
  {
    id: "credential_in_spec",
    description: "No email, password, cookie or token in the spec; the session comes from the storage state the spec loads.",
    test: (code, ctx) => credentialViolation(code, ctx.storageStateEnv),
  },
  { id: "off_site", description: "Navigate only within the base origin, with relative paths.", test: (code, ctx) => offSiteViolation(code, ctx.baseUrl) },
  {
    id: "duplicate_flow",
    description: "Cover what the existing specs do not; a spec repeating an existing one is rejected.",
    test: (code, ctx) => duplicateViolation(code, ctx),
  },
];

export const exploreRuleIds: readonly ExploreRuleId[] = exploreRules.map((r) => r.id);

/** The registry rendered for the stable prompt block. */
export function exploreRulesText(): string {
  return ["Rules every generated spec must follow. Each id is the rejection it earns when broken:", ...exploreRules.map((r) => `- ${r.id}: ${r.description}`)].join("\n");
}

/** The order the gate runs the static rules in: the credential check first, since it guards what may be written at all. */
export const staticRuleOrder: readonly ExploreRuleId[] = ["credential_in_spec", "off_site", "mutation_not_allowed", "duplicate_flow", "no_assertion"];

/** One string literal of a spec: its value (template interpolations kept raw) and where it starts. */
interface Literal {
  value: string;
  index: number;
}

/** Every string and template literal outside comments, in order. A small lexer, not a parser. */
export function stringLiterals(code: string): Literal[] {
  const out: Literal[] = [];
  let i = 0;
  while (i < code.length) {
    const c = code[i];
    if (c === "/" && code[i + 1] === "/") {
      const end = code.indexOf("\n", i);
      i = end === -1 ? code.length : end;
    } else if (c === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      i = end === -1 ? code.length : end + 2;
    } else if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      let value = "";
      while (j < code.length && code[j] !== c) {
        if (code[j] === "\\") {
          value += code[j + 1] ?? "";
          j += 2;
        } else {
          value += code[j];
          j += 1;
        }
      }
      out.push({ value, index: i });
      i = j + 1;
    } else {
      i += 1;
    }
  }
  return out;
}

const lineAt = (code: string, index: number): number => code.slice(0, index).split("\n").length;

/** The text between the parenthesis at `open` and its match, or to the end when unbalanced. */
function argsAt(code: string, open: number): string {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === "(") depth += 1;
    else if (code[i] === ")" && --depth === 0) return code.slice(open + 1, i);
  }
  return code.slice(open + 1);
}

/** Each call of a matching callee: where it starts, and its literals with absolute indices. */
function calls(code: string, callee: RegExp): { index: number; args: string; literals: Literal[]; firstLiteral?: Literal }[] {
  const out: { index: number; args: string; literals: Literal[]; firstLiteral?: Literal }[] = [];
  for (const m of code.matchAll(new RegExp(callee.source, "g"))) {
    const open = (m.index ?? 0) + m[0].length - 1;
    const args = argsAt(code, open);
    const literals = stringLiterals(args).map((l) => ({ ...l, index: open + 1 + l.index }));
    const firstLiteral = literals.find((l) => l.index === open + 1 + args.search(/\S/));
    out.push({ index: m.index ?? 0, args, literals, ...(firstLiteral ? { firstLiteral } : {}) });
  }
  return out;
}

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;
const BEARER = /\bBearer\s+\S{8,}/i;
const JWT = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/;
const HEX = /\b[0-9a-f]{32,}\b/i;
const BASE64 = /[A-Za-z0-9+/_-]{32,}={0,2}/g;
const SECRET_KEY = String.raw`["']?[A-Za-z_$]*(?:password|passwd|secret|token|api_?key|authorization|cookie|session)[A-Za-z0-9_$]*["']?`;
const SECRET_ASSIGN = new RegExp(String.raw`${SECRET_KEY}\s*[:=]\s*(?=["'\x60])`, "gi");
const SECRET_FILL = /\bgetBy(?:Label|Placeholder|Role)\s*\([^)]*(?:password|passwd|secret|token|api.?key)[^)]*\)\s*\.fill\s*\(\s*(?=["'`])/gi;

function entropy(text: string): number {
  const counts = new Map<string, number>();
  for (const ch of text) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) bits -= (n / text.length) * Math.log2(n / text.length);
  return bits;
}

function looksLikeKey(value: string): boolean {
  if (HEX.test(value)) return true;
  for (const m of value.matchAll(BASE64)) {
    const t = m[0];
    if (/[a-z]/.test(t) && /[A-Z]/.test(t) && /\d/.test(t) && entropy(t) >= 4) return true;
  }
  return false;
}

/** credential_in_spec: anything shaped like an email, a secret, a token, or a session that is not the configured storage state. */
export function credentialViolation(code: string, storageStateEnv: string): RuleViolation | undefined {
  const hit = (index: number, what: string): RuleViolation => ({ rule: "credential_in_spec", message: `the spec holds ${what}`, line: lineAt(code, index) });
  const literals = stringLiterals(code);
  for (const l of literals) {
    if (EMAIL.test(l.value)) return hit(l.index, "an email-shaped string literal");
    if (BEARER.test(l.value) || JWT.test(l.value)) return hit(l.index, "a bearer or JWT-shaped token literal");
    if (looksLikeKey(l.value)) return hit(l.index, "a long high-entropy literal shaped like a key");
  }
  for (const re of [SECRET_ASSIGN, SECRET_FILL]) {
    for (const m of code.matchAll(re)) {
      const at = (m.index ?? 0) + m[0].length;
      if (literals.some((l) => l.index === at && l.value.length > 0)) return hit(at, "a string literal given to a credential-named key");
    }
  }
  const allowed = new RegExp(String.raw`^process\.env(?:\.${storageStateEnv}|\[["']${storageStateEnv}["']\])!?$`);
  for (const m of code.matchAll(/\bstorageState\s*:\s*([^,}\n]+)/g)) {
    if (!allowed.test((m[1] ?? "").trim())) return hit(m.index ?? 0, `a storageState other than process.env.${storageStateEnv}`);
  }
  for (const c of calls(code, /\.(?:addCookies|setExtraHTTPHeaders)\s*\(/)) {
    if (c.literals.some((l) => l.value.length > 0)) return hit(c.index, "a cookie or header set from literals");
  }
  return undefined;
}

const ABSOLUTE = /^[a-z][a-z0-9+.-]*:|^\/\//i;

/** off_site: an absolute URL off the base origin in any navigation or request, or a goto that is absolute at all. */
export function offSiteViolation(code: string, baseUrl: string): RuleViolation | undefined {
  const origin = new URL(baseUrl).origin;
  const hit = (index: number, what: string): RuleViolation => ({ rule: "off_site", message: what, line: lineAt(code, index) });
  for (const c of calls(code, /\bgoto\s*\(/)) {
    if ((c.firstLiteral && ABSOLUTE.test(c.firstLiteral.value)) || /^[^,]*process\.env/.test(c.args)) {
      return hit(c.index, "page.goto takes a relative path only");
    }
  }
  const navigations = [/\b(?:goto|waitForURL|toHaveURL|route)\s*\(/, /\brequest\s*\.\s*\w+\s*\(/, /\blocation\s*\.\s*(?:assign|replace)\s*\(/];
  const literals = navigations.flatMap((re) => calls(code, re).flatMap((c) => c.literals));
  for (const m of code.matchAll(/\blocation(?:\s*\.\s*href)?\s*=(?!=)\s*/g)) {
    const at = (m.index ?? 0) + m[0].length;
    const l = stringLiterals(code).find((x) => x.index === at);
    if (l) literals.push(l);
  }
  for (const l of literals) {
    if (!/^https?:\/\//i.test(l.value)) continue;
    let target = "";
    try {
      target = new URL(l.value).origin;
    } catch {
      // An origin built from an interpolation is not provably the base.
    }
    if (target !== origin) return hit(l.index, "an absolute URL off the base origin");
  }
  return undefined;
}

/** One getByRole target the spec acts on. `pattern` is set when the name was a regex. */
interface ActedTarget {
  role: string;
  name: string;
  pattern?: RegExp;
  index: number;
  /** Where it is acted on: `index` itself, or each use of the const it is bound to. */
  uses: number[];
  /** The name the const it is bound to was read from, or empty. */
  receiver: string;
}

const BY_ROLE = /\bgetByRole\s*\(\s*(?:"([^"]*)"|'([^']*)')\s*(?:,\s*\{([^}]*)\})?\s*\)/g;
const NAME_OPTION = /\bname\s*:\s*(?:"([^"]*)"|'([^']*)'|`([^`]*)`|\/(.*?)\/([a-z]*))/;
const ACTION = String.raw`(?:\s*\.\s*(?:first|last|nth)\s*\([^)]*\))*\s*\.\s*(?:click|dblclick|tap|fill|check|uncheck|setChecked|selectOption|press)\s*\(`;

/** getByRole targets that are clicked, filled, checked, selected or pressed, directly or through a const. */
export function actedTargets(code: string): ActedTarget[] {
  const out: ActedTarget[] = [];
  for (const m of code.matchAll(BY_ROLE)) {
    const role = (m[1] ?? m[2] ?? "").trim().toLowerCase();
    const name = (m[3] ?? "").match(NAME_OPTION);
    const end = (m.index ?? 0) + m[0].length;
    const direct = new RegExp(`^${ACTION}`).test(code.slice(end));
    const bound = code.slice(0, m.index).match(/\b(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?([\w$.]*?)\.?$/);
    const viaVar = bound ? [...code.slice(end).matchAll(new RegExp(String.raw`\b${bound[1]?.replaceAll("$", "\\$")}${ACTION}`, "g"))] : [];
    const uses = direct ? [m.index] : viaVar.map((u) => end + u.index);
    if (uses.length === 0) continue;
    let pattern: RegExp | undefined;
    if (name?.[4] !== undefined) {
      try {
        pattern = new RegExp(name[4], name[5]);
      } catch {
        pattern = undefined;
      }
    }
    out.push({ role, name: name ? (name[1] ?? name[2] ?? name[3] ?? name[4] ?? "") : "", ...(pattern ? { pattern } : {}), index: m.index ?? 0, uses, receiver: bound?.[2] ?? "" });
  }
  return out;
}

/** Whether an action in a spec is on this element, by role and name. */
export function targetMatches(t: ActedTarget, e: Pick<FlowElement, "role" | "name">): boolean {
  if (t.role !== e.role.toLowerCase()) return false;
  if (t.pattern) return t.pattern.test(e.name);
  return targetKey(t.role, t.name) === targetKey(e.role, e.name);
}

/** An action that can open another page. Enter pressed on a link is a click. */
const CLICK = /\.\s*(?:click|dblclick|tap|press|dispatchEvent)\s*\(/;

const GET_BY = String.raw`(?:getBy(?:Role|Text|Label|Placeholder|AltText|Title|TestId)|locator)`;
const PAGE = String.raw`(?<![\w$.])page`;
/** `page.getByRole(...)` and what narrows it, reduced to `@`, which stands for a locator. */
const LOCATOR = new RegExp(String.raw`(?:${PAGE}|@)\s*\.\s*${GET_BY}\s*\([^()]*\)|@\s*\.\s*(?:first|last|nth|filter)\s*\([^()]*\)`, "g");
/** Whole calls that leave the page where it is. toHaveURL is not one: the spec is checking whether the page moved. */
const STAYS = new RegExp(
  [
    String.raw`(?:${PAGE}|@)\s*\.\s*(?:fill|clear|pressSequentially|check|uncheck|setChecked|setInputFiles|focus|waitForResponse|waitForRequest|waitForSelector|waitForLoadState)\s*\([^()]*\)`,
    String.raw`(?<![\w$.])expect\s*\([^()]*\)\s*(?:\.\s*not\s*)?\.\s*to(?!HaveURL\b)[A-Z]\w*\s*\([^()]*\)`,
    String.raw`(?<![\w$.])Promise\s*\.\s*all\s*\([^()]*\)`,
  ].join("|"),
  "g",
);

/** The consts bound to a locator of `page`, directly or through another such const. A name declared twice is left out. */
function locatorNames(masked: string): Set<string> {
  const names = new Set<string>();
  for (const m of masked.matchAll(new RegExp(String.raw`\bconst\s+([\w$]+)\s*=\s*([\w$]+)\s*\.\s*${GET_BY}\s*\(`, "g"))) {
    const [, name = "", root = ""] = m;
    const declared = masked.match(new RegExp(String.raw`\b(?:const|let|var)\s+${name.replaceAll("$", "\\$")}(?![\w$])`, "g")) ?? [];
    if (declared.length === 1 && (root === "page" || names.has(root))) names.add(name);
  }
  return names;
}

/**
 * The masked text with every call that is known to leave the page where it is
 * taken out, on `page`, on a locator or on `expect`. Undefined when any other call
 * is left, or when a function starts here, since its body may run later.
 */
function withoutStays(since: string, locators: ReadonlySet<string>): string | undefined {
  let text = since;
  // The predicate of a wait only reads a response. An action inside it leaves the wait unclosed, which counts below.
  for (const m of since.matchAll(/\bwaitFor(?:Response|Request)\s*\(/g)) {
    const from = m.index + m[0].length;
    const to = from + argsAt(since, from - 1).length;
    text = text.slice(0, from) + " ".repeat(to - from) + text.slice(to);
  }
  if (/=>|\b(?:do|new)\b|\bpage\s*=(?!=)|[\w$\])]\s*`/.test(text)) return undefined;
  // Beside the action in one Promise.all, a wait for an address waits for what the action does.
  text = text.replace(/(?<![\w$.])Promise\s*\.\s*all\s*\(\s*\[([^\]]*)$/, (_, beside: string) => beside.replace(new RegExp(String.raw`${PAGE}\s*\.\s*waitForURL\s*\([^()]*\)`, "g"), ""));
  text = text.replace(/(?<![\w$.])[\w$]+(?=\s*\.)/g, (name) => (locators.has(name) ? "@" : name));
  for (let before = ""; before !== text; ) {
    before = text;
    text = text.replace(LOCATOR, "@").replace(STAYS, "");
  }
  return text.includes("(") ? undefined : text;
}

/** Where the block holding `index` ends, or the end of the text outside any block. */
function blockEnd(masked: string, index: number): number {
  let depth = 0;
  for (let i = index; i < masked.length; i++) {
    if (masked[i] === "{") depth += 1;
    else if (masked[i] === "}" && --depth < 0) return i;
  }
  return masked.length;
}

/** `await page.goto` and the like, up to the name of the call, as the last thing in the text. */
const AWAITED = /(?:const\s+[\w$]+\s*=\s*)?await\s+(?:page\s*\.\s*|page\s*|expect\s*\(\s*page\s*(?:,[^()]*)?\)\s*)$/;
/** The rest of the text after a whole statement: a semicolon, a closing brace, or a new line that does not carry it on. */
const ENDED = /^\s*(?:[;}]|$)|^[^\S\n]*\n\s*(?!(?:in|instanceof|as|satisfies)\b)[\w$"']/;

/**
 * True when a new statement can start after this text. Without a semicolon the
 * line has to end in a whole expression, and the parenthesis that ends it must
 * not be the head of an `if` or a loop, whose body the next line would be.
 */
function startsStatement(before: string): boolean {
  if (/(?:^|[;{}])\s*$/.test(before)) return true;
  const line = before.trimEnd();
  if (!before.slice(line.length).includes("\n")) return false;
  if (!line.endsWith(")")) return /[\w$\]"'`]$/.test(line) && !/(?<![\w$.])(?:else|do|await|return|case|in|of|new|typeof|void|instanceof)$/.test(line);
  let open = line.length - 1;
  for (let depth = 0; open >= 0; open--) {
    if (line[open] === ")") depth += 1;
    else if (line[open] === "(" && --depth === 0) break;
  }
  return !/(?<![\w$.])(?:if|while|with|for(?:\s+await)?)\s*$/.test(line.slice(0, open));
}

/** An address that settles which page is open, from the end of its statement to the end of the block it is in. */
interface Settled {
  route: string;
  from: number;
  to: number;
}

/**
 * The addresses that settle which page `page` is on, in order: a whole awaited
 * statement, on `page` itself, whose address fits no other known route. It holds
 * to the end of its block: past a branch, a try or a helper it may not have run,
 * and inside a Promise combinator it may have failed unnoticed.
 */
function settledAddresses(masked: string, addresses: readonly SpecAddress[], flows: readonly Flow[]): Settled[] {
  const out: Settled[] = [];
  for (const a of addresses) {
    if (a.fits && flows.some((f) => f.route !== a.route && (a.fits?.test(f.route) || a.fits?.test(f.url)))) continue;
    const before = masked.slice(0, a.index);
    const statement = before.search(AWAITED);
    if (statement === -1 || !startsStatement(before.slice(0, statement))) continue;
    // A goto of an expression that only starts with a literal.
    if (a.via === "goto" && !/^goto\s*\(\s*(["'`])\s*\1\s*[,)]/.test(masked.slice(a.index))) continue;
    const args = masked.indexOf("(", a.index);
    const from = args + argsAt(masked, args).length + 2;
    if (!ENDED.test(masked.slice(from))) continue;
    out.push({ route: a.route, from, to: blockEnd(masked, from) });
  }
  return out.sort((a, b) => a.from - b.from);
}

/**
 * mutation_not_allowed: acting on a mutating element of a visited route that is
 * not writable, or on a destructive name off a writable flow. A route the spec
 * arrived at counts as visited, except for an action on the writable page the
 * spec last settled on, with only calls since that stay there: saving there and
 * landing on a read-only page with a control of the same name writes only to the
 * first. After a click the spec may be on a page it never names, so an element
 * that no page named before the action has is refused when a read-only route has
 * it as a write.
 */
export function mutationViolation(code: string, ctx: Pick<RuleContext, "baseUrl" | "flow" | "flows">): RuleViolation | undefined {
  const masked = maskLiterals(code);
  const addresses = specAddresses(code, ctx.baseUrl);
  const opened = new Set([ctx.flow.route, ...addresses.filter((a) => a.via === "goto").map((a) => a.route)]);
  const visited = new Set([...opened, ...addresses.map((a) => a.route)]);
  const settled = settledAddresses(masked, addresses, ctx.flows);
  const locators = locatorNames(masked);
  const firstClick = masked.search(CLICK);
  const has = (f: Flow, t: ActedTarget): boolean => f.elements.some((e) => targetMatches(t, e));
  // Allowing a click-only page allows the clicks that lead to it, whatever the crawl saw them send.
  const wayIn = (t: ActedTarget): boolean =>
    ctx.flow.writable && !t.pattern && (ctx.flow.via?.clicks ?? []).some((c) => targetKey(c.role, c.name) === targetKey(t.role, t.name));
  const writes = (f: Flow, t: ActedTarget): boolean =>
    !f.writable && f.elements.some((e) => e.mutating && targetMatches(t, e) && !(e.sent !== undefined && wayIn(t)));
  const onWritablePage = (t: ActedTarget, use: number): boolean => {
    const page = settled.filter((a) => a.from <= use && use < a.to).at(-1);
    const rest = page && withoutStays(masked.slice(page.from, use), locators);
    if (!page || rest === undefined) return false;
    // The action has to be on `page` too: another page may be open beside it.
    const own = use === t.index ? /(?:(?<![\w$.])page|@)\s*\.\s*$/.test(rest) : t.receiver === "page" || locators.has(t.receiver);
    return own && ctx.flows.some((f) => f.route === page.route && f.writable && has(f, t));
  };
  const onUnnamedPage = (t: ActedTarget, use: number): boolean => {
    if (firstClick === -1 || firstClick >= use || masked[use] === " ") return false;
    const named = new Set(settled.filter((a) => a.from <= use && use < a.to).map((a) => a.route));
    return !ctx.flows.some((f) => named.has(f.route) && has(f, t));
  };
  for (const t of actedTargets(code)) {
    const line = lineAt(code, t.index);
    const written = ctx.flows.filter((f) => writes(f, t));
    if (written.some((f) => opened.has(f.route) || (visited.has(f.route) && !t.uses.every((use) => onWritablePage(t, use))))) {
      return { rule: "mutation_not_allowed", message: "the spec acts on a mutating element of a route outside allow_mutations", line };
    }
    if (!ctx.flow.writable && DESTRUCTIVE.test(t.name)) {
      return { rule: "mutation_not_allowed", message: "the spec acts on a destructive control and the target flow is not writable", line };
    }
    const reached = written[0];
    if (reached && t.uses.some((use) => onUnnamedPage(t, use))) {
      const writable = ctx.flows.find((f) => f.writable && has(f, t));
      const advice = writable ? `; if it means the writable ${writable.route}, assert that address with toHaveURL first` : "";
      return { rule: "mutation_not_allowed", message: `the spec acts on a mutating element of ${reached.route}, which it reaches by a click${advice}`, line };
    }
  }
  return undefined;
}

/** duplicate_flow: every route the candidate visits and every target it acts on is already addressed by an existing or accepted spec. */
export function duplicateViolation(code: string, ctx: Pick<RuleContext, "baseUrl" | "flow" | "existing" | "acceptedThisRun">): RuleViolation | undefined {
  const index = indexSpecs([...ctx.existing, ...ctx.acceptedThisRun], ctx.baseUrl);
  const { routes } = scanSpec({ path: "", text: code }, ctx.baseUrl);
  if (routes.some((r) => index.specsForRoute(r).length === 0)) return undefined;
  for (const t of actedTargets(code)) {
    const elements = ctx.flow.elements.filter((e) => targetMatches(t, e));
    const asked = elements.length > 0 ? elements : [{ role: t.role, name: t.name, mutating: false }];
    if (asked.some((e) => !index.addressesElement(e))) return undefined;
  }
  const first = code.search(/\bgoto\s*\(/);
  return { rule: "duplicate_flow", message: "every route and target in the spec is already covered by an existing spec", line: lineAt(code, Math.max(first, 0)) };
}

/**
 * no_assertion: no assertion after the first action is one a regression could
 * break. A title, `expect(true)`, `toBeDefined` on a locator, and anything
 * asserted before the first action only prove the page loaded.
 */
export function noAssertionViolation(code: string): RuleViolation | undefined {
  const steps = scanSteps(code);
  const action = steps.find((s) => s.kind === "action");
  if (!action) {
    const at = steps.find((s) => s.kind === "navigation") ?? steps[0];
    return { rule: "no_assertion", message: "the spec takes no action, so nothing it asserts can catch a regression", line: at?.startLine ?? 1 };
  }
  if (countingAssertions(steps).length > 0) return undefined;
  return {
    rule: "no_assertion",
    message: "no assertion after the first action checks a URL, visibility, text, value, count, checked state, attribute, or a response's status or JSON",
    line: action.startLine,
  };
}

/**
 * no_assertion, for a page only clicks found: the spec neither opens the page nor
 * checks that it got there, so it would be kept as the test of a page it may never
 * have reached. An address that fits another known page as well proves neither.
 */
export function arrivalViolation(code: string, { flow, flows, baseUrl }: Pick<RuleContext, "baseUrl" | "flow" | "flows">): RuleViolation | undefined {
  if (!flow.via) return undefined;
  const masked = maskLiterals(code);
  const reached = specAddresses(code, baseUrl).some(
    (a) =>
      a.route === flow.route &&
      (a.via === "arrival" || masked.startsWith("goto", a.index)) &&
      !flows.some((f) => f.route !== flow.route && (a.fits?.test(f.route) || a.fits?.test(f.url))),
  );
  if (reached) return undefined;
  return { rule: "no_assertion", message: `the spec never opens ${flow.route} or checks for an address that is only that page`, line: 1 };
}
