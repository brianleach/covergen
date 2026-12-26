# covergen

[![ci](https://github.com/brianleach/covergen/actions/workflows/ci.yml/badge.svg)](https://github.com/brianleach/covergen/actions/workflows/ci.yml)

What it is, in thirty seconds: https://brianleach.github.io/covergen/

Coverage-gated LLM test generation. covergen points at a sibling repo, finds
uncovered lines, asks Claude for candidate tests, and keeps only the candidates
that build, pass `gate.k` times in a row, strictly raise line coverage, pass the
repo's own validate commands, and kill at least one mutant on the lines they
just covered. Everything else is discarded automatically. No model ever runs in
CI: generated tests are committed and reviewed like any other code. The design
follows the published work on Uber AutoCover (ICSE-SEIP 2026), Meta TestGen-LLM,
and CoverUp. Architecture notes are in `CLAUDE.md`, design notes in
[docs/DESIGN.md](docs/DESIGN.md). Which stacks it runs on today, with the
evidence, is in [docs/SUPPORT.md](docs/SUPPORT.md).

## Install

```bash
npm i -g covergen
covergen --help
```

Node 22 or newer. Then, from the repo you want covered:

```bash
curl -o covergen.yaml https://raw.githubusercontent.com/brianleach/covergen/main/covergen.example.yaml
$EDITOR covergen.yaml                    # point the repo entries at your checkouts
echo 'ANTHROPIC_API_KEY=sk-ant-...' > .env   # only for generator: api, never committed
covergen preflight --repo <name>
```

covergen generates on your Claude Code subscription by default, so the key is
needed only with `generator: api` (see "Choosing a generator"). `preflight` is
offline and says what each runner still needs before covergen can read coverage. The eight idiom packs ship inside the package, so an
`idiom_pack: ./idioms/rspec.md` entry works without a copy of this repo: a pack of
that name next to your own config wins, and covergen falls back to the bundled one.

Contributors work from a checkout instead, with `npm run dev`. That is the Quick
start below.

## Quick start

```bash
npm install
cp covergen.example.yaml covergen.yaml   # point at sibling repos
cp .env.example .env                     # Anthropic key, only for generator: api
npm run dev -- run --repo rails-api --file app/services/foo.rb
```

`npm run dev` is `tsx src/cli.ts`. For the compiled CLI, `npm run build` then
`npm start -- run --repo rails-api --file app/services/foo.rb`.

To try covergen without wiring up another repo, run it on its own source.
`covergen.covergen.example.yaml` is a working config with `root: .`, the vitest
runner, `sources: ["src/**/*.ts"]`, and this repo's own `npm run typecheck` and
`npm test` as the validate commands:

```bash
npm run dev -- preflight --repo covergen --config covergen.covergen.example.yaml
npm run dev -- baseline  --repo covergen --config covergen.covergen.example.yaml
npm run dev -- run --repo covergen --config covergen.covergen.example.yaml --file src/git.ts
```

`preflight` and `baseline` are offline: they never call a model, so they work
before you have any credentials. `run` does call one. The config sets no `idiom_pack`
because every pack in `idioms/` is framework-specific and this project is plain
`environment: node`.

## Commands

Global options, valid before any subcommand:

| Option | Meaning |
|---|---|
| `--config <path>` | Path to covergen.yaml. Default `./covergen.yaml` |
| `--log-level <level>` | `trace`, `debug`, `info`, `warn`, `error`, `fatal` or `silent` |

```
covergen run       --repo <name> --file <rel...> [--dry-run] [--fast] [--refresh-baseline]
covergen sweep     (--repo <name> | --all) [--pr] [--changed-since <ref>] [--limit <n>] [--dry-run]
                   [--max-tokens <n>] [--max-minutes <n>] [--report <path>] [--refresh-baseline]
covergen preflight --repo <name> [--deep]
covergen baseline  --repo <name> [--top <n>] [--scope <sources|all>]
covergen audit     --repo <name> [--limit <n>] [--report <path>] [--deep] [--pr]
                   [--min-savings-ms <n>] [--fix] [--max-fixes <n>] [--resume <journal>]
covergen audit     --repo <name> --gaps [--limit <n>] [--report <path>]
covergen pr        --from <journal> [--pr-max-lines <n>]
covergen explore   --repo <name> [--dry-run] [--limit <n>] [--max-pages <n>] [--show-prompt]
covergen compare   --repo <name> --file <rel...> [--generators <list>] [--seed <n>] [--out <path>] [--fast]
```

`run` generates tests for the source files you name.

| Flag | Meaning |
|---|---|
| `--repo <name>` | Required. A repo name from covergen.yaml |
| `--file <rel...>` | Required. One or more source files, relative to the repo's cwd |
| `--dry-run` | Gate everything but do not write spec files |
| `--fast` | Baseline only the target's existing spec instead of the whole suite |
| `--refresh-baseline` | Ignore the cached whole-suite baseline |

`sweep` generates across a repo instead of a named list.

| Flag | Meaning |
|---|---|
| `--repo <name>` | A repo name from covergen.yaml. Required unless `--all` is given |
| `--all` | Every repo in covergen.yaml, in config order. See "Unattended sweeps" |
| `--pr` | Commit the accepted tests on a `covergen/` branch and open a draft PR |
| `--changed-since <ref>` | Only files changed since this git ref, filtered by the repo's `sources` globs |
| `--limit <n>` | Maximum source files to target, per repo. Default 10 |
| `--order <mode>` | Target order before `--limit`: `value` (default, branch-weighted), `gap` (most uncovered lines first) or `glob` |
| `--pr-max-lines <n>` | Lines of accepted spec one draft PR may hold, overriding `sweep.pr_max_lines`. A larger run opens several PRs. `0` opens one |
| `--max-tokens <n>` | Run-wide token ceiling, overriding `sweep.max_tokens_per_run` |
| `--max-minutes <n>` | Run-wide wall-clock ceiling, overriding `sweep.max_minutes` |
| `--report <path>` | Write a JSON report of the run to this path |
| `--dry-run` | Gate everything but do not write spec files |
| `--refresh-baseline` | Ignore the cached whole-suite baseline |

`preflight` checks that the repo's runner and coverage reporter are usable and
prints a fix hint when they are not. It has two tiers. By default it runs only
the cheap checks: tool versions, the tools being present at all, a test file
existing, and the coverage tool answering a no-op, all of which take seconds and
no build. `--deep` adds the smoke coverage run, a real coverage pass that selects
no test, which is the only thing that proves the coverage plumbing writes lcov
where covergen expects it. `run` and `sweep` choose the tier themselves: deep the
first time they touch a repo, cheap once `<repo>/.covergen/baseline/` holds a
cached baseline, because a baseline on disk is that same proof and more of it.

`baseline` runs the suite with coverage and
prints the highest-value targets with the components of each score (uncovered
lines, branch density, churn, importers); `--top <n>` sets how many rows to
print, default 30.

| Flag | Meaning |
|---|---|
| `--repo <name>` | Required. A repo name from covergen.yaml |
| `--top <n>` | How many files to print. Default 30 |
| `--scope <which>` | Which files the percentage is measured over: `sources` (default) or `all` |

`explore` crawls a live web app read-only, ranks the user flows no end to end
spec covers, then generates, gates and writes one Playwright spec per open flow,
best value first. Every spec passes the seven explore rules, `k` runs in a row
against the target, and the action-removal check before it is written as a new
file under `explore.spec_dir`; an existing file is never overwritten. The run
leaves a journal, and `covergen pr --from <journal>` opens the draft PR with the
flow map and each spec's results. Explore itself never opens a PR. Design,
credentials and the gate: [docs/explore-mode.md](docs/explore-mode.md).
To watch the whole loop with no model and no live site, run `npm run demo:explore`
(see [Try it](docs/explore-mode.md#try-it)).

| Flag | Meaning |
|---|---|
| `--repo <name>` | Required. A repo name with an `explore:` block |
| `--dry-run` | Report only: crawl, rank and print the uncovered flows, generate nothing |
| `--limit <n>` | Most open flows to generate specs for, overriding `explore.max_specs`. At most 20 |
| `--max-pages <n>` | Override `explore.max_pages` for this crawl |
| `--show-prompt` | With `--dry-run`, print the prompt blocks for the top-ranked open flow |

It stops between flows at `sweep.max_tokens_per_run` and `sweep.max_minutes`.
SIGINT, SIGTERM or SIGHUP marks the journal aborted and keeps the specs already written.
Exit 0 with a spec written, 2 with none, 130 on a signal, 1 when the session check
fails.

### Which files a percentage is measured over

A coverage report instruments whatever the runner was told to instrument, which
is rarely the set of files a repo lists in `sources`. Narrowing `sources` to the
logic worth testing changes what covergen targets, and a percentage taken over
the whole report does not move with it, so the two numbers can be far apart and
both correct:

```
myrepo sources: 240/1500 lines covered (16.0%) across 40 files
myrepo whole report: 240/13000 lines covered (1.8%) across 260 files
```

Every percentage covergen prints says which set it counted. The default
everywhere is `sources` minus `exclude`, because that is the set a sweep can
move; the whole-report figure follows it whenever the two differ, so neither can
be read as a correction of the other. `baseline --scope all` reports the whole
report on its own, and ranks every instrumented file rather than only the
sources. The same pair of figures is what the draft PR body's before/after line,
the `sweep` stdout summary and the JSON report's `repos[].coverage` all carry.

### audit

`audit` points the same gate at the tests the repo already has. On its own it
writes a report and changes nothing: no test is edited or deleted, no PR is
opened, and no model is called. `--pr` is the go-ahead to open a draft PR, the
same rule `sweep --pr` follows: alone it turns the report into a deletion
proposal, and with `--fix` it opens the PR for everything the run changed.
`--fix` is the one mode that edits the checkout and the one that calls a model
(see below). Either way the PR is built from the run's journal by the same
function `covergen pr --from` uses, and the journal is written before anything is
pushed, so a push that fails leaves a journal `pr --from` can finish.

| Flag | Meaning |
|---|---|
| `--repo <name>` | Required. A repo name from covergen.yaml |
| `--limit <n>` | Audit at most this many spec files, cheapest-value first. `0` (the default) audits every one. With `--gaps`: plant bugs in at most this many source files, highest-value first |
| `--report <path>` | Write the JSON report to this path. The markdown always goes to `<repo>/.covergen/audit.md`, or `gaps.md` there with `--gaps` |
| `--deep` | Plant bugs against every case, not only the ones the static pass flagged |
| `--gaps` | List the planted bugs on covered lines that no test in the suite catches, instead of judging cases (see below). Reports only: refused with `--fix`, `--resume`, `--pr` or `--deep` |
| `--pr` | The go-ahead to open a draft PR. Alone: cut the cases that catch nothing and cover nothing unique, and open a PR proposing it. With `--fix`: open the PR for the rewrites and removals the run made |
| `--min-savings-ms <n>` | Leave a case alone unless cutting it gives back at least this many ms per run |
| `--fix` | Rewrite the weak cases and remove the redundant ones in the checkout. Calls the generator backend. Opens no PR unless `--pr` is given too |
| `--max-fixes <n>` | With `--fix`, rewrite at most this many cases per run (default 10), counted across a resume |
| `--resume <journal>` | Finish an `--fix` run a signal or a crash stopped, from its journal, without auditing again. Implies `--fix` |

The unit of judgment is the test case (an `it`/`test` block, a Go `TestXxx`, a
pytest function), not the file; file totals are derived from it. vitest, jest,
node-test, go, pytest, bun, rspec and cargo can name a single case, so all
eight are audited case by case. A cargo case is a `#[test]` fn named by its
full libtest path (`fees::tests::adds_one`), selected with `--exact`. A case
whose spec file is also one of the repo's sources, such as a Rust unit test in
its own `#[cfg(test)]` module, is judged like any other but never rewritten or
removed: `audit --fix` leaves it untouched with the reason "test inside its
source file", and `audit --pr` never proposes it. An rspec case is a named `it`/`specify`/`example` block
opened with `do`; a brace one-liner (`it("x") { ... }`) has no `end` of its own
to bound it, so it is not listed and the audit never judges it. A pytest case
is rewritten and removed like any other: its span runs from its first decorator
to the last line indented deeper than its `def`, so a method stops at its next
sibling in the class.

Three passes, cheapest first:

1. **Static**, free, over every case. The rules registry decides: a case with no
   assertion, only assertions that pass whatever the code did, or only a pinned
   declaration is flagged.
2. **Dynamic**, bounded. Every case in a spec file that holds a flagged one runs
   alone with coverage, bugs are planted on the source lines it covers
   (`mutation.max_mutants` of them), and the case is re-run against each. `--deep`
   widens this to every spec file. The whole run stops at `sweep.max_minutes`.
3. **Cost**, from the wall time those runs already measured, per spec file.

The verdicts:

| Verdict | Means |
|---|---|
| `keeps` | Nothing fired. The case caught at least one planted bug, or nothing could be planted and it reads fine |
| `weak_static` | It runs code and checks nothing: no assertion, a tautology, or a pinned declaration |
| `weak_dynamic` | Bugs were planted on the lines it covers and it caught none of them |
| `redundant` | `weak_dynamic`, and every line it covers is covered by something else in the suite too |

A case no bug could be planted against is never judged dynamically, the same way
the gate's spot-check has no opinion when no operator applies. Redundancy is
measured by subtracting the whole spec file from the suite's coverage, which
under-reports rather than over-reports it: a line two spec files both cover
counts as this file's own.

`--pr` removes only a case whose verdict is `redundant`, or one that is both
`weak_static` and `weak_dynamic`. Two rules bound that, and neither has an
override:

- a case that catches even one planted bug is never proposed, whatever its
  coverage.
- a case that is the only coverage of any line is never proposed, whatever it
  asserts. The PR lists it as a case to repair instead.

The JSON report (`--report`) carries the evidence behind each case the dynamic
pass ran: its covered lines as `path:line` keys, and the planted bugs that
compiled, as `path#<mutant id>`, with the ones it caught. Mutant ids are
deterministic per file, so the same bug can be planted again later, and an id
the source no longer reproduces is reported as moved rather than guessed at. The
markdown report is unchanged by this.

Before anything is cut, each proposed case runs alone again against every bug
that can be planted on the lines it covers, up to `mutation.max_mutants` times
three that compile. A case that catches any of them is kept, and the PR lists it
under "Kept after the re-check". A report without covered lines is measured
again first, and a case that cannot be measured is kept, never cut on a guess.

The cut is textual, at the block the case opens on, and a file left with no
cases is deleted whole. The suite runs in full with coverage on the current
checkout just before the cut and again after it, and unless the second run
passes and covers every line the first one covered (compared as sets of lines,
so losing one line and gaining another still fails), every file is put back
and nothing is opened. The draft PR carries the evidence per case: the verdict,
the planted bugs it did not catch in the audit and on the re-check, the lines
nothing else covers (always zero), and the seconds each full run gets back. A
human reviews it like any other code change.

`--fix` acts on the report in the working tree, in report order. A weak case
that is not removable, the "repair these instead" cases included, is rewritten
when the report carries its evidence and its block can be bounded: Claude writes
a replacement under the same name, and the rewrite gate keeps it only if it
passes k times, keeps its spec file passing, covers every line the original
covered, still catches every planted bug the original caught and catches
strictly more. An accepted rewrite is written in place; a refused one leaves the
file as it was. After the rewrites, the removable cases go through the same
re-check, cut and suite comparison as `--pr`, on the tree the rewrites left, and
a cut that is not proven is put back. Nothing is branched, pushed or opened
unless `--pr` was given: the PR is an explicit step, `--pr` on the same command
or `covergen pr --from <journal>` afterwards, and both open the same PR from the
same journal. Its body is built from the journal alone: for each rewrite the
flags before, planted bugs caught and lines covered before and after, and passes;
for each removal the audit's and the re-check's evidence and the coverage set
claim; and every case the run looked at and left as it was, with why.

`--gaps` asks the opposite question: not which tests check nothing, but which bugs
the whole suite lets through. A file can be fully covered and still have some.
The suite has to pass first. Then every bug that can be planted on a covered
source line is planted, one at a time. The source's own spec runs first, and only
a bug it misses costs a run of the whole suite. The ones the suite still passes
with are listed, in `<repo>/.covergen/gaps.md` and, with `--report`, as JSON with
the id and line fingerprint that plant the same bug again:

```
- src/parking.ts:5 numeric: 20 to 21, in: if (fee > 20) return 20;
```

Things to know when reading it:

- Some planted bugs change nothing a test could see, so an entry is a place to
  look, not a failure.
- A run that fails or times out counts as caught, so a test that fails now and
  then can hide a missed bug and make the list too short. Each entry on the list
  did pass the whole suite.
- After each source, what failed on its bugs is run again with nothing planted. If
  that fails too, those bugs are not counted, the run stops, the report is marked
  unreliable and the exit code is `1`. A test that fails only now and then
  can still get past this check.
- There is no cap on bugs per file, so on a large repo use `--limit`: the run
  stops at `sweep.max_minutes` and says how many bugs it did not judge.
- A read-only source is skipped and named in the report.
- Do not edit the sources while it runs. If one changes under it, the run stops
  with exit code `1`, leaves that file as it is, and names the bug that may still
  be in it. A signal and a hard kill are covered in "Killing a run".

`npm run demo:gaps` shows it on `fixtures/audit-gaps`, with the real vitest and no
model.

What it spends: plain `audit`, `--gaps` and `--pr` call no model. `--fix` calls the
generator backend once per rewrite plus up to `gate.max_repair_rounds` repairs,
at most `--max-fixes` rewrites per run, under the run-wide ceilings
`sweep.max_tokens_per_run` and `sweep.max_minutes`, checked between cases. A
ceiling stops it cleanly, with the rewrites so far on disk and the removals
skipped. The journal at `<state dir>/runs/<id>.json` is rewritten after every
decision and names the JSON report the run decided from (written next to it as
`<id>.audit.json`). On SIGINT, SIGTERM or SIGHUP the spec and sources in flight are put
back, the rewrites already written stay, and the command prints the
`--resume` line; a resume refuses a journal whose specs changed since the run
wrote them, or whose sources changed since the fix run started: when the fix
step starts, the run hashes the raw bytes of every source its planned cases
cover or had bugs planted in, including a file that holds its own tests when
the run leaves that file alone, and a resume against any other version of one,
a whitespace-only edit included, is refused, naming the file. A journal
written before sources were hashed resumes as before, and each rewrite still
stops on its own when a line its planted bugs edit has moved. A journal from
the release that hashed sources with whitespace collapsed is refused, naming
each source and saying the journal predates raw source hashes, even when the
source is byte-identical: that hash collapses newlines too, so it cannot tell
an untouched file from one with blank lines inserted above a planted line, and
the audit has to be run again. `--fix` exits `0` when it rewrote or removed at least one case, `2`
when it made no change, `130` on a signal, and `1` on dirty specs or a refused
resume.

#### Try it

```bash
npm run demo:audit-fix
```

No model, no key and no network: the generator replays canned replies from
`fixtures/audit-fix/replies/`, the runner is the real vitest from this
checkout, and everything happens in a temp copy of `fixtures/audit-fix` that is
committed there with a synthetic identity and removed afterwards. It audits the
fixture's five cases, runs `--fix`, audits again with `--deep`, builds the PR
body from the journal, and runs the PR step against a fake executor that
records the git and gh calls instead of running them. A second copy is stopped
by a signal after its first decision and finished with `--resume`. The middle
of the output reads:

```
rewritten src/cart.test.ts:26 "discounts a large cart": caught 0 of 5 -> 5 of 5, passes 3 of 3
rewritten src/cart.test.ts:34 "ships a large cart for free": caught 1 of 5 -> 5 of 5, passes 3 of 3
frozen src/cart.test.ts:41 "charges a flat rate on a small cart": weak_assertions after 2 rounds
removed src/cart.test.ts:18 "keeps the items it was given": caught 0 of 2 on the re-check, no covered line lost
...
files the PR would commit: src/cart.test.ts
```

followed by the before and after audits, the kill and resume reaching the same
spec text and journal entries, and the PR body preview. It ends with `audit fix
demo: every expected outcome was produced`, or exits `1` naming what was
missing. `src/audit-fix-demo.test.ts` runs the same thing under `npm test`.

```bash
npm run demo:audit-cases
```

The same loop on the other case-by-case runners, again with no model: each of
`fixtures/audit-bun`, `fixtures/audit-pytest`, `fixtures/audit-rust` and
`fixtures/audit-rspec` is audited in a temp copy with its real runner (bun,
pytest with pytest-cov, cargo llvm-cov, rspec under bundler), and a fixture whose
toolchain probe fails is printed with that probe and skipped. Then a committed
bun copy and a committed pytest copy each get `--fix` with replies replayed from
the fixture's `replies/`, and the audit again with `--deep`. A second bun copy
is stopped after its first decision, one line of `src/fees.ts` is edited, the
resume is refused, the line is put back and the resume finishes. It reads:

```
  audit-bun (bun): case granularity, 3 cases
  keeps        src/fees.test.ts "adds the fee and rounds": 2 planted bugs, 2 caught
  weak_static  src/fees.test.ts "bands a large amount": 4 planted bugs, 1 caught
  redundant    src/fees.test.ts "leaves the amount alone": 2 planted bugs, 0 caught

  audit-pytest (pytest): case granularity, 5 cases
  keeps        tests/test_fees.py "test_adds_fee_and_rounds": 2 planted bugs, 2 caught
  weak_dynamic tests/test_fees.py "test_bands_large_amount": 4 planted bugs, 0 caught
  keeps        tests/test_fees.py "test_waives_member_fee": 0 planted bugs, 0 caught
  redundant    tests/test_fees.py "test_leaves_amount_alone": 2 planted bugs, 0 caught
  keeps        tests/test_fees.py "test_clamps_below_zero": 0 planted bugs, 0 caught
...
rewritten src/fees.test.ts:19 "bands a large amount": caught 1 of 4 -> 4 of 5, passes 3 of 3
removed src/fees.test.ts:26 "leaves the amount alone": caught 0 of 2 on the re-check, no covered line lost
...
  keeps        src/fees.test.ts "bands a large amount": 5 planted bugs, 4 caught
...
edited one line of src/fees.ts, then --resume: refused: cannot resume <tmp>/bun-killed/.covergen/runs/<id>.json: src/fees.ts has changed since the fix run started
put the line back, then --resume: finished, 1 rewrite decision, 1 removal
same spec text as the uninterrupted run: true
same journal entries as the uninterrupted run: true
...
rewritten tests/test_fees.py:18 "test_bands_large_amount": caught 0 of 4 -> 5 of 5, passes 3 of 3
removed tests/test_fees.py:35 "test_leaves_amount_alone": caught 0 of 2 on the re-check, no covered line lost
...
  keeps        tests/test_fees.py "test_bands_large_amount": 5 planted bugs, 5 caught
...
audit cases demo: every expected outcome was produced
```

or exits `1` naming what was missing. `src/audit-cases-demo.test.ts` runs the
same thing under `npm test`, one part per runner, each skipping on its own
probe.

```bash
npm run demo:untested
```

This one is about generation rather than the audit: two node:test source files
no test loads each get their first spec. Again there is no model, no key and no
network. A committed temp copy of `fixtures/untested-node` is measured, its
targets are ordered as `sweep --order gap` orders them, the canned specs in
`replies/` go through the real gate, and it is measured again. It reads:

```
## Before: covergen baseline (real node:test)

untested-node sources: 2/27 lines covered (7.4%) across 3 files

   score  uncov    pct  branch  churn  imports  file
    2.09      8    0.0    0.69      0        0  src/shipping.ts
    1.86      6   25.0    0.58      0        2  src/rates.ts
    1.37     11    0.0    0.36      0        0  src/ledger.ts

## Targets, most uncovered lines first

1. src/ledger.ts
2. src/shipping.ts
3. src/rates.ts

## Generated specs (replayed generator), one line per verdict

accepted src/ledger.test.ts: 8 lines newly covered, 5 of 5 planted bugs caught
accepted src/shipping.test.ts: 8 lines newly covered, 5 of 5 planted bugs caught

## After: covergen baseline

untested-node sources: 18/27 lines covered (66.7%) across 3 files

   score  uncov    pct  branch  churn  imports  file
    1.86      6   25.0    0.58      0        2  src/rates.ts
    1.24      3   72.7    0.67      0        0  src/ledger.ts
    0.00      0  100.0    0.00      0        0  src/shipping.ts

src/shipping.ts: 8 of 8 lines covered, uncovered: none
src/ledger.ts: 8 of 11 lines covered, uncovered: 4, 5, 7

untested file demo: every expected outcome was produced
```

or exits `1` naming what was missing. Node can count the opening
line of `applyRate` in `src/rates.ts` as run or not from one run to the next, so
that row and the total vary and are not checked. `src/untested-demo.test.ts` runs the same thing under
`npm test`.

Exit codes: `0` at least one test was accepted, `2` nothing was accepted (a
normal outcome, not an error), `1` something broke, `130` a signal stopped the run
(see "Killing a run", which also says which commands use another code for another signal). `preflight` exits `0` on OK and `1` on FAIL. `audit` exits
`0` when it flagged at least one case and `2` when it flagged none; with `--gaps`,
`0` when it listed at least one bug, `2` when it listed none, and `1` when the
suite started failing by itself or a source was edited during the run. `run` and
`sweep` print a PR body to stdout and also write it to
`<repo>/.covergen/last-run.md`.

## Configuration

covergen.yaml is validated with Zod. Copy `covergen.example.yaml` to
`covergen.yaml` (gitignored) and edit the paths. Repo roots resolve relative to
the config file. So do idiom pack paths, except that a path with no file at it
falls back to the pack of the same name bundled with covergen.

### Top-level keys

| Key | Default | Meaning |
|---|---|---|
| `generator` | `claude-code` | `claude-code` spends a Claude subscription, `api` the metered key, `openai-compatible` a local model. See below |
| `claude_code.binary` | `claude` | Claude Code binary for the `claude-code` generator |
| `claude_code.concurrency` | `1` | In-flight candidates on the subscription backend |
| `claude_code.max_tokens_per_sweep` | `2000000` | Tokens a subscription run may spend before it stops calling. `0` disables |
| `claude_code.timeout_ms` | `600000` | Ceiling on one headless turn |
| `openai_compatible.base_url` | none | Endpoint root with its version prefix, e.g. `http://localhost:11434/v1`. Required when any repo uses `openai-compatible` |
| `openai_compatible.model` | none | Model name the server knows. Required with `base_url` |
| `openai_compatible.timeout_ms` | `600000` | Ceiling on one chat request |
| `openai_compatible.max_tokens` | `16384` | Per-reply cap. A truncated reply is a loud error |
| `openai_compatible.concurrency` | `1` | In-flight candidates against the local server |
| `openai_compatible.seed` | none | Sent with every request, so a server that honors it samples repeatably |
| `anthropic.api_key_env` | `ANTHROPIC_API_KEY` | Name of the variable holding the key |
| `anthropic.generator_model` | `claude-opus-5` | Model that writes candidates |
| `anthropic.repair_model` | `claude-sonnet-5` | Model that runs the repair rounds |
| `anthropic.max_tokens` | `16384` | Per-reply cap. A truncated reply is a loud error |
| `gate.k` | `3` | Consecutive passing runs required (pass^k) |
| `gate.timeout_ms` | `300000` | Per-run timeout inside the gate. A run that hits it has its whole process group killed, SIGTERM then SIGKILL, so an orphaned test worker cannot stall the sweep |
| `gate.baseline_timeout_ms` | `1800000` | Ceiling for the whole-suite baseline |
| `gate.max_repair_rounds` | `3` | Chat-continuation repairs before a candidate is given up on |
| `mutation.enabled` | `true` | Spot-check accepted tests by breaking the lines they cover |
| `mutation.max_mutants` | `5` | Applicable mutants per candidate, bounded so the gate stays cheap. Mutants the compiler rejects do not fill a slot; at most `3 x max_mutants` are written and run to fill them |
| `mutation.min_killed` | `2` | Absolute floor, clamped to the mutants actually generated. Fewer killed rejects the candidate as `weak_assertions` |
| `mutation.min_killed_ratio` | `0.6` | Share of the mutants tried that must be killed. `0` leaves only the floor |
| `mutation.timeout_ms` | `300000` | Per-mutant run timeout |
| `sweep.max_tokens_per_run` | `0` | Tokens one run may spend across every repo in it. `0` disables |
| `sweep.max_minutes` | `300` | Wall-clock minutes before a run stops starting new work. `0` disables |
| `sweep.pr_max_lines` | `600` | Lines of accepted spec one draft PR may hold. A larger run is split into part PRs. `0` opens one PR however large |
| `sweep.reverify_max_commits` | `200` | Commits the default branch may gain during a run and still have the accepted specs re-run on it before the PR opens. More drift than this skips the re-run |
| `sweep.pr_max_lines_per_file` | `500` | Lines one spec file may reach before the run stops adding segments to it and leaves the rest for the next run. `0` disables |
| `segments.max_lines` | `50` | Largest uncovered chunk sent as one candidate (CoverUp's cap) |
| `segments.max_per_file` | `8` | Most segments taken from one source file |
| `state_dir` | `.covergen` | Directory inside each target repo for state and scratch |
| `repos` | required | One entry per target repo, at least one |
| `refresh_base` | `true` | Fast-forward each checkout to its default branch before an unattended run. Only ever a fast-forward: a dirty checkout, or a branch holding commits of its own, is left alone. `false` uses each checkout exactly as it is found |

### Per-repo keys

| Key | Required | Meaning |
|---|---|---|
| `name` | yes | The name you pass to `--repo` |
| `root` | yes | Path to the repo, resolved relative to covergen.yaml |
| `runner` | yes | `rspec`, `vitest`, `bun`, `jest`, `pytest`, `go`, `cargo` or `node-test`. An entry with `sweep: false` may name a runner this build does not have: it loads with a one-line warning instead of failing the whole config |
| `cwd` | no, default `.` | Working directory inside `root`, for example `apps/web` in a monorepo |
| `sources` | yes | Globs for source files eligible for generation |
| `spec_template` | no | Where the spec for a source file lives. When set, it wins over an existing nearby spec. See below |
| `pr_max_lines_per_file` | no, default the top-level `sweep.pr_max_lines_per_file` | That ceiling for this repo only, higher or lower. `0` disables it |
| `language` | no | `python`, `js`, `ruby`, `go` or `rust`. The language the mutation spot-check treats every source as, over the file extension and the shebang |
| `idiom_pack` | no | Markdown loaded verbatim into the stable prompt block |
| `generator` | no | `api` or `claude-code` for this repo only, overriding the top-level setting |
| `sweep` | no, default `true` | `false` leaves the repo out of `sweep --all`. `--repo <name>` still works |
| `command_prefix` | no | Wraps every runner command, for example `["rbenv","exec"]` or `["docker","compose","exec","-T","api"]` |
| `validate` | no, default `[]` | Commands run in `cwd` after the coverage gate passes, with the candidate still spliced in |
| `disable_rules` | no, default `[]` | Rule ids from `src/rules.ts` to switch off for this repo, e.g. `[behavioral-evidence]`. An unknown id is a config error |
| `pytest` | no | pytest only. `command` (default `["python","-m","pytest"]`), `package` (the `--cov` target, default derived from `sources`) and `test_glob` (default `tests/**/test_*.py`) |
| `go` | no | go only. `command` (default `["go","test"]`), `packages` (default `["./..."]`), `race` (default `true`, applied to the gate runs only) and `build_tags` |
| `cargo` | no | cargo only. `command` (default `["cargo","llvm-cov"]`), `packages` (crates to test, each passed as `-p <crate>`; default `[]`, the whole workspace) and `test_args`, extra arguments passed to the test harness after `--` |
| `node_test` | no | node-test only. `command` (default `["node","--import","tsx","--test"]`, or `["tsx","--test"]`), `test_glob` (default `**/*.test.ts`) and `coverage_include` (globs coverage is reported over, default `sources`) |
| `allow_no_mutants` | no, default `false` | Accept candidates the mutation spot-check found nothing applicable to mutate on, instead of rejecting them as `weak_assertions` |

`validate` is a list of argv arrays, for example
`[["bun","run","type-check"],["bunx","eslint","--max-warnings=0","src/__tests__"]]`.
Any nonzero exit rejects the candidate as `build_failed` and sends the command's
output into the repair loop, so typecheck and lint failures get fixed rather than
merged.

### spec_template

`spec_template` turns a source path into the conventional spec path. The
placeholders are `{dir}` (the source directory relative to cwd), `{dir_sans_app}`
and `{dir_sans_src}` (the same with a leading `app/` or `src/` stripped),
`{base}` (file name without extension) and `{ext}` (the extension, with the dot).
Defaults per runner:

| Runner | Default template |
|---|---|
| rspec | `spec/{dir_sans_app}/{base}_spec.rb` |
| vitest | `{dir}/{base}.test{ext}` |
| bun | `src/__tests__/{dir_sans_src}/{base}.test{ext}` |
| jest | `{dir}/__tests__/{base}.test{ext}` |
| pytest | `tests/{dir_sans_src}/test_{base}.py` |
| go | `{dir}/{base}_test.go` |
| cargo | `{dir}/{base}{ext}`, the source file itself |

Without a `spec_template` in the config, a spec that already exists near the
source (the default path or a sibling naming convention) is where new tests go.
A `spec_template` the config states explicitly wins over that: tests go to the
template's path, and the nearby spec is only shown to the model as the style
to match. That is the way out for a repo whose one hand-written test file is
already past the per-file ceiling.

Mutation operators are picked by file extension. A source with no extension,
such as a script run by its shebang, falls back to the interpreter the `#!` line
names (`python`, `node`, `ruby`); a shell shebang has no operators. The per-repo
`language` key wins over both.

### The mutation block

This step is mutation testing: covergen plants small, deliberate bugs in the
lines the candidate covers and checks that the test notices. Once a candidate
has passed pass^k, gained coverage, lost nothing, and passed
`validate`, covergen edits the source lines the candidate newly covered, one
edit per mutant, up to `mutation.max_mutants`. The operators are relational,
boolean, logical, condition, numeric, return and predicate, applied to `.rb`,
`.py`, `.go`, `.rs` and `.ts`, `.tsx`, `.js`, `.jsx` files; other extensions
produce no mutants. Python
gets its own variants where the syntax differs (`True`/`False`, `and`/`or`, an
`if` header negated in place instead of Ruby's `unless`), and Go gets comparison
flips, `&&`/`||`, `true`/`false`, integer off-by-one and a `return err` to
`return nil` swap, the `nil` direction taken only where the file has a plain
`return err` so the name is in scope. Rust gets comparison flips, `&&`/`||`,
`true`/`false` and a negated `if` header, and neither the numeric nor the return
operator, because an incremented typed literal and a substituted return value are
both compile errors rather than test results. Every edit stays inside
one line so indentation holds, and a mutant the language could not parse, or that
failed `go build` or `cargo build`, counts
as not applicable rather than killed. The
candidate is re-run against each mutated source. A mutant that makes the test
fail is killed, which is the outcome we want.

Two thresholds decide, and both must be met. `mutation.min_killed` is an absolute
floor, clamped to the number of mutants that actually existed so a line with one
mutant is judged on that one rather than rejected for a bar it could never reach.
`mutation.min_killed_ratio` is the share that must die, so the floor does not
become the whole bar when there are five mutants. Missing either rejects the
candidate as `weak_assertions`, and the PR body names every survivor: those lines
say exactly which change to the code the test would have let through.

`mutation.max_mutants` counts applicable mutants, not attempts. A mutant the
compiler rejects is not a result, so it does not consume a slot: covergen keeps
producing mutants until `max_mutants` of them actually ran or the operators run
out of edits for those lines, bounded by a hard cap of `3 x max_mutants`
attempts. If nothing applicable is left after that, the spot-check reports
`tried: 0` and the candidate is rejected as `weak_assertions` with "no bug could
be planted" rather than accepted on coverage alone: nothing on the lines it
covered can be broken in a way the test could notice, which is the outcome the
spot-check exists to catch. A repo of declaration-shaped files where that is
normal sets `allow_no_mutants: true` on its entry to accept them instead.

### Fast mode

`--fast` baselines only the target's existing spec instead of the whole suite.
It is much faster and fine for a single file, but a line some other spec already
covers then counts as a gain.

### Baseline cache and --refresh-baseline

A whole-suite baseline is slow and depends only on the tree, so it is cached at
`<repo>/.covergen/baseline/<fingerprint>-<entry>.lcov`, where the fingerprint is
HEAD plus the names and contents of dirty working-tree files. Any content change
to the tree produces a new fingerprint and a new baseline. The cache lives under
the entry's `root` and the entry key namespaces it, hashing `cwd` relative to
root plus the runner, the command prefix and the source globs, so two entries
sharing one monorepo root with different `cwd` never read each other's coverage;
on load, a cached baseline that mentions fewer than half of the entry's own
source files is treated as someone else's and the suite runs again.
`--refresh-baseline` ignores the cache and runs the suite again. Fast mode does
not use the cache.

### Choosing a generator

`generator: claude-code` is the default: covergen runs `claude -p` on the
machine's own Claude Code login, so the tokens come out of a Claude
subscription. `generator: api` is the backup, for when the subscription window
is exhausted or unavailable: it calls the Messages API with your key and bills
per token. Set either globally, per repo, or per invocation with
`COVERGEN_GENERATOR=api`. A preflight failure never switches billing for you: it
stops and names the backup.

**Behavior change in this version.** A config that does not mention `generator`
used to call the metered API and now spends a subscription. Add `generator: api`
to keep the old behavior.

The trade-offs are real in both directions:

- The subscription window is shared with every interactive session and scheduled
  job on that account, so a long sweep competes with your own typing.
- There is no dollar figure. A subscription run reports tokens and says so, and
  the runaway guard is `claude_code.max_tokens_per_sweep`, after which the
  backend refuses to call again.
- It is slower per candidate: `claude_code.concurrency` defaults to 1 in-flight
  candidate, against unlimited fan-out on the API backend.
- `anthropic.repair_model` is ignored, because a repair resumes the session that
  generated the candidate. Both run on `anthropic.generator_model`.

`preflight` checks the backend too: the binary must be on PATH and `claude auth
status` must report a login, and nothing about the credentials is read or
printed. The child runs with no tools, no MCP servers, no settings files and in
an empty scratch directory, so a target repo's hooks and `CLAUDE.md` never reach
it. It also runs with `CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT` and
`ANTHROPIC_API_KEY` stripped from its environment, so it works from inside an
agent session and never quietly falls back to API billing. Resuming a session by
id needs Claude Code 2.1.223 or newer.

### Local model

`generator: openai-compatible` sends the same prompt the Claude backends get to a
model on an OpenAI-compatible chat endpoint, Ollama's `/v1/chat/completions`
being the one it is built against. It uses plain `fetch` and no client library,
reads replies through the same code-block extraction, and has no API bill, so a
run reports `$0.00`. Preflight reads `<base_url>/models` and stops if the server
is down or does not list the configured model. There is no prompt cache on this
path and repairs run on the same model.

```yaml
generator: openai-compatible   # or per repo, or COVERGEN_GENERATOR=openai-compatible
openai_compatible:
  base_url: http://localhost:11434/v1
  model: your-local-model
  seed: 7
```

`covergen compare` is how a local model is judged against the Claude path. It
runs the same files, in the same order, through the normal pipeline once per
backend named in `--generators` (default `claude-code,openai-compatible`), every
run a dry run that leaves `state.json` alone. The target's `git status` is read
before the first run and after each one, the state directory excepted, and the
eval stops if a run left the tree different. The report, written to
`<state dir>/compare.md` unless `--out` says otherwise, lists per backend the
candidates generated, built, passed and accepted, the acceptance rate (accepted
over generated), newly covered lines per candidate, wall time and API cost.

The win criterion, fixed before any local model is trained and printed at the
top of every report:

> The local model wins if its acceptance rate is within 5 percentage points of the Claude path's on the same targets, or better, at zero API cost. A miss is recorded with a diagnosis (data mix, context window, base model), not treated as a stop.

### Where the key lives

The Anthropic key is read from a `.env` file next to `covergen.yaml`, parsed into
a private map, and handed straight to the Anthropic client. It is never put in
`process.env`, because the test runners inherit that environment and some suites
call the real API when they see a key. A variable already set in the
shell wins over the `.env` value. When no key is found, covergen warns at startup
and `run` and `sweep` fail at generation.

## Per-repo requirements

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
- **bun test**: `bun --version` must work. Nothing else is needed; lcov is
  requested on the command line. bun has no coverage include flag, so covergen
  trims the lcov to the file under test after each gate run.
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

### The Go runner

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

### The node:test runner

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

### The Rust runner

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

## Reading a run

`run` and `sweep` print a markdown report. It opens with the mutation score,
above the coverage numbers, because a test that raises coverage without noticing
a broken line is the thing this tool exists to avoid:

```
Tests that catch regressions: caught 7 of 9 planted bugs (78%).
```

The accepted-tests table has these columns:

| Column | What it holds |
|---|---|
| Spec | The spec file the test was written into, relative to the repo cwd |
| Symbol | The enclosing function or class covergen aimed at, or `path:line` when it could not detect one |
| Lines newly covered | How many source lines went from zero hits to nonzero, with the first eight line numbers |
| Before | Line coverage of the source file before the test |
| After | Before plus the measured gain |
| Planted bugs caught | `killed/tried`, or `n/a` when the spot-check was off or no operator applied |
| Assertions | The matcher names the test uses, so a row of `toBeDefined` is visible without opening the file |

Rejected candidates are grouped by status, largest group first, each entry
naming the symbol, the spec path, and the first line of the last error. A
candidate rejected for weak assertions also lists every mutant it survived, one
line each, which is the concrete answer to what the test failed to notice. The
report ends with token usage (input, output, cache read, cache write) and a note
telling the reviewer to check that the assertions describe intended behavior and
not just current behavior.

### Why a test gets rejected

Every reason a candidate can be turned away, in the order the pipeline applies
them. The first nine are rules in `src/rules.ts`, checked on the text before
anything is run, and they apply again to every repaired candidate. A repo can turn
any of them off with `disable_rules`.

| Reason | The test is rejected because it |
|---|---|
| `no-sleep` | Sleeps or waits on a timer instead of driving time directly |
| `no-deadline-poll` | Polls a fixed number of times with a sleep between attempts and no wall-clock deadline or context timeout. pass^k on one machine cannot see it: the test passes k times alone and fails the first time it shares a runner |
| `no-os-specific` | Assumes one operating system (a `/proc` or `/sys` path, a `syscall` constant, the Keychain, a hardcoded path limit, or a `runtime.GOOS` branch that skips nothing) without a guard that skips. Go, vitest, jest, bun and pytest |
| `no-real-network` | Makes a real HTTP call with no stub anywhere in the file |
| `no-real-clock` | Reads the real clock without freezing time first |
| `no-skipped-tests` | Contains a skipped, pending, todo or x-prefixed example |
| `no-tautology` | Asserts a literal against itself, so it cannot fail |
| `no-snapshot-only` | Has a snapshot as its only assertion, which records behavior rather than specifying it |
| `behavioral-evidence` | Never calls the code under test with an input (`declaration_snapshot`), or asserts only with matchers that pass whatever the code did (`tautological`) |
| `build_failed` | Did not compile or load, or failed a `validate` command |
| `test_failed` | Ran and failed, after its repair rounds |
| `flaky` | Passed at least once but not `gate.k` times in a row |
| `no_coverage_gain` | Covered no new line, or lost one another spec had |
| `weak_assertions` | Kept passing while the lines it covers were broken, missing `mutation.min_killed` or `mutation.min_killed_ratio`, or covered only lines no operator could break at all ("no bug could be planted", unless the entry sets `allow_no_mutants`) |

The rejection that matters most is the last one. A test that raises coverage
without noticing a broken line is worse than no test: it costs a review, it costs
a CI slot on every run forever, and it reports confidence that is not there.

### Candidate statuses

| Status | Meaning | What to do |
|---|---|---|
| `generated` | Written by the model, not yet gated | Nothing; a run should not end here |
| `rule_violation` | Tripped a rule in `src/rules.ts` before the gate ran | Read the reason. If the rule was wrong, fix the rule, not the test |
| `build_failed` | Did not compile or load, or a `validate` command exited nonzero | Read the error; usually a bad import or a lint rule the idiom pack does not mention |
| `test_failed` | Ran and failed after the repair rounds | Usually the model misread the code. Check the segment in the report |
| `flaky` | Passed at least once but not `gate.k` times in a row | Real flakiness in the code or the suite. Worth investigating on its own |
| `no_coverage_gain` | Passed but covered no new lines, lost lines, or produced no lcov | Often means another spec already covers those lines |
| `tautological` | Every assertion is a weak matcher: `toBeDefined`, `toBeTruthy`, `not.toThrow`, a snapshot, a value compared to itself | Assert the value the code returns. `toBeFalsy`, `toBeNull` and `be_nil` are not weak and are never rejected for it |
| `declaration_snapshot` | Never called the code under test with an input, so it pins a declaration rather than behavior | Call one exported function with a real argument. Both verdicts share one repair round with `weak_assertions` |
| `os_specific` | Reaches for something only one operating system has, with no platform guard that skips | Use the portable equivalent (`t.TempDir()` for files), or guard it with `if runtime.GOOS != "linux" { t.Skip(...) }` |
| `weak_assertions` | Passed and gained coverage but missed the mutation floor or ratio | The test runs the code without asserting on it. The PR body names the planted bugs it let through |
| `accepted` | Passed everything and was written into the spec file | Review it like any other code |
| `frozen` | The same test text was already tried in an earlier run, or is already accepted | Nothing. Frozen hashes are skipped so no tokens are spent on them |

Every status except `generated`, `accepted` and `frozen` freezes the candidate's
hash, so a chronic non-improver is never generated again.

### What lands in .covergen/

Inside each target repo, at `<repo root>/.covergen/` (or whatever `state_dir` says):

| Path | Contents |
|---|---|
| `state.json` | Version, frozen hashes, accepted hashes, and the last 20 run summaries. Written atomically |
| `candidates/<status>-<hash>.<ext>` | Every candidate's final code, accepted or not, named by status and the first 12 characters of its hash |
| `last-run.md` | The report from the most recent run, same text that went to stdout |
| `runs/<id>.json` | One journal per run: the accepted spec paths and hashes, tokens so far, and how the run ended (`finished`, `aborted`, `reverted`, with the reason). Rewritten after every gate decision |
| `baseline/<fingerprint>-<entry>.lcov` | Cached whole-suite baselines, keyed by HEAD plus dirty file contents plus the entry's cwd, runner and source globs |
| `coverage/<stamp>/` | Scratch coverage output, one directory per runner invocation |

Each candidate file starts with comment header lines (`#` for Ruby, `//`
otherwise): `status`, `spec`, `source` with the line range and symbol,
`attempts`, `newly covered` when a delta exists, and `last error` when there was
one. `candidates/` is cleared at the start of each run.

The nightly script writes its own logs and reports to `.covergen/logs/` inside
this covergen checkout, not inside the target repos.

## Adding a repo

1. Add an entry to `covergen.yaml` with `name`, `root`, `runner` and `sources`.
   Set `cwd` if the suite runs from a subdirectory. Set `command_prefix` if the
   suite needs a version manager or a container.
2. Run `covergen preflight --repo <name>` and do whatever it asks. Every runner
   must be able to write an lcov file; that is the one hard requirement.
3. Point `idiom_pack` at a markdown file describing how tests are written in that
   repo. The packs in `idioms/` cover rspec, vitest on Next.js, bun test, and
   Jest on Expo, pytest and Go, and they ship inside the installed package, so
   `./idioms/rspec.md` resolves to the bundled pack when your own config
   directory has no such file. A repo without a pack still works, it just gets
   less guidance.
4. Set `spec_template` if the repo does not follow the runner's default layout.
5. Add `validate` commands so the repo's own typecheck and lint gate every
   candidate.
6. Run `covergen baseline --repo <name>` to see where the coverage holes are,
   then `covergen run --repo <name> --file <one file> --dry-run`.

## Adding a runner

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

## Unattended sweeps

`covergen sweep --all` runs every repo in covergen.yaml, in config order, under
one pair of run-wide ceilings. It is the mode a cron job or a launchd timer
runs: no session watches it, so the stop conditions and the report matter more
than the output on stdout.

```bash
covergen sweep --all --limit 5 --max-minutes 240 --report .covergen/logs/sweep.json
```

A repo with `sweep: false` in its config entry is left out. A repo that fails
preflight, times out on its baseline, or matches no sources is logged and
skipped with a reason: one bad repo never ends the run.

### The two ceilings

| Ceiling | Config key | Default | What it counts |
|---|---|---|---|
| `--max-tokens <n>` | `sweep.max_tokens_per_run` | `0`, off | Tokens across every repo in the run |
| `--max-minutes <n>` | `sweep.max_minutes` | `300` | Wall clock from the start of the run |

Both are enforced on both generators, which is the difference from
`claude_code.max_tokens_per_sweep`: that one guards a single pipeline run on the
subscription backend, these guard the whole night on either backend. They apply
to `run` and to a single-repo `sweep` as well, so one invocation cannot outspend
the ceiling either.

When a ceiling is reached the candidate in flight finishes, and every remaining
target and repo is skipped. The run report, the printed summary, and the PR body
of every emitted report all say so, so a short night is never mistaken for a
clean one.

Pick the token ceiling with the subscription in mind: that usage window is shared
with every interactive session and scheduled job on the account, so a sweep
allowed to spend all of it overnight leaves your own morning session with none.

### Draft PRs

`--pr` turns each repo that accepted a test into a draft PR, which is what makes
the mode worth running unattended: the morning finds PRs, not dirty checkouts.

Per repo, covergen branches `covergen/<yyyymmdd>-<random>` from the commit the run
was proved on, commits the spec files it wrote and nothing else, pushes that commit by
its id with an explicit `<commit>:refs/heads/<branch>` refspec, and runs
`gh pr create --draft` against the repo's default branch (read from `origin/HEAD`,
`main` when there is none) with the same report `sweep` prints. The branch name is
asserted to start with `covergen/` immediately before the push, so a default branch is
never the target. The checkout is put back on the branch it started on afterwards, unless
you switched it or git refuses. "Killing a run" below says what happens then, and which
commits of yours the PR can hold.

Two refusals are deliberate:

- **A dirty checkout is skipped**, before the run rather than after. The commit
  names the paths covergen wrote, so an edit that was already there would either
  be swept into the PR or block the commit. Commit or stash first. covergen's own
  state directory does not count as dirty.
- **`--dry-run --pr` opens nothing.** A dry run writes no spec file, so there is
  nothing to commit; the report says so per repo rather than implying a PR exists.

`gh` must be on PATH and authenticated for the target remote. `--pr` also works
with `--repo <name>` for one repo.

### Splitting a big night into part PRs

A PR nobody can review is a PR nobody merges, so the size of the review, not the
size of the run, decides how many PRs a repo gets. When a repo's accepted spec
files add up to more than `sweep.pr_max_lines` (600 by default,
`--pr-max-lines <n>` to override), covergen packs them greedily in accepted order
and opens one draft PR per group, titled `... (part k of n)`.

Every part is branched on its own from the commit the run was proved on (see
"The base a run is proved on"). They are not stacked:
any part can merge alone, and the parts can merge in any order. Each body lists
its own spec files with their line counts and links the other parts, and the
report records every URL under `repos[].prUrls`.

A file larger than the whole budget gets a part to itself rather than being
split, because a spec file is only reviewable whole. `sweep.pr_max_lines_per_file`
(500) is what keeps that rare: once a spec reaches it the run stops adding
segments to that file and leaves the rest for the next run.
`segments.max_per_file` bounds how many candidates a source file gets, not how
many lines they add, so the two ceilings do different jobs.

Pick `--limit` by the number of PRs you are willing to read, not the number of
files. A logic-only sweep accepts roughly one test per 90 lines of spec, so about
six or seven accepted tests fill one 600-line PR. `--limit 5` is usually one PR,
`--limit 10` is one or two, and `--limit 25` is a morning of reviewing. The
nightly examples below use `--limit 5` for that reason.

### The run report

`--report <path>` writes one JSON file per run: start and end times, the ceiling
that stopped it if one did, and per repo the targets attempted, tests accepted,
rejected candidates by reason, tokens spent, and the reason nothing ran when
nothing did. The same thing goes to stdout at the end, one line per repo. A repo
that failed after its candidates were gated still reports why each one was
rejected, so the JSON says what that checkout's `last-run.md` says.

Two of those fields are the quality record, and they are stable names meant to be
read by whatever keeps the coverage ledger:

| Field | Meaning |
|---|---|
| `mutation` | Run-wide `{ killed, tried, score }`. `score` is killed over tried, rounded to three decimals, or `null` when nothing was mutated |
| `repos[].mutation` | The same three fields for one repo |
| `repos[].acceptedSpecs[]` | One entry per accepted test: `spec`, `symbol`, `newlyCovered`, `mutantsKilled`, `mutantsTried`, and `assertions`, the matcher names the test uses |
| `repos[].coverage` | `{ before, after }`, each `{ sources, all }` and each of those `{ covered, total, pct, files }`. `sources` counts the repo's `sources` minus `exclude`, `all` counts everything the report instrumented. Absent when the repo never ran |

`mutation.score` is the number to track over time. Coverage says how much of the
code the suite runs; the mutation score says how much of it the suite actually
checks.

Exit codes are the usual ones: `0` when at least one test was accepted, `2` when
none was, `1` for a config error or a ceiling that is not a whole number, `130`
when a signal stopped the sweep.

### The base a run is proved on

A test is only proven against the commit it ran on, so an unattended run does two
things about that commit.

Before the run, each checkout is fast-forwarded to its default branch
(`refresh_base: true`). This is only ever a fast-forward. A checkout with
uncommitted changes, or on a branch holding commits that are not on the default
branch, is left exactly where it is and the report says why. Nothing here
discards a commit, and nothing here is fatal: a checkout that cannot be
refreshed is used as it is.

At PR time, the branch is cut from that same commit rather than from the default
branch re-resolved hours later. Two things go wrong when it is not. The branch
carries tests that were never run against their own base, and a checkout holding
modified files cannot be moved to the newer commit at all, which is how a night
of accepted tests once ended with no PR. When the default branch moved during the
run, the PR body says so: "Base moved by N commits during the run." The PR merges
as it is; nothing is rebased. When the branch still cannot be cut from that
commit, it is cut from HEAD instead and the body says that too, because a PR with
a note on it beats proven tests left on disk.

When the base moved, the accepted specs are also re-run on the newer commit
before the PR opens. This happens in the run's own checkout, which already has
its dependencies: the specs go into a temporary commit on a detached HEAD, that
commit is rebased onto the default branch, each spec runs alone with the same
per-spec command the gate uses, and the checkout goes back to the swept commit
with the specs uncommitted again. The PR branch is still cut from the swept
commit either way. There are three outcomes:

- Every spec passes on the new base: the PR opens as usual, and the body adds
  "All accepted specs re-verified on <sha>."
- Some specs fail: the PR still opens, because every test in it passed on the
  commit it is cut from. The title is prefixed "needs rebase:" and the body lists
  each failing spec with the first assertion line of its failure. A spec whose
  change conflicts with the new base during the rebase counts as failed.
- The re-run is skipped: the base moved by more than `sweep.reverify_max_commits`
  commits, or the run is past its `sweep.max_minutes` ceiling, or a tracked file
  other than the specs is changed or staged in the checkout, or the new base adds a
  file where an untracked one is, or the re-run stopped on an error. The PR opens as
  usual. Its body gives the reason, and says that the tests passed on the swept commit
  and still have to be run on the current default branch before you merge.

The run's output names the files that were in the way, or the error. The PR does not. Of
your uncommitted files it names only the source a test was written for, and it holds no
error text of git's and no full path under the repository, your home folder or the
temporary folder. It does quote lines your test runner printed about a covergen test. Full
paths are taken out of those, and a file they name in another way stays.

Your own work in the other files of that checkout stays. Every move is a plain
checkout, which git refuses when it would lose an edit, and an edit made while a spec
runs also counts as a reason to skip. When git refuses the way back, or you committed or
switched branches during the re-run, the checkout stays where it is, no PR opens, and the
output prints the commands that bring the specs back before the `pr --from` line. A commit
you made on no branch is named there too, with the command that keeps it. Ignored files
are the exception git itself makes: a checkout can replace one with a file or a folder that
a commit tracks. The re-run checks for that once, before it starts: at each path the new
base adds, at every folder above it, and inside a folder of that name.

The report carries these per repo: `repos[].baseSha` is the commit the run was
proved on, `repos[].baseRefresh` is what happened to the checkout before it,
and `repos[].reverify` is `{ base, failed: [{ spec, line }] }` for the re-run,
with a `skipped` reason when there was none, which can name your files.

### Not generating for a file twice

Covergen reads coverage, and an unmerged PR does not change coverage. Two
consecutive nights will otherwise pick the same uncovered file, spend the same
tokens on it, and open a second PR that collides with the first.

So with `--pr`, every open PR on a `covergen/` branch is read before targeting
and the files those PRs write are taken off the list. A repo whose matched
sources are all covered that way is skipped for the night with reason
`open_pr_backlog`, and the run summary names the count. Merge or close the
backlog and the next run picks the files up again. `gh` answering with anything
else excludes nothing, which is the behavior from before this existed.

### Killing a run

SIGINT (Ctrl-C), SIGQUIT (Ctrl-\), SIGTERM and SIGHUP (a closed terminal) are handled
by every command that plants bugs, tries out tests or opens a pull request: `run`,
`sweep`, `audit`, `compare`, `explore` and `pr --from`. After one signal:

- a planted bug comes out, the source is byte for byte what it was, and no other bug
  goes in;
- the test at the gate is dropped, so no test is kept that the gate had not passed;
- no new model call starts, and `sweep --all` goes on to no other repo. A model call or
  a test run already under way is waited for;
- tests accepted before the signal stay in their spec files, and
  `.covergen/runs/<id>.json` names them. Unless the final combined check had finished,
  they were proven one at a time but never together, so review them before committing.
  A `--dry-run` leaves none;
- `audit --pr`, `audit --fix --pr` and `pr --from` open no pull request, unless `gh` was
  already opening it. They print the `pr --from` line that opens it later;
- `sweep --pr` still opens the draft PR for the tests it had accepted, also when the
  signal lands while it commits, pushes or opens. A second signal then stops it;
- `audit --fix` keeps the rewrites it had accepted and prints the `--resume` line. A
  removal it had not finished proving is put back.

The process exits `130` once the work in hand is done, which can take a while. Plain
`audit`, `pr --from` and every command given `--pr` say which signal it was: `130` for
SIGINT, `143` for SIGTERM, `129` for SIGHUP and `131` for SIGQUIT. A signal between two
generators of `compare` can end it by that signal instead. An `audit` stopped before it was
done writes no report.

Once a pull request is being opened, git and `gh` run in their own process group, so a
Ctrl-C in the terminal does not cut them halfway. The step in hand is finished, and a
second signal ends it if it is a fetch, a commit, a push or `gh`. When no pull request
opened, after a signal or a failure, the checkout is back on the branch it was on with the
same index and files, except files git ignores, and one line says what exists. The new
local branch is never deleted: the line names it and the `git branch -D` command that
removes it, and a second try makes a branch of its own. If you switched branches meanwhile, the checkout stays where
you put it. If the checkout cannot go back, for example because a commit of yours has its
editor open, the line says which branch it is on and how to get back, and the commands that
bring the tests back into the checkout are printed before the `pr --from` line. If git's
index was held before the commit, the tests can stay staged, and the line says so.

The pull request holds covergen's commit and every commit under it that is not on the
default branch yet. A commit of yours that you had not pushed when the run started goes
along, so push it or move it to another branch first. A commit you make once the pull
request is being opened does not. If git refuses the tested commit, the branch is cut from
HEAD, and a commit you made during the run goes along too. The pull request then says it
was cut from HEAD. The two audits settle on their commit later. `audit --pr` takes along
every commit you make until it starts to open the pull request, and `audit --fix --pr`
every commit you make until the audit itself is done and the fixes start.

A commit you make on covergen's branch is named in one line when the pull request opens.
When none opened, the next `sweep --pr` skips that repo as dirty and names the journal and
the `pr --from` line that opens the pull request.

A spec you edit or stage once covergen has committed it is left as you made it, and one
line says so. An edit before that, while covergen fetches or runs the tests on a moved
base, goes into the pull request. Other work you stage meanwhile stays staged. While a
commit hook runs covergen cannot tell your edit of a spec from the hook's own, so it puts
the spec back and prints the `git show` command for the version it replaced.

Every git and `gh` command covergen starts runs that way, the fetch before a sweep too, so
they cannot ask for a password in the terminal: load your key into the ssh agent, set up a
git credential helper or run `gh auth login` first. A pull request that fails for that
reason says so before the `pr --from` line. A git hook that ignores SIGTERM outlasts a
second signal, and covergen waits for it.

At any other time a second signal ends the process at once. It leaves no planted bug and
no unproven test either, but the journal can be missing or still say `running`, and a
test runner or a git command that was started can go on for a while by itself.

A hard kill (`kill -9`, the out-of-memory killer, a power cut) cannot be caught, so any
command that plants bugs can leave one behind. To recover, look at `git status` and
`git diff`: a planted bug is a change to one line that you did not make.
`git checkout -- <file>` puts a committed file back. If the file also holds your own
uncommitted work, undo only that line.

A crash also keeps the tests already accepted, and closes the journal as
`status: aborted` with the error as its reason. A run that reaches the end and finds
that its accepted specs pass alone but fail together rolls back every spec it wrote,
exits non-zero, records nothing as accepted, and writes the reason into `last-run.md`
under "Reverted" and into the journal as `status: reverted`.

### Opening the PR a killed run never opened

```
covergen pr --from .covergen/runs/<id>.json
```

Reads the journal, looks its repo up in covergen.yaml, and opens the draft PR
for exactly the specs it names. Nothing is regenerated and no gate is re-run:
those tests already passed one, and the point of this command is not paying for
them twice.

It also reads audit journals, the ones `audit --fix` and `audit --pr` write. One
of those opens a PR when it records at least one accepted rewrite or one proven
removal, and commits every spec file the run changed, a file the cut deleted
included. A changed spec must still hash to what the run recorded, and a deleted
one must still be absent; a file that is back refuses the PR like an edited one.

It refuses rather than guesses. A spec the journal names that is gone, or whose
contents no longer hash to what the run recorded, stops the command with that
file named, because a PR built on an edited spec would claim a gate result the
code in it never earned. Put the file back, or run covergen again.

A journal that was never closed, which is what a run killed before crashes were
journalled leaves, is warned about rather than refused: the other thing it can
mean is a covergen run still using that checkout.

The branch is cut from the journal's `baseSha`, the commit those tests were
proven on, and the PR splits into parts under `sweep.pr_max_lines` the way a
sweep's does. The run never reached the step that proves the accepted specs pass
together, so the body says so and asks for one suite run before merging.

### A cron line

```cron
0 2 * * * cd /path/to/covergen && /usr/local/bin/covergen sweep --all --pr --limit 5 --max-minutes 240 --report .covergen/logs/sweep-$(date +\%Y\%m\%d).json >> .covergen/logs/sweep.log 2>&1
```

Whole-suite baselines need each repo's database and toolchain, so this is a
local job on the machine that can run those suites, not a cloud routine. Percent
signs are escaped because cron eats them.

## Scheduled local runs

Whole-suite baselines need the repos' databases and toolchains, so the headless
mode is a local job, not a cloud routine.

```
scripts/nightly-sweep.sh [repo ...]     # every repo in covergen.yaml by default
COVERGEN_LIMIT=10 COVERGEN_DRY_RUN=1 scripts/nightly-sweep.sh rails-api
```

For each repo with a clean working tree it checks out `covergen/nightly/<date>`,
runs `sweep`, commits the accepted tests with the report as the commit message,
and switches back to the branch it started on. Repos with a dirty tree are
skipped. When nothing is accepted or the run fails, the branch is deleted. It
never pushes and never opens a PR. Reports and logs land in `.covergen/logs/`.
`COVERGEN_BRANCH_PREFIX` changes the branch prefix.
`scripts/com.covergen.nightly.plist` is a launchd template for 02:30 daily; edit
the two paths before installing it.

What to do with the branch it leaves:

1. Read `.covergen/logs/<date>-<repo>.md`, which is also the commit message.
   Check the accepted table, then read the tests themselves.
2. Push the branch by hand once you are satisfied. The job does not push.
3. Open the PR by hand. This script never opens one; `sweep --all --pr` is the
   path that does.

## What covergen optimizes for

Coverage is the instrument, not the goal. The goal is a suite that fails when the
code breaks, so covergen would rather add five tests that catch planted bugs
than fifty that pad a percentage. That principle decides what it aims at. Targets are ranked
by `--order value`:

```
score = sqrt(uncovered) * branchWeight * churnWeight * importWeight
```

`branchWeight` is the branch density of the uncovered text, `churnWeight` counts
commits in the last 180 days, `importWeight` counts the files importing this one.
Size sits under a square root, so it separates comparable files instead of
deciding the ranking: a small dense module outranks a large moderately branchy
one, and a flat schema or constant table scores near zero however red it is,
because a test over it executes lines and asserts nothing anyone would miss.
Segment selection inside a file weights by branch density the same way, and the
mutation spot-check enforces the principle at the other end. `covergen baseline
--repo <name> --top 20` prints the ranking with its components, so the file at
the top can be argued with, and `--order gap` is still there when the biggest
hole really is the point. Reasoning: decision 19 in
[docs/DECISIONS.md](docs/DECISIONS.md).

## What gets accepted

A candidate test is kept only if it builds, passes `gate.k` times in a row,
covers at least one line that was uncovered before, loses none, passes every
`validate` command, and catches both `mutation.min_killed` planted bugs and
`mutation.min_killed_ratio` of the ones tried when the spot-check produced any. Rules in `src/rules.ts` reject sleeps, real network,
real clocks, skipped tests, tautologies, snapshot-only tests, and tests with no
assertion at all, before the gate runs. Failures get up to `max_repair_rounds`
chat-continuation repairs, then the candidate is frozen and never regenerated.
Each accepted test raises the bar for the next one in the same run, so two tests
for the same lines cannot both land.

Coverage gain is measured against the whole suite. Coverage loss is measured
against a run of the same spec file alone, taken before the splice, because the
gate runs one spec file at a time and lines other specs cover would otherwise
look lost.

## Troubleshooting

**`rspec preflight failed in <cwd>: bundle exec rspec --version exited N`**
The bundle is not installed or not reachable. Run `bundle install` in the target
repo, or set `command_prefix` if the suite runs inside a container or needs a
pinned Ruby (`["rbenv","exec"]`).

**`rspec preflight failed: no Gemfile.lock at <paths>`**
Run `bundle install` in the target repo.

**`rspec preflight failed: simplecov-lcov is not in <lockfile>`**
Run `bundle add simplecov-lcov --group test`, then paste the spec_helper snippet
preflight prints into `spec/spec_helper.rb` or `rails_helper.rb`, at the very
top, before any app code is required.

**`vitest preflight failed: no coverage provider installed for <repo>`**
Run `npm i -D @vitest/coverage-v8` (or install
`@vitest/coverage-istanbul`) in the repo cwd or root. Pin the provider to the
same major as the repo's vitest, or vitest warns about mixed versions.

**`bun preflight failed in <cwd>: bun --version exited N`**
Install bun, or set `command_prefix` if the suite runs inside a container.

**`jest preflight failed: jest is not installed for <repo>`**
Run `npm i -D jest`. The message lists both paths that were checked.

**`baseline run produced no lcov for <repo> (exit N)`**
The suite ran but wrote no lcov file. The message is followed by the last 40
lines of the runner's output, which is usually enough to see why. The `baseline`
command reports the same condition as `no lcov produced for <repo>` with the last
30 lines. Common causes: the coverage reporter is not wired up (re-run
`preflight`), or the suite died before writing coverage.

**A suite that calls the real API when a key is present**
Some suites hit the real Anthropic API when they see a key in the
environment, which times them out and produces no lcov. covergen keeps the key
out of `process.env` for exactly this reason. If you see this, check that the key
is not exported in your shell or the repo's own `.env`.

**Jest paths with parentheses**
Jest treats positional arguments as regexes, so a path like
`src/app/(app)/x.test.tsx` matches nothing. covergen passes files with
`--runTestsByPath`. If you invoke Jest yourself while debugging, do the same.

**`model reply truncated at max_tokens=<n>`**
The candidate was cut off mid-file. Raise `anthropic.max_tokens` in
covergen.yaml. The default is 16384; a smaller value silently truncated component
tests before this was made a loud error.

## Results so far

Dry runs on 2026-09-02 against six private repos, one target stack per runner,
one to four target files each, across all four runners that existed then. Eight
ship today; the four added since are covered by fixtures rather than by a dry run
against a real repository, which `docs/SUPPORT.md` records row by row. Repo names
are generic here; the stack and the measured coverage change are the parts that
matter:

| Repo | Runner | Example | File coverage |
|---|---|---|---|
| react-app | bun test | a payment-availability helper, one typecheck repair round | 50.0% to 93.8% |
| rails-api | RSpec | a service object's API client method | 94.4% to 100% |
| rails-monolith | RSpec | an order state-change service | 91.7% to 100% |
| next-app | Vitest | a prompt-building module, four accepted candidates | 87.0% to 97.4% |
| node-api | Vitest | an admin list component, new spec file | 17.2% to 100% |
| mobile-app | Jest | a map screen | 0% to 100% |

Every accepted test was re-run by hand and passed its repo's typecheck and lint.

### Demo batch, a real run

`covergen sweep --repo rails-api --limit 10` on 2026-09-03: 10 files targeted, 5
candidates generated, 5 accepted, 556 s including a cached whole-suite baseline.
The tests were written, uncommitted, into a scratch worktree of the target repo.

| Spec | Coverage of the source file |
|---|---|
| a model spec (new) | 75.0% to 100% |
| a model concern spec (new) | 78.3% to 100% |
| a second model concern spec (new) | 73.7% to 100% |
| a service spec (extended) | 94.4% to 100% |

Two Layout/IndentationConsistency offenses were autocorrected by hand
afterwards. The rubocop `validate` step added the same day catches these before
acceptance.

## Development

```bash
npm run dev -- run --repo rails-api --file app/services/foo.rb   # tsx src/cli.ts
npm test           # vitest run
npm run test:watch # vitest
npm run typecheck  # tsc --noEmit plus the test tsconfig
npm run build      # tsc into dist/
npm start -- --help
```

TypeScript, Node 22, ESM with NodeNext, so relative imports end in `.js`.
commander for the CLI, Zod plus YAML for config, pino for logging, Vitest for
tests, `@anthropic-ai/sdk` for generation. There is no database; per-repo state
lives in `<repo>/.covergen/`.

Tests are `*.test.ts` beside the source file they cover, 33 of them today.
`src/types.ts` is the contract between pipeline stages: change it deliberately
and update every consumer. Other conventions from `CLAUDE.md`:

- Lean. No abstractions for hypothetical futures.
- Never run a model in CI.
- Never open a PR without an explicit go-ahead. `sweep --pr`, `audit --pr` and
  `pr --from` are the only paths that push; every other run leaves the work in
  the checkout.
- The Anthropic key never enters `process.env`.
- Runners shell out with `execFile`, honor `commandPrefix`, and always write lcov
  to a path they return.
- No em dashes in any written output.
