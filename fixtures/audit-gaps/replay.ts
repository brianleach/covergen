/**
 * A generator that replays a canned reply instead of calling a model, for the
 * gaps demo and its test only. A reply is `replies/<slug>.md`: the slug is the
 * first line of the prompt after "Bug to catch: ", in lower case with every run
 * of other characters turned into one `-` ("line 5 of src/parking.ts, numeric:
 * 20 to 21." is `line-5-of-src-parking-ts-numeric-20-to-21`). A repair round
 * carries the prompt in its history, and its reply is `<slug>.<n>.md`, where n
 * counts the replies to that prompt so far, this one included.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const REPLIES = join(import.meta.dirname, "replies");

export function slugOf(bug: string): string {
  return bug.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

export function replayGenerator(dir = REPLIES): {
  continueChat(history: { role: string; content: string }[], userMessage: string): Promise<string>;
  /** The bug each call asked about, in order. */
  calls: string[];
} {
  const calls: string[] = [];
  return {
    calls,
    async continueChat(history, userMessage) {
      const prompt = history.find((m) => m.role === "user")?.content ?? userMessage;
      const bug = prompt.match(/^Bug to catch: (.+)$/m)?.[1];
      if (!bug) throw new Error("replay: the prompt names no bug to catch");
      calls.push(bug);
      const reply = history.filter((m) => m.role === "assistant").length + 1;
      const file = join(dir, `${slugOf(bug)}${reply === 1 ? "" : `.${reply}`}.md`);
      if (!existsSync(file)) throw new Error(`replay: no canned reply ${reply} for "${bug}"`);
      return readFileSync(file, "utf8");
    },
  };
}
