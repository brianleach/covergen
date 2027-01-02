/**
 * Cooperative abort, so a killed run loses only the work that was in flight.
 *
 * SIGINT, SIGTERM, SIGHUP and SIGQUIT terminate the process by default: no finally
 * block runs, so the spec the gate had spliced in stays spliced, a mutant stays in the source
 * file, and the run never writes its report. A sweep spends tens of minutes and
 * hundreds of thousands of tokens before that happens, and everything it has
 * already accepted is on disk and worth keeping. Installing a handler turns the
 * signal into a flag the pipeline checks between candidates, after putting the
 * guarded files back synchronously, which is the only kind of write that can be
 * trusted inside a signal handler.
 *
 * Every temporary change to the checkout goes through `plant`: the check for a
 * signal, the guard and the write are one synchronous step, so a file is either
 * guarded or untouched, and nothing is planted once a signal has arrived.
 * `stoppable` and `stoppableGenerators` end the run at the next test run or model
 * call by throwing `Stopped`, which unwinds through every put-back on the way.
 *
 * A second signal is taken literally: the handlers come off and the signal is
 * re-raised, so the default action applies. The one exception is `hold`, for the
 * git steps that open a pull request, which must end with the checkout back.
 * Tests drive this with a fake source and must never send that second signal
 * through the real process.
 */

import { chmodSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { constants } from "node:os";
import type { Generator } from "./generate.js";
import type { Runner } from "./types.js";

/** POSIX convention: killed by a signal, 128 + SIGINT. */
export const EXIT_ABORTED = 130;

/** The same convention for each signal: 130 for SIGINT, 143 for SIGTERM, 129 for SIGHUP, 131 for SIGQUIT. */
export const signalExitCode = (signal: NodeJS.Signals): number => 128 + constants.signals[signal];

const SIGNALS: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP", "SIGQUIT"];

/** A file the run is in the middle of changing, with the bytes to put back. */
export interface Guarded {
  path: string;
  /**
   * Undefined means the file did not exist before, so rolling back deletes it.
   * Bytes rather than text for a file read from disk: decoding one that is not
   * UTF-8 loses what it held.
   */
  original: string | Buffer | undefined;
  /** Permission bits, for a file that has to be created again. */
  mode?: number;
  /** What the run wrote there. When set, a file that holds anything else was edited by someone and is left alone. */
  planted?: Buffer;
  /**
   * For a spec a person may save while a test is being tried in it: the whole
   * file with that test, and what takes a version the test cannot be taken out of.
   */
  spliced?: { content: string; aside: (saved: Buffer) => void };
}

/** Where the handlers are installed. `process` in production, a fake in tests. */
export interface SignalSource {
  on(signal: NodeJS.Signals, handler: (signal: NodeJS.Signals) => void): unknown;
  off(signal: NodeJS.Signals, handler: (signal: NodeJS.Signals) => void): unknown;
}

export interface AbortWatch {
  /** True once a signal has arrived. Checked between candidates and targets. */
  aborted(): boolean;
  /** The signal that arrived, for the report. */
  signal(): NodeJS.Signals | undefined;
  /** Throw `Stopped` once a signal has arrived. */
  check(): void;
  /** Put files at risk until the returned function is called. On a signal the newest go back first. */
  guard(files: Guarded[]): () => void;
  /** Until the returned function is called, a further signal calls `again` instead of ending the process. */
  hold(again: () => void): () => void;
  /** Remove the handlers. Always call this, or every run leaves one behind. */
  release(): void;
}

/** A signal asked the run to stop. */
export class Stopped extends Error {
  readonly signal: NodeJS.Signals;

  constructor(signal: NodeJS.Signals) {
    super(`stopped by ${signal}`);
    this.name = "Stopped";
    this.signal = signal;
  }
}

/** True when the file holds exactly `content`, or is absent when that is undefined. */
export function holds(path: string, content: string | Buffer | undefined): boolean {
  if (content === undefined) return !existsSync(path);
  try {
    return readFileSync(path).equals(Buffer.from(content));
  } catch {
    return false;
  }
}

/** A file as it is now, ready to guard. `original` is undefined when there is none. */
export function snapshot(path: string): Guarded & { original: Buffer | undefined } {
  if (!existsSync(path)) return { path, original: undefined };
  return { path, original: readFileSync(path), mode: statSync(path).mode & 0o7777 };
}

/**
 * What was saved over a file with a test in it, without that test. Only the
 * test's exact bytes are taken out: any nearer guess would leave a test behind
 * or take something of the person's. Undefined when that cannot be done.
 */
function withoutTest(file: Guarded, tried: string, saved: Buffer): Buffer | undefined {
  // One character per byte, so what is not UTF-8 comes through.
  const text = (content: string | Buffer): string => Buffer.from(content).toString("latin1");
  const was = text(file.original ?? "");
  const withTest = text(tried);
  const now = text(saved);
  const shorter = Math.min(was.length, withTest.length);
  let head = 0;
  while (head < shorter && was[head] === withTest[head]) head += 1;
  let tail = 0;
  while (tail < shorter - head && was.at(-1 - tail) === withTest.at(-1 - tail)) tail += 1;
  const test = withTest.slice(head, withTest.length - tail);
  const at = now.indexOf(test);
  if (at < 0 || now.includes(test, at + 1)) return undefined;
  return Buffer.from(now.slice(0, at) + was.slice(head, was.length - tail) + now.slice(at + test.length), "latin1");
}

/** Synchronous, so a second signal cannot end the process halfway through the write. */
export function putBack(file: Guarded): void {
  if (file.spliced && existsSync(file.path) && !holds(file.path, file.spliced.content) && !holds(file.path, file.original)) {
    const saved = readFileSync(file.path);
    const rest = withoutTest(file, file.spliced.content, saved);
    // A new spec with nothing but blank lines beside the test was not anybody's file.
    if (rest !== undefined && (file.original !== undefined || rest.toString("latin1").trim() !== "")) {
      writeFileSync(file.path, rest);
      return;
    }
    // Put aside first: if that fails, the file stays as it was saved and nothing is lost.
    if (rest === undefined) file.spliced.aside(saved);
  }
  if (file.planted !== undefined && !holds(file.path, file.planted)) return;
  if (file.original === undefined) {
    rmSync(file.path, { force: true });
    return;
  }
  writeFileSync(file.path, file.original);
  if (file.mode !== undefined && (statSync(file.path).mode & 0o7777) !== file.mode) chmodSync(file.path, file.mode);
}

export function rollback(files: Guarded[]): void {
  for (const file of files) {
    try {
      putBack(file);
    } catch {
      // Best effort by definition: the process is on its way out and there is
      // nowhere useful to report to.
    }
  }
}

export interface Planted {
  /** Put the file back as it was. */
  undo(): void;
  /** Leave the change in place, no longer guarded. */
  keep(): void;
}

/**
 * Change a file for a while: `content` goes in, or the file goes away when that is
 * undefined. Throws `Stopped` instead once a signal has arrived.
 */
export function plant(watch: AbortWatch, file: Guarded, content: string | Buffer | undefined): Planted {
  watch.check();
  const keep = watch.guard([file]);
  let undone = false;
  const undo = (): void => {
    // Once: what the file holds after that is not this change's to take out.
    if (undone) return;
    undone = true;
    try {
      // After a signal the handler has already put the file back, so anything but
      // the planted content is an edit made since.
      if (!watch.aborted() || holds(file.path, content)) putBack(file);
    } finally {
      keep();
    }
  };
  try {
    if (content === undefined) rmSync(file.path);
    else writeFileSync(file.path, content);
  } catch (err) {
    undo();
    throw err;
  }
  return { undo, keep };
}

/** A runner that starts nothing after a signal, and never returns a result a signal may have spoiled. */
export function stoppable(runner: Runner, watch: AbortWatch): Runner {
  const around = async <T>(work: () => Promise<T>): Promise<T> => {
    watch.check();
    try {
      return await work();
    } finally {
      // A failure too: the file the signal took away may be why the run failed.
      watch.check();
    }
  };
  return {
    ...runner,
    preflight: (...args) => around(() => runner.preflight(...args)),
    run: (...args) => around(() => runner.run(...args)),
  };
}

type AnyGenerator = Pick<Generator, "continueChat"> & Partial<Pick<Generator, "generate">>;

/** Both generators of a run, making no model call after a signal. One used for both jobs stays one, since its tokens are counted once. */
export function stoppableGenerators<T extends AnyGenerator, G extends { generator: T; repairer: T }>(gens: G, watch: AbortWatch): G {
  const generator = stoppableGenerator(gens.generator, watch);
  return { ...gens, generator, repairer: gens.repairer === gens.generator ? generator : stoppableGenerator(gens.repairer, watch) };
}

function stoppableGenerator<T extends AnyGenerator>(generator: T, watch: AbortWatch): T {
  const generate = generator.generate?.bind(generator);
  const continueChat = generator.continueChat.bind(generator);
  return {
    ...generator,
    ...(generate && {
      generate: async (...args: Parameters<typeof generate>) => {
        watch.check();
        return generate(...args);
      },
    }),
    continueChat: async (...args: Parameters<typeof continueChat>) => {
      watch.check();
      return continueChat(...args);
    },
  };
}

export function watchForAbort(source: SignalSource = process): AbortWatch {
  let hit: NodeJS.Signals | undefined;
  let guarded: Guarded[][] = [];
  let held: (() => void) | undefined;
  const release = (): void => {
    for (const signal of SIGNALS) source.off(signal, handler);
  };
  function handler(signal: NodeJS.Signals): void {
    if (hit) {
      if (held) return held();
      release();
      process.kill(process.pid, signal);
      return;
    }
    hit = signal;
    // Newest first: a bug planted in a file that already holds a candidate goes
    // back to the candidate, and then the file goes back to how it was found.
    rollback(guarded.reverse().flat());
    guarded = [];
  }
  for (const signal of SIGNALS) source.on(signal, handler);
  return {
    aborted: () => hit !== undefined,
    signal: () => hit,
    check: () => {
      if (hit) throw new Stopped(hit);
    },
    guard: (files) => {
      guarded.push(files);
      return () => {
        guarded = guarded.filter((group) => group !== files);
      };
    },
    hold: (again) => {
      held = again;
      return () => {
        held = undefined;
      };
    },
    release,
  };
}

/** Run under the caller's watch, or under one of its own that comes off at the end. */
export async function watched<T>(given: AbortWatch | undefined, run: (watch: AbortWatch) => Promise<T>): Promise<T> {
  if (given) return run(given);
  const watch = watchForAbort();
  try {
    return await run(watch);
  } finally {
    watch.release();
  }
}
