# Reading a run

Part of the [covergen](../README.md) docs. Related: [what gets accepted](what-gets-accepted.md), [troubleshooting](troubleshooting.md).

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
| Planted bugs caught | `killed/tried`, with a not judged count when planted runs timed out; `n/a` when the spot-check was off or no operator applied |
| Assertions | The matcher names the test uses, so a row of `toBeDefined` is visible without opening the file |

Rejected candidates are grouped by status, largest group first, each entry
naming the symbol, the spec path, and the first line of the last error. A
candidate rejected for weak assertions also lists every mutant it survived, one
line each, which is the concrete answer to what the test failed to notice. The
report ends with token usage (input, output, cache read, cache write) and a note
telling the reviewer to check that the assertions describe intended behavior and
not just current behavior.

## Why a test gets rejected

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
| `weak_assertions` | Kept passing while the lines it covers were broken, missing `mutation.min_killed` or `mutation.min_killed_ratio`, or covered only lines no operator could break at all ("no bug could be planted", unless the entry sets `allow_no_mutants`). Timed-out planted runs are not judged and never count as weak |

The rejection that matters most is the last one. A test that raises coverage
without noticing a broken line is worse than no test: it costs a review, it costs
a CI slot on every run forever, and it reports confidence that is not there.

## Candidate statuses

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

## What lands in .covergen/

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
