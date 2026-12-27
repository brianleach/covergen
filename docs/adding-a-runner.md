# Adding a runner

Part of the [covergen](../README.md) docs. Related: [contributing](../CONTRIBUTING.md), [per-repo requirements](runners.md).

1. Add the name to `RunnerName` in `src/types.ts` and to `runnerNames` in
   `src/config.ts`, and give it a default `spec_template`. A language whose tests
   live in the source file (Rust) points that template at the source path and
   filters its own test lines out of the lcov, as `src/runners/cargo.ts` does.
2. Implement the `Runner` interface in `src/runners/<name>.ts`: `name`,
   `preflight(repo)`, `run(repo, opts)` and `specPathFor(repo, relSource)`.
   Follow the existing runners: shell out through `runCommand` with an argv
   array, never a shell string, and honor `repo.commandPrefix` via `withPrefix`.
3. lcov is the contract. Ask the runner for a per-run directory from
   `coverageOutDir(repo)`, tell the tool to write lcov there, and return the
   resolved path as `lcovPath` on the `RunResult`. A missing lcov is not a test
   failure: keep the exit code and leave `lcovPath` undefined so the caller can
   report it. Honor `opts.wholeProject`: when it is set the lcov must list every
   file the repo's coverage config matches, including files no test loaded, because
   that is how a file with no spec at all becomes a target. When it is not set,
   report only what the run touched.
4. `preflight` must throw an Error whose message names the repo or cwd, says what
   is missing, and gives the exact command that fixes it. The RSpec runner also
   prints the spec_helper snippet the repo has to adopt. Preflight should be
   cheap: a version check and a file existence check, not a test run.
5. Register the runner in `src/runners/index.ts` and export its factory.
6. Add `src/runners/<name>.test.ts` alongside, using the injectable `ExecFn` the
   other runner tests use.
