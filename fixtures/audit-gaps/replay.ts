/**
 * A generator that replays a canned reply instead of calling a model, for the
 * gaps demo and its test only. A reply is `replies/<slug>.md`: the slug is the
 * first line of the prompt after "Bug to catch: ", in lower case with every run
 * of other characters turned into one `-` ("line 5 of src/parking.ts, numeric:
 * 20 to 21." is `line-5-of-src-parking-ts-numeric-20-to-21`).
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const REPLIES = join(import.meta.dirname, "replies");

export function slugOf(bug: string): string {
  return bug.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

export function replayGenerator(dir = REPLIES): {
  continueChat(history: unknown[], userMessage: string): Promise<string>;
  /** The bug each call asked about, in order. */
  calls: string[];
} {
  const calls: string[] = [];
  return {
    calls,
    async continueChat(_history, userMessage) {
      const bug = userMessage.match(/^Bug to catch: (.+)$/m)?.[1];
      if (!bug) throw new Error("replay: the prompt names no bug to catch");
      calls.push(bug);
      const file = join(dir, `${slugOf(bug)}.md`);
      if (!existsSync(file)) throw new Error(`replay: no canned reply for "${bug}"`);
      return readFileSync(file, "utf8");
    },
  };
}
