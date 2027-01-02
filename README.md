# covergen

[![ci](https://github.com/brianleach/covergen/actions/workflows/ci.yml/badge.svg)](https://github.com/brianleach/covergen/actions/workflows/ci.yml)

**Generated tests have to catch a bug to get in.**

covergen is a command line tool that writes unit tests for code nothing tests
yet. It points at a repo, finds the uncovered lines, asks Claude for candidate
tests, and throws away every candidate that does not earn its place. No model
ever runs in CI: what survives is committed and reviewed like any other code.

The [project page](https://brianleach.github.io/covergen/) shows it in thirty
seconds. The design follows the published work on Uber AutoCover, Meta
TestGen-LLM and CoverUp: see the [design notes](https://github.com/brianleach/covergen/blob/main/docs/DESIGN.md).

## What gets accepted, and what does not

Say this function has no test:

```ts
export function shippingFee(total: number): number {
  if (total >= 50) return 0;
  return 5;
}
```

Rejected. It runs the code and raises coverage, but it would pass whatever fee
came back:

```ts
test("computes a fee", () => {
  expect(shippingFee(60)).toBeDefined();
});
```

Accepted. Change `>=` to `>`, or either return value, and it fails:

```ts
test("ships free from 50 up", () => {
  expect(shippingFee(50)).toBe(0);
  expect(shippingFee(49)).toBe(5);
});
```

A candidate is kept only if it does all of this:

1. Breaks none of the static rules: no sleeps, no real network, no real clock, no
   skipped tests, no assertions that cannot fail.
2. Builds, and passes 3 times in a row by default.
3. Covers a line nothing covered before, and loses none.
4. Passes the repo's own `validate` commands, such as typecheck and lint.
5. Catches bugs that covergen plants, one at a time, in the lines it covers.

A candidate that fails can be repaired, up to 3 rounds. After that it is dropped
and never generated again. More in
[how covergen chooses and accepts tests](https://github.com/brianleach/covergen/blob/main/docs/what-gets-accepted.md).

## Install

```bash
npm i -g covergen
covergen --help
```

You need Node 22 or newer. Tests are generated on your Claude Code subscription by
default. An Anthropic API key or a local model works too: see
[choosing a generator](https://github.com/brianleach/covergen/blob/main/docs/configuration.md#choosing-a-generator).

## Quick start

Get the example config and point its entries at your checkouts. Each `root` is a
path relative to the config file:

```bash
curl -o covergen.yaml https://raw.githubusercontent.com/brianleach/covergen/main/covergen.example.yaml
$EDITOR covergen.yaml
```

One entry is enough to start:

```yaml
repos:
  - name: node-api
    root: ../node-api
    runner: vitest
    sources: ["src/**/*.ts"]
    validate: [["npm", "run", "typecheck"]]
```

Then check the setup, look at what is worth testing, and try one file:

```bash
covergen preflight --repo node-api          # says what is missing, and how to fix it
covergen baseline  --repo node-api          # ranks the files most worth a test
covergen run --repo node-api --file src/foo.ts --dry-run
```

`preflight` and `baseline` never call a model. `run` does. With `--dry-run` it
gates everything and writes no spec file. Drop the flag to keep the accepted tests
in your checkout, uncommitted.

The [getting started guide](https://github.com/brianleach/covergen/blob/main/docs/getting-started.md) covers adding a repo step by
step, working from a checkout, and trying covergen on its own source.

## Main commands

| Command | What it does |
|---|---|
| `covergen run` | Generates tests for the source files you name |
| `covergen sweep` | Picks the most valuable files in a repo, or in every repo with `--all`. `--pr` opens draft PRs |
| `covergen preflight` | Checks that a repo's test runner and coverage work |
| `covergen baseline` | Prints coverage and the highest-value targets |
| `covergen audit` | Judges the tests a repo already has. `--fix` rewrites the weak ones, `--gaps` lists bugs the whole suite misses (with `--changed-since <ref>`, only in what a branch changed), `--gaps --fix` adds a test for each (with `--changed-since <ref>`, for the changed lines no test runs too), and `--gaps --fix --pr` opens a draft PR for them (with `--changed-since <ref>`, into your branch) |
| `covergen explore` | Crawls a live web app and writes Playwright specs for flows no spec covers |
| `covergen compare` | Runs the same files through two or more generators and compares the results |
| `covergen pr` | Opens the draft PR for a run that ended without one |

Only `sweep --pr`, `audit --pr` and `pr --from` ever push a branch or open a PR.
Every other command leaves its work in the checkout. All flags and exit codes are
in the [command reference](https://github.com/brianleach/covergen/blob/main/docs/commands.md).

## Supported runners

covergen uses the repo's own test runner and reads the lcov coverage it produces.

| Language | Runners |
|---|---|
| TypeScript and JavaScript | `vitest`, `jest`, `bun`, `node-test` |
| Python | `pytest` |
| Go | `go` |
| Rust | `cargo` |
| Ruby | `rspec` |

Some need a coverage package installed first, and `preflight` tells you which. See
the [per-repo requirements](https://github.com/brianleach/covergen/blob/main/docs/runners.md) and the
[support matrix](https://github.com/brianleach/covergen/blob/main/docs/SUPPORT.md), which gives the evidence and the known gaps for
each runner.

## What the gate does not prove

The gate proves that a test runs the code and notices when it breaks. It does not
prove that the test describes the behavior you want. A test that pins down
today's bug will block the fix, so the last check is a person:

- **Read the assertions.** They should state intended behavior, not whatever the
  code does today.
- **Check what is mocked.** Mocks should stand in for collaborators, not for the
  thing under test.
- **Read the "Planted bugs caught" column in the report.** `1/5` is a weaker
  signal than `5/5`.

Planted bugs are small one-line edits, a handful per test. Catching them does not
mean the test would catch every bug.

## Documentation

- [Getting started](https://github.com/brianleach/covergen/blob/main/docs/getting-started.md): install, first run, adding a repo
- [Commands](https://github.com/brianleach/covergen/blob/main/docs/commands.md): every flag, and exit codes
- [Audit](https://github.com/brianleach/covergen/blob/main/docs/audit.md): judging and fixing existing tests, with demos that need
  no model
- [Explore mode](https://github.com/brianleach/covergen/blob/main/docs/explore-mode.md): end to end specs for a live app
- [Configuration](https://github.com/brianleach/covergen/blob/main/docs/configuration.md): every key in `covergen.yaml`, generators,
  and where the API key lives
- [Per-repo requirements](https://github.com/brianleach/covergen/blob/main/docs/runners.md): what each runner needs
- [Reading a run](https://github.com/brianleach/covergen/blob/main/docs/reading-a-run.md): the report, rejection reasons and state
  files
- [Unattended sweeps](https://github.com/brianleach/covergen/blob/main/docs/unattended-sweeps.md): ceilings, draft PRs, and
  stopping a run safely
- [Scheduled local runs](https://github.com/brianleach/covergen/blob/main/docs/scheduled-runs.md): the nightly script
- [Troubleshooting](https://github.com/brianleach/covergen/blob/main/docs/troubleshooting.md)
- [Results so far](https://github.com/brianleach/covergen/blob/main/docs/results.md): measured on six private repos
- [Adding a runner](https://github.com/brianleach/covergen/blob/main/docs/adding-a-runner.md) and [development](https://github.com/brianleach/covergen/blob/main/docs/development.md)

## License

MIT. See [LICENSE](https://github.com/brianleach/covergen/blob/main/LICENSE).
