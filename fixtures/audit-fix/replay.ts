/**
 * A generator that replays canned replies instead of calling a model, for the
 * audit fix demo and its test only. A reply is `replies/<slug>.<round>.md`: the
 * slug is the case name in lower case with every run of other characters
 * turned into one `-` ("ships a large cart for free" is
 * `ships-a-large-cart-for-free`), round 1 is the first ask and each repair
 * round adds one. A round with no file repeats the last one there is, which is
 * what a model that cannot fix a case does.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

type Message = { role: "user" | "assistant"; content: string };

const REPLIES = join(import.meta.dirname, "replies");

export function slugOf(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}

export interface ReplayCall {
  case: string;
  round: number;
  /** The first line of the repair message a round after the first answers. */
  repair?: string;
}

export function replayGenerator(dir = REPLIES): {
  continueChat(history: Message[], userMessage: string): Promise<string>;
  calls: ReplayCall[];
} {
  const calls: ReplayCall[] = [];
  return {
    calls,
    async continueChat(history, userMessage) {
      const first = history[0]?.content ?? userMessage;
      const name = first.match(/^Case to rewrite: "(.+?)" in /m)?.[1];
      if (!name) throw new Error("replay: the prompt names no case to rewrite");
      const round = history.filter((m) => m.role === "assistant").length + 1;
      calls.push({ case: name, round, ...(round > 1 ? { repair: userMessage.split("\n")[0] } : {}) });
      for (let r = round; r >= 1; r--) {
        const file = join(dir, `${slugOf(name)}.${r}.md`);
        if (existsSync(file)) return readFileSync(file, "utf8");
      }
      throw new Error(`replay: no canned reply for "${name}"`);
    },
  };
}
