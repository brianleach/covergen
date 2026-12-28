# Per-repo requirements

Part of the [covergen](../README.md) docs. Related: [support matrix](SUPPORT.md), [configuration](configuration.md), [adding a runner](adding-a-runner.md).

Every runner must emit lcov. `preflight` tells you what is missing.

- **RSpec**: `bundle exec rspec --version` must work, a `Gemfile.lock` must exist
  in the repo cwd or root, and it must contain `simplecov-lcov`. Add it with
  `bundle add simplecov-lcov --group test` and paste the spec_helper snippet that
  preflight prints, which installs the lcov formatter when covergen sets
  `COVERAGE` and `SIMPLECOV_LCOV`. Set `command_prefix` (for example
  `["docker","compose","exec","-T","api"]`) when the suite runs in a container,
  or `["rbenv","exec"]` for a pinned Ruby.
- **Vitest**: `@vitest/coverage-v8` or `@vitest/coverage-istanbul` must be
  installed under the repo cwd or root. Dynamic-route paths are handled: the
  per-file coverage include is a glob, so covergen escapes segments like
  `[id]` before passing them, and targets under such a directory report
  coverage normally.
- **bun test**: `bun --version` must work, and line coverage is proven on bun
  1.4.5 or newer. An older bun gets a warning from report commands, and
  `audit --fix`, `audit --resume` and `audit --pr` refuse to edit tests unless
  `COVERGEN_ALLOW_UNPROVEN_COVERAGE=1` is set. Nothing else is needed; lcov is
  requested on the command line. bun has no coverage include flag, so covergen
  trims the lcov to the file under test after each gate run.
  In a workspace, give each package its own entry with its folder as `cwd`: bun
  reads `bunfig.toml` from the folder it runs in. A package with no test file
  yet is measured with every source at 0%, and `baseline`, `run` and `sweep`
  print one line naming the folder bun found no test file in, since tests kept
  in another folder are not counted for that entry. Behind a `command_prefix`
  such a package still fails with "no lcov".
- **Jest**: `node_modules/jest` must exist under the repo cwd or root. lcov is
  requested on the command line.
- **Go**: `go version` must report 1.22 or newer, `go vet` must build the
  configured `go.packages`, at least one `_test.go` file must exist under them,
  and a deep preflight ends with a real coverage run that selects no test, because
  a wrong package set is otherwise silent. See "The Go runner" below.
- **Rust**: `cargo llvm-cov --version` must answer, and a deep preflight ends with
  a real coverage run that selects no test. That last step is the one that
  matters: `--version` succeeds without the
  LLVM tools and only the real run fails. See "The Rust runner" below.
- **pytest**: the interpreter and `pytest` must answer `--version`, `pytest-cov`
  must be registered (`python -m pip install pytest pytest-cov`), and something
  must match `pytest.test_glob`. A deep preflight ends with a real coverage run that
  selects no tests, because a wrong `--cov` target is otherwise silent: it reports
  nothing, and then every candidate is rejected for adding no coverage. Set
  `pytest.command` for `uv` or `poetry`, `pytest.package` when the importable
  package is not the static prefix of `sources`. Coverage cannot be narrowed to
  one file here, so a run always measures the whole package.

- **node:test**: Node 22 or newer, `node_test.command` must answer `--version`,
  and something must match `node_test.test_glob`. A deep preflight ends with a
  real coverage run that selects no test. Node writes the lcov itself, so the
  repo needs nothing beyond tsx. See "The node:test runner" below.

Add `.covergen/` to your global gitignore. It holds per-repo state, the last run
report, and scratch coverage output.

## The Go runner

`go test -coverprofile` writes Go's own block profile rather than lcov, so
covergen converts it in process: no `gcov2lcov`, no extra tool in the repo. Each
`file:startLine.col,endLine.col numStmts count` block becomes a hit count on
every line it spans, and a line touched by more than one block takes the highest
count. **The figures are therefore statements-based**: a `func` signature line
counts as covered when the function ran, and a line carrying no statement is not
reported at all. It is the same number `go test -cover` prints, projected onto
lines, and it is comparable run to run, which is what the gate needs.

Three more things differ from the other runners:

- **Tests are selected by package, never by file.** A gate run over
  `foo_test.go` runs the package that file lives in. `-coverpkg` stays the
  configured `go.packages` whatever is being run, so a one-package gate run is
  comparable to the whole-suite baseline, and the delta is narrowed to the target
  file afterwards.
- **`gofmt` is a gate.** A candidate that is not gofmt formatted is rejected as
  `build_failed` before the suite runs, and the `gofmt -d` diff goes into the
  repair loop. Go projects treat unformatted code as a failure and so does this.
- **`-race` is on, for the gate runs only.** pass^k cannot see a data race: k
  runs on one idle machine all pass, and the same test fails the first time it
  shares a runner, which is a flake in the repo's CI rather than a rejection here.
  The detector is the only check that turns that into a failure at gate time, so
  the gate runs pay for it and the baselines, which measure coverage, do not. Set
  `go.race: false` per repo when the instrumented build is too slow to bear.

`sources` wants the shape below, because Go keeps its tests beside the code and
they would otherwise be offered as generation targets:

```yaml
repos:
  - name: daemon
    runner: go
    sources: ["**/*.go"]
    exclude: ["**/*_test.go"]
    go:
      packages: ["./..."]      # what is tested and what -coverpkg measures
      race: true               # -race on the gate runs, not on the baseline
      build_tags: ["integration"]
```

## The node:test runner

For a TypeScript project on node:test via tsx. Node 22 has the lcov reporter
built in, so a run is the repo's own command plus
`--experimental-test-coverage --test-reporter=lcov --test-reporter-destination=<file>`,
with a second reporter (`spec`, to stdout) so a failing test still reaches the
repair loop. `--enable-source-maps` is always passed, which is what maps
coverage back onto the `.ts` lines.

- **Narrowing.** On Node 22.5.0 and newer, coverage is narrowed with
  `--test-coverage-include` (the `coverage_include` globs, or the file under test
  on a gate run) and `--test-coverage-exclude` (`test_glob` plus `exclude`). On an
  older Node 22 the flags do not exist, so the lcov is filtered by the same
  globs after the run, the way the bun runner narrows it.
- **Paths are globs.** Node expands every test file argument as a glob, so a
  path such as `app/[id]/route.test.ts` is passed as `app/[[]id]/route.test.ts`.
- **Files with no test.** Node reports only modules a test loaded. A whole-project
  baseline adds the rest of the `coverage_include` globs at 0%, minus `exclude`,
  test files and `.d.ts` files, so `baseline` names a file with no test and `sweep`
  can write its first one. Those files are read, never imported.
- **Percentages count code lines only.** Node also has an entry for every comment,
  blank line, import and type declaration, and marks many as run once the file
  loads. Covergen drops them from every node-test report, so an existing repo's
  figure moves once without any test changing: `src/rates.ts` in
  `fixtures/node-test-min` went from 33.3% to 25.0%.
- **Functions nobody called stay uncovered.** On Node 25 and 26 a class makes Node
  report the bodies of functions above it as run once the file loads, though it
  counts 0 calls to them. Covergen goes by the call count.

## The Rust runner

`cargo llvm-cov --lcov --output-path <file>` writes lcov directly, so there is no
conversion step. Install it with:

```bash
cargo install cargo-llvm-cov
rustup component add llvm-tools-preview
```

On a distro-packaged cargo with no rustup, install the `llvm` package instead and
point the driver at it: `LLVM_COV=/usr/bin/llvm-cov
LLVM_PROFDATA=/usr/bin/llvm-profdata`. Preflight prints both routes, because
`cargo llvm-cov --version` answers with neither of them in place.

Four things differ from the other runners:

- **Tests live in the source file.** The default `spec_template` is the source path
  itself, and a candidate is appended as a `#[cfg(test)] mod tests` block, because
  that is the only way to reach a crate's private items. Set
  `spec_template: "tests/{base}.rs"` for a library whose convention is integration
  tests against the public API.
- **Test lines are stripped out of the lcov.** llvm-cov reports a `#[cfg(test)]`
  module as coverage of the file it sits in, so a candidate would otherwise "cover"
  its own test body and pass the gate on that alone. The runner removes every line
  inside a `#[cfg(test)]` region before anything reads the report, which is why the
  numbers here describe the code and not the tests.
- **Tests are selected by crate, never by file.** A gate run over a spec resolves
  the owning package through `cargo metadata` and runs `-p <package>`; a whole-suite
  run uses the crates in `cargo.packages`, each as `-p <crate>`, and `--workspace`
  only when that list is empty. Setting it is how a workspace with a red test in a
  crate nobody sweeps keeps its baseline: without it the baseline runs that crate,
  and a failing test there used to be the whole run's problem. A failing test the
  baseline does hit is now a warning naming the crate, not a dead run, and the
  baseline pass adds `--no-fail-fast` so one failure does not hide the crates
  behind it. `wholeProject` needs no flag: llvm-cov reports everything
  compiled into the test binaries, loaded by a test or not.
- **Mutants are limited to what still compiles.** Comparison flips, boolean swaps,
  `&&`/`||` swaps and a negated `if` header are applied; incremented integer
  literals are not, because `255u8 + 1` is a deny-by-default overflow lint rather
  than a test result, and `return` values are not, because Rust has no universal
  empty value to substitute. A mutant rustc rejects anyway (a comparison flip inside
  a generic) counts as not applicable, not as killed.

`rustfmt` is not enforced the way `gofmt` is for Go. Add it as a validate command
when the repo expects it:

```yaml
repos:
  - name: engine
    runner: cargo
    sources: ["crates/**/src/**/*.rs"]
    validate: [["cargo", "fmt", "--check"], ["cargo", "clippy", "--", "-D", "warnings"]]
    cargo:
      packages: ["engine-core", "engine-cli"]
      test_args: ["--test-threads=1"]
```
