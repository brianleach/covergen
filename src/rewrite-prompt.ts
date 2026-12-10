/**
 * The prompt and the candidate for rewriting one weak existing case.
 *
 * The unit prompt asks for a test that reaches lines nothing runs yet. A rewrite
 * is the opposite job: the case already runs its lines and checks nothing, so
 * the model gets that case, the rule that fired, the planted bugs it let
 * through, and the instruction to return the same case under the same name,
 * checking the result. The blocks keep the unit prompt's cache tiers:
 *
 *   stable      role, idiom pack, rules, the rewrite rules. Identical for a run.
 *   semiStable  every source file the case covers, then the whole spec file.
 *   volatile    the one case, its evidence, and what it let through.
 *
 * A rewrite has no segment, so generation never calls `Generator.generate`: it
 * opens the chat with `continueChat([], volatile, system)`, as explore does.
 */

import type { AuditedCase } from "./audit.js";
import { extractCode, hashCode, shortId, type Generator } from "./generate.js";
import { numberLines } from "./prompt.js";
import type { RewriteStatus } from "./rewrite-gate.js";
import type { PromptBlocks, PromptMessage, RunnerName } from "./types.js";

/** One planted bug, by the id the audit recorded, with the words mutate.ts describes it in. */
export interface PlantedBug {
  id: string;
  line: number;
  description: string;
}

export interface RewritePromptArgs {
  /** Idiom pack markdown, verbatim. */
  idiomPack: string;
  /** Rendered rules registry, from rules.ts. */
  rulesText: string;
  runner: RunnerName;
  /** Spec file the case lives in, relative to the repo cwd. */
  spec: string;
  /** The whole spec file as it is now. */
  specText: string;
  /** The audited case, with the evidence the audit recorded for it. */
  target: AuditedCase;
  /** Lines of the case in the spec file as it is now, 1-based and inclusive. */
  span: { start: number; end: number };
  /** Every source file the case covers, whole. */
  sources: readonly { path: string; text: string }[];
  /** Planted bugs the case still passed with. */
  survivors: readonly PlantedBug[];
}

/** The fixed first line of the volatile block. A replayed generator keys on it. */
export const caseLine = (name: string, spec: string, span: { start: number; end: number }): string =>
  `Case to rewrite: "${name}" in ${spec}, lines ${span.start} to ${span.end}.`;

/** Source files named by `path:line` keys, in first-seen order. */
export function coveredPaths(covered: readonly string[]): string[] {
  return [...new Set(covered.map((k) => k.slice(0, k.lastIndexOf(":"))))];
}

/** Covered keys as `path: 3, 4, 9`, one file per line. */
function coveredText(covered: readonly string[]): string {
  const byPath = new Map<string, string[]>();
  for (const key of covered) {
    const at = key.lastIndexOf(":");
    const path = key.slice(0, at);
    byPath.set(path, [...(byPath.get(path) ?? []), key.slice(at + 1)]);
  }
  return byPath.size > 0 ? [...byPath].map(([path, lines]) => `- ${path}: ${lines.join(", ")}`).join("\n") : "- (not recorded)";
}

export function buildRewriteBlocks(args: RewritePromptArgs): PromptBlocks {
  const { runner, spec, target, span } = args;

  const stable = [
    `You rewrite one existing test case so that it checks what it runs. The repository runs its tests with ${runner}. The case you are given already executes code under test but asserts nothing a bug in that code could break.`,
    "",
    args.idiomPack.trim().length > 0
      ? ["Repository test conventions (follow them exactly):", "", args.idiomPack.trim()].join("\n")
      : "There is no idiom pack for this repository. Follow the conventions visible in the spec file below.",
    "",
    args.rulesText,
    "",
    "Rewrite rules:",
    "- Keep the case's exact name, character for character, and its place in the file. Every later run selects the case by that name.",
    "- Return that one case and nothing else: no other case, no imports, no describe wrapper, no file.",
    "- Use only what the spec file already imports or declares. The whole file is shown; nothing can be added outside the case.",
    "- Assert on the observable result of the lines the case runs: the value returned, the error raised, the record written, the collaborator called.",
    "- Keep every behavior the case already exercises: every call and every input it makes now stays, so every line it covers is still covered.",
    "- The gate plants bugs in the lines the case covers and re-runs it. A rewrite that still passes with a bug planted is rejected, and so is one that lets through a bug the original caught.",
    "- No new helpers, builders or wrapper functions. Inline what the case needs.",
    "- Keep it the length a reviewer would write by hand.",
    "",
    "Output format:",
    "- Return exactly one fenced code block and nothing else. No preamble, no explanation, no second block.",
    "- Do not include the line numbers shown in the listings; they are a reading aid only.",
    ...(runner === "go" ? ["- The code must be gofmt formatted: tabs for indentation, one statement per line."] : []),
  ].join("\n");

  const sourceBlocks = args.sources.flatMap((s) => [
    `Code under test: ${s.path} (line numbers added for reference).`,
    "",
    "```",
    numberLines(s.text),
    "```",
    "",
  ]);
  const semiStable = [
    ...sourceBlocks,
    `The whole spec file ${spec} (line numbers added for reference). Only the one case below changes:`,
    "",
    "```",
    numberLines(args.specText),
    "```",
  ].join("\n");

  const caseText = args.specText
    .split(/\r?\n/)
    .slice(span.start - 1, span.end)
    .join("\n");
  const flags = target.flags.length > 0 ? target.flags.join(", ") : target.verdict;
  const volatile = [
    caseLine(target.case, spec, span),
    "",
    "```",
    numberLines(caseText, span.start),
    "```",
    "",
    `Audit flags: ${flags}.`,
    ...(target.reason ? [`The static rule that fired: ${target.reason}.`] : []),
    `It caught ${target.caught} of the ${target.planted} bugs planted in the lines it covers.`,
    "",
    "Lines it covers:",
    coveredText(target.covered ?? []),
    "",
    "Planted bugs it still passed with:",
    args.survivors.length > 0 ? args.survivors.map((b) => `line ${b.line}: ${b.description}`).join("\n") : "(none recorded)",
    "",
    `Rewrite "${target.case}" so it fails on each of those bugs. Return the whole case, same name, in one fenced code block and nothing else.`,
  ].join("\n");

  return { stable, semiStable, volatile };
}

/** A rewrite of one case, shaped so repairLoop can continue its chat. */
export interface RewriteCandidate {
  id: string;
  /** Normalized hash of the code, used for dedup. */
  hash: string;
  spec: string;
  caseName: string;
  /** The rewritten case. Empty when the reply held no single fenced block. */
  code: string;
  status: RewriteStatus | "generated" | "frozen";
  attempts: number;
  lastError?: string;
  history: PromptMessage[];
  system: Pick<PromptBlocks, "stable" | "semiStable">;
  /** Planted bugs the original caught, for the kills_lost repair message. */
  originalCaught?: PlantedBug[];
}

/**
 * Ask any backend for one rewrite. A reply with no fenced block, or several,
 * is a frozen candidate carrying the reason, as a repair round treats it.
 */
export async function generateRewriteCandidate(
  generator: Pick<Generator, "continueChat">,
  blocks: PromptBlocks,
  target: { spec: string; case: string },
): Promise<RewriteCandidate> {
  const system = { stable: blocks.stable, semiStable: blocks.semiStable };
  const reply = await generator.continueChat([], blocks.volatile, system);
  const base = {
    id: shortId(),
    spec: target.spec,
    caseName: target.case,
    attempts: 1,
    history: [
      { role: "user" as const, content: blocks.volatile },
      { role: "assistant" as const, content: reply },
    ],
    system,
  };
  try {
    const code = extractCode(reply);
    return { ...base, hash: hashCode(code), code, status: "generated" };
  } catch (err) {
    // Hash the reply, so two different failures are not deduped into one.
    return { ...base, hash: hashCode(reply), code: "", status: "frozen", lastError: err instanceof Error ? err.message : String(err) };
  }
}
