/**
 * One temp folder per test run. Tests make theirs with `tmpdir()`, which reads
 * TMPDIR, so everything they leave is in here and goes with it: passed, failed or
 * stopped by a signal.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";

export default function setup(): () => void {
  const dir = mkdtempSync(join(tmpdir(), "covergen-tests-"));
  process.env.TMPDIR = dir;
  // A process a test left behind can still be writing, hence the retries. What cannot be removed fails the run.
  const remove = (): void => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.once(signal, () => {
      // A worker still exiting can keep a file open; cleanup is best effort here
      // so a failed remove cannot replace the signal's exit code with 1.
      try {
        remove();
      } catch {
        // The OS temp directory cleans up what is left.
      }
      process.exit(128 + constants.signals[signal]);
    });
  }
  // An uncaught error ends the process without running the returned teardown.
  process.once("exit", () => {
    try {
      remove();
    } catch {
      // Best effort on the way out.
    }
  });
  return remove;
}
