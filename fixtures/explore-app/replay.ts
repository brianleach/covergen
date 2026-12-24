/**
 * A generator that replays canned replies instead of calling a model, for the
 * explore demo and its test only. A reply is `replies/<slug>.<round>.md`: the
 * slug is the target route as a spec file name would spell it (`/` is `home`,
 * `/notes/:id` is `notes-id`), round 1 is the first ask and each repair round
 * adds one. A round with no file repeats the last one there is, which is what
 * a model that cannot fix a spec does.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

type Message = { role: "user" | "assistant"; content: string };

const REPLIES = join(import.meta.dirname, "replies");

export function slugOf(route: string): string {
  return route.split("/").filter(Boolean).map((s) => s.replace(/^:/, "")).join("-") || "home";
}

export interface ReplayCall {
  route: string;
  round: number;
  /** What this round was asked: the flow prompt, then each repair message. */
  message: string;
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
      const route = first.match(/^Target flow: (\/\S*?)(?: \(title|\.$)/m)?.[1];
      if (!route) throw new Error("replay: the prompt names no target flow");
      const round = history.filter((m) => m.role === "assistant").length + 1;
      calls.push({ route, round, message: userMessage });
      for (let r = round; r >= 1; r--) {
        const file = join(dir, `${slugOf(route)}.${r}.md`);
        if (existsSync(file)) return readFileSync(file, "utf8");
      }
      throw new Error(`replay: no canned reply for ${route}`);
    },
  };
}
