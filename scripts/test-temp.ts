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
      remove();
      process.exit(128 + constants.signals[signal]);
    });
  }
  return remove;
}
