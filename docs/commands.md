# Commands

Part of the [covergen](../README.md) docs. Related: ["Unattended sweeps"](unattended-sweeps.md), ["Killing a run"](unattended-sweeps.md#killing-a-run), [audit](audit.md), [explore mode](explore-mode.md).

Global options, valid before any subcommand:

| Option | Meaning |
|---|---|
| `--config <path>` | Path to covergen.yaml. Default `./covergen.yaml` |
| `--log-level <level>` | `trace`, `debug`, `info`, `warn`, `error`, `fatal` or `silent` |
| `--version` | Print the installed covergen version |

```
covergen run       --repo <name> --file <rel...> [--dry-run] [--fast] [--refresh-baseline]
covergen sweep     (--repo <name> | --all) [--pr] [--changed-since <ref>] [--limit <n>] [--dry-run]
                   [--order <mode>] [--pr-max-lines <n>] [--max-tokens <n>] [--max-minutes <n>]
                   [--report <path>] [--refresh-baseline]
covergen preflight --repo <name> [--deep]
covergen baseline  --repo <name> [--top <n>] [--scope <sources|all>]
covergen audit     --repo <name> [--limit <n>] [--report <path>] [--deep] [--pr]
                   [--min-savings-ms <n>] [--fix] [--max-fixes <n>] [--resume <journal>]
covergen audit     --repo <name> --gaps [--changed-since <ref>] [--limit <n>] [--report <path>]
covergen audit     --repo <name> --gaps --fix [--pr] [--max-fixes <n>] [--limit <n>] [--report <path>]
covergen audit     --repo <name> --gaps --changed-since <ref> --fix [--pr] [--max-fixes <n>] [--limit <n>] [--report <path>]
covergen audit     --repo <name> --resume <journal> [--pr]   # finishes an --fix or a --gaps --fix run
covergen pr        --from <journal> [--pr-max-lines <n>]
covergen explore   --repo <name> [--dry-run] [--limit <n>] [--max-pages <n>] [--max-clicks <n>]
                   [--show-prompt]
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
credentials and the gate: [docs/explore-mode.md](explore-mode.md).
To watch the whole loop with no model and no live site, run `npm run demo:explore`
(see [Try it](explore-mode.md#try-it)).

| Flag | Meaning |
|---|---|
| `--repo <name>` | Required. A repo name with an `explore:` block |
| `--dry-run` | Report only: crawl, rank and print the uncovered flows, generate nothing |
| `--limit <n>` | Most open flows to generate specs for, overriding `explore.max_specs`. At most 20 |
| `--max-pages <n>` | Override `explore.max_pages` for this crawl |
| `--max-clicks <n>` | Override `explore.max_clicks`: click at most this many harmless controls to find pages no link reaches. `0` never clicks, at most 200 |
| `--show-prompt` | With `--dry-run`, print the prompt blocks for the top-ranked open flow |

It stops between flows at `sweep.max_tokens_per_run` and `sweep.max_minutes`.
SIGINT, SIGTERM, SIGHUP or SIGQUIT marks the journal aborted and keeps the specs already
written. Exit 0 with a spec written, 2 with none, 130 on a signal, 1 when the session
check fails. During the crawl, which is all `--dry-run` does, SIGTERM and SIGHUP exit 1
and SIGQUIT exits 131.

## Which files a percentage is measured over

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

## Exit codes

Exit codes: `0` at least one test was accepted, `2` nothing was accepted (a
normal outcome, not an error), `1` something broke, `130` a signal stopped the run
(see ["Killing a run"](unattended-sweeps.md#killing-a-run), which also says which
commands use another code for another signal). `preflight` exits `0` on OK and `1` on
FAIL. `audit` exits `0` when it flagged at least one case and `2` when it flagged none;
with `--gaps`, `0` when it listed at least one bug, `2` when it listed none, and `1` when
the suite started failing by itself or a source was edited during the run; with
`--gaps --changed-since`, `0` when it listed a changed line no test runs or a bug, `2` when
both lists are empty, and `1` and `130` as for `--gaps`; with
`--gaps --fix`, `0` when it added at least one test and `2` when it added none, a resumed
run's earlier tests included, and `130` on a signal, after the line that finishes the run
(with `--pr`, the code that names the signal, as for `audit --fix --pr`); with
`--gaps --changed-since --fix`, the same, where a test for a changed line counts as well as
one for a bug, a resume included, and `1` when the tests for changed lines failed together and were taken out, or when
with `--pr` your branch or the changed code is not on `origin` yet. `run` and
`sweep` print a PR body to stdout and also write it to
`<repo>/.covergen/last-run.md`.
