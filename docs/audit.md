# audit

Part of the [covergen](../README.md) docs. Related: ["Killing a run"](unattended-sweeps.md#killing-a-run), [exit codes](commands.md#exit-codes), [configuration](configuration.md).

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
| `--gaps` | List the planted bugs on covered lines that no test in the suite catches, instead of judging cases (see below). Alone it only reports. With `--fix` it adds a test for each bug it lists, and with `--fix --pr` it opens a draft PR for those tests. Refused with `--resume` or `--deep`, and with `--pr` unless `--fix` is there too: a stopped `--gaps --fix` run is finished with `--resume <journal>` alone |
| `--changed-since <ref>` | With `--gaps` only: look at the source lines changed since this git ref, list the ones no test runs, and plant bugs only on the ones some test runs (see below). With `--fix` it adds tests for both, and with `--fix --pr` it opens one draft PR for them into the branch you are on. Refused without `--gaps` |
| `--pr` | The go-ahead to open a draft PR. Alone: cut the cases that catch nothing and cover nothing unique, and open a PR proposing it. With `--fix`: open the PR for the rewrites and removals the run made. With `--gaps --fix`, or with `--resume` on its journal: open the PR for the tests the run added, and with `--changed-since` into your branch, which has to be pushed |
| `--min-savings-ms <n>` | Leave a case alone unless cutting it gives back at least this many ms per run |
| `--fix` | Rewrite the weak cases and remove the redundant ones in the checkout. Calls the generator backend. Opens no PR unless `--pr` is given too |
| `--max-fixes <n>` | With `--fix`, rewrite at most this many cases per run (default 10), counted across a resume. With `--gaps --fix`, ask about at most this many bugs, counted the same way, and with `--changed-since` about at most this many places no test runs as well |
| `--resume <journal>` | Finish an `--fix` or `--gaps --fix` run a signal, a ceiling or a crash stopped, from its journal, without auditing or listing the gaps again. The journal says which kind of run it was. Implies `--fix` |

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
- A run that fails without timing out counts as caught, so a test that fails now
  and then can hide a missed bug and make the list too short. A timed-out run is
  left untried. Each entry on the list did pass the whole suite.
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

`--gaps --changed-since <ref>` asks both questions about one change, for example a
branch before it is merged: `covergen audit --repo <name> --gaps --changed-since main`.
It reads `git diff <ref>` for the lines that are new or changed in the checkout,
and reports two lists:

```
## Changed lines no test runs

- src/parking.ts:11 return parkingFee(hours) / 2;

## Planted bugs on changed lines no test catches

- src/parking.ts:5 numeric: 20 to 21, in: if (fee > 20) return 20;
```

What is in scope and what is not:

- Only files that match the repo's `sources` and are not tests or excluded count,
  as for `sweep --changed-since`. Deleted lines and deleted files have nothing to
  list. Untracked files are not in `git diff`, so `git add` a new file first. A
  renamed file counts for the lines edited in it, and a file marked `-diff` in
  `.gitattributes` counts like any other.
- A changed line is on the first list when the coverage run measured it at no
  hits, or when no test loads its file at all, in which case every changed line
  of that file is listed. A changed line the runner does not measure in a file it
  did measure (a comment, a blank line, a type) is not listed. This coverage run
  asks the runner for the whole project, so a file no test loads is reported.
- Bugs are planted only on changed lines some test runs, so the second list never
  names an unchanged line. `--limit` caps how many changed files get bugs
  planted, highest-value first, and never shortens the first list.
- The report and the JSON name the ref (`changedSince`), the changed files and
  lines in scope (`changed`) and the first list (`uncovered`), next to the usual
  `gaps`. When no source line changed, the suite is not run at all.
- Without `--fix` it only reports. `--resume` and `--deep` are refused as for
  plain `--gaps`, and `--pr` is refused for now.

`--gaps --fix` goes on to write tests for that list. It takes the bugs in report
order and asks the generator backend for each: one new test case that passes
on the code as it is and fails with that bug planted. The case is kept only when
all of this holds, checked in this order:

- it breaks none of the rules every generated test follows;
- it adds exactly one case, under a name no other case in the file has, and every
  case that was there keeps its name;
- it names no focus or skip spelling (`it.only`, `describe.only`, `fit`,
  `test.skip`, `#[ignore]` and the like), read as text, and it adds nothing
  outside its one case: no import, no setup hook, no call at the top of the
  file and no block around the case. Code outside the case runs under every
  name filter, so the check on existing cases further down would count it for
  each of them and could not see them silenced;
- the runner's own check on the file and the repo's `validate` commands pass;
- the new case passes `gate.k` times alone;
- it fails with the bug planted, and not because nothing compiled;
- no name filter can mix the new case up with an old one. Its name may not
  contain an existing case's name, be contained in one, or match one as a
  pattern. And with the bug planted, a run under each existing name still
  passes: the suite passed with that bug, so a failure there means that name's
  filter also runs the new case, for instance through the name of a block
  around it;
- each case the file already had, run alone by name, still covers every source
  line it covered without the new case, and still passes if it passed. This
  stands behind the list of spellings above, which cannot be complete: a reply
  that focuses the file on itself under a spelling the list does not know
  still fails here, because the other cases stop covering anything;
- the whole suite passes with it in place and covers every source line it covered
  before.

A new covered line is never required, which is the difference from `run` and
`sweep`: they still refuse a test that covers no new line. An accepted case is
appended to the spec file the config names for that source. A refused one leaves
that file byte for byte as it was and goes back to the generator with the reason,
up to `gate.max_repair_rounds` times. Each reason has its own message: for a test
that passed with the bug planted it names the line and the edit and says the test
passed on both versions. A rule violation, a source that changed while the reply
was on its way and a planted run that timed out are not sent back. A bug whose
replies were all refused is reported once, with the last verdict and the number
of replies.
Before a call is spent on the next bug, it is planted against the tests the run
has already added, and when one of them fails the bug is marked caught for free.
The command prints one line per bug: `added`, `caught by an added test`, `refused`
with the reason, or `not tried` with the reason.

Things to know:

- It refuses to start when a spec file it would write has uncommitted changes, when
  the runner cannot run one case by name, or when the suite fails with nothing added.
- `--max-fixes` caps the bugs asked about (default 10), counted across a resume.
  The ceilings `sweep.max_tokens_per_run` and `sweep.max_minutes` are checked
  between bugs, so a bug in hand finishes its repair rounds first.
- A bug whose line changed since the list was made is reported and skipped. So is
  one whose source has no spec file yet, or keeps its tests inside the source file.
- Some bugs change nothing a test could see. Those end as refused, which is not an
  error.
- What the check on existing cases proves is coverage, not execution: a runner
  does not say which cases it ran. So it says nothing about an existing case
  that covers no source line when run alone, and a focused reply would still
  silence such a case unnoticed. It also rests on the runner's name filter, so
  it is only as exact as that filter: the name rules above are there because a
  filter matches part of a name, and in some runners reads it as a pattern.
- An existing case that fails only now and then can fail one of those runs, and
  the reply is then refused as `cases_silenced` or `not_one_case` although it did
  nothing wrong. One that times out leaves the reply `not_judged`.
- The check costs three runs per case in the spec file for each reply that gets
  that far.
- If the run breaks partway, the lines for the bugs already decided are printed
  before the error, since the tests already added are in the checkout.
- The focus and skip check reads text, so it can refuse a harmless reply: a case
  that calls a function of its own named `fit(`, say. The model is told why and
  asked again.
- A case that cannot be bounded as one block (a one-line Ruby brace block, a Rust
  case under four or more attribute lines) is refused as `outside_case`, since
  nothing then shows the reply is only that case.
- On a signal the spec and the source in hand are put back and the tests already
  added stay. Nothing is committed or pushed unless `--pr` is given.

`--gaps --changed-since <ref> --fix` adds tests for both lists of a change, and
for nothing outside it. It lists first, then works in this order:

1. The changed lines no test runs. They go through the same generator, gate and
   repair rounds as `run` and `sweep`, cut to the changed lines: one reply per
   place, kept only when it runs at least one changed line that nothing ran
   before, loses no line, passes `gate.k` times and fails with a bug planted. The
   bugs go on the changed lines it reached, and on its other new lines only when
   none can be planted there. A test that runs only an old hole goes back with the
   reason. A file with no spec gets one.
2. The planted bugs on changed lines the suite misses, exactly as `--gaps --fix`
   does. A bug one of the new tests from step 1 already catches costs no call.

It prints one line per changed line, `now run`, `still not run` or `not tried`,
the last two with the reason, and then the usual line per bug.

Things to know about it:

- The tests are left in the checkout unless `--pr` is given too (see "The pull
  request for a change" below).
- It refuses to start when a spec either step would write has uncommitted
  changes. The changed sources themselves may be uncommitted.
- `--max-fixes` caps the places asked about in step 1 and the bugs asked about in
  step 2, each on its own. The token and time ceilings cover both steps together.
- Stopped in step 1, it keeps the tests added so far and never starts step 2:
  commit them and run the same command again, or with `--pr` use the `pr --from`
  line it prints. Stopped in step 2, it prints the `--resume` line like any
  `--gaps --fix` run.
- When the tests from step 1 pass alone and fail together, all of them are taken
  out again, step 2 is not started and the exit code is `1`.
- The bugs were listed before step 1, so a line it has just brought under test was
  not on the second list. Step 1 plants a few bugs there itself. Run the audit
  again to plant all of them.

`npm run demo:changes` shows it on `fixtures/changed-lines`, with the real vitest
and no model: a temporary git repo whose branch adds a function no test runs, a
file with no spec and a limit no test pins down, beside an old hole and an old
missed bug on main. One reply runs only the old hole and is sent back; three tests
are kept; the audit then finds nothing left in the change, and main's own missed
bug is still there, never asked about. Last it opens the PR against a bare
repository in the same temporary folder, with a stand-in for `gh`, and prints what
it asked for. Nothing leaves that folder.

The pull request. `--gaps --fix --pr` opens a draft PR for the tests the run
added, and `covergen pr --from <journal>` opens the same one later: both build
it from the journal alone, through one function, so no gate is run again and no
model is called. Only the spec files the run added a case to are committed. The
title is `covergen audit: N tests added for bugs the suite missed in <repo>`,
and the body says, in this order:

- how many planted bugs the suite passed with, and how many it fails on now;
- one table row per added test: its spec, its name, the source line, the edit it
  catches and its passes, then any bug an added test already catches;
- that line coverage is unchanged, or by how many lines it rose;
- the bugs still missed, each with the reason: asked about with no reply kept,
  not asked about, or left without a decision;
- that some planted bugs change nothing a test could see.

Things to know about it:

- `--gaps --pr` without `--fix` is refused: a listing has no test to open one
  with. A run that added no test opens nothing and says so, and so does
  `pr --from` on its journal.
- A spec that changed since the run wrote it, or is gone, is refused, by raw
  bytes as on a resume. A spec the run only read is not checked: it is not in
  the PR.
- `sweep.pr_max_lines` and `--pr-max-lines` apply. A spec counts as the lines of
  the cases added to it, not as the whole file, since those are what is read.
- A run a signal stopped opens no PR: finish it with `--resume <journal> --pr`,
  or open what it added with `pr --from`. A run a ceiling or `--max-fixes`
  stopped does open one, for the tests it added. Opening a PR moves those tests
  onto its branch, so that journal cannot be resumed afterwards: list the bugs
  that are left with `--gaps --fix` again once the PR is merged.

The pull request for a change. `--gaps --changed-since <ref> --fix --pr` opens one
draft PR with the tests of both steps, and `covergen pr --from <journal>` opens the
same one later. It goes **into the branch you are on**, not into the default branch,
so the tests land with the change they are for: merge it, and pull. It holds one
commit past your branch, with the specs a test was added to and nothing else. The
title is `covergen audit: N tests added for changed lines in <repo>`, and the body
says how many of the lines and bugs are covered now, which test is for which, how
many lines the tests brought in, and what is still open and why.

No commit or tag of yours that you have not pushed goes along, and a test needs the
code it tests. So it refuses, and pushes nothing, when:

- the checkout is on no branch;
- `origin` does not have your branch, or not the commit the tests are proven on:
  push it first. When `origin` has a separate address for pushes, that one is asked
  too;
- a source the tests are for is not in that commit as it is in the checkout:
  commit and push it first. Only those sources are looked at, so a test that leans
  on another file you have not committed still fails in the PR;
- a spec is no longer as the run left it: put it back, or run the audit again;
- a spec is a symbolic link, or you have committed it already;
- a commit hook put another file into covergen's commit, or took a spec out of it.

When `sweep.pr_max_lines` splits the run, the last three are also asked before each
part, so the parts opened before the one that is refused stay open.

When you save a spec while the run is going, your version is kept, and the step that
is running adds no further test to that spec. covergen looks at it right before each
test goes in. If a test is being tried in the spec as you save, that test comes out
again, and so do tests that failed together:

- when the file you saved holds the test exactly as covergen wrote it, once, only the
  test is taken out and the rest stays in the spec as you saved it;
- otherwise, for example because your editor reformatted the test or never loaded it,
  the spec goes back to what it held before the test. What you saved is put aside
  beside the journal, as `<state dir>/runs/<id>.<n>.<spec name>.saved`, and the run
  prints that path. A test runner that writes into the test has the same effect.

It looks once more right before the commit. A change to a spec made between that last
look and the end of `git commit`, by a commit hook or by you, goes into the PR.

With `--pr` the first two are asked before the listing and the third before the
first model call. All of it is asked again when the PR is opened. covergen does not
push your branch for you, and a branch that is only on a fork other than `origin`
is not found.

Step 2's journal takes over the tests and outcomes of step 1, so that one journal
is enough: `pr --from` on the journal of step 1 names it. When step 2 never ran,
the journal of step 1 opens what it holds, and the PR says the missed bugs were not
asked about. `sweep.pr_max_lines` applies as above, and every part goes into your
branch. `sweep --pr` never offers these journals: the branch is yours.

Finishing a stopped run. Every decision is written to a journal as it is made,
`<repo>/.covergen/runs/<id>.json`, with the gaps report beside it as
`<id>.gaps.json`. Each bug decided has an entry under `added`: the spec, the case
name, the bug's id and line fingerprint, its source line and edit, how many
replies it took, the status (`added`, `caught`, `refused` or `not_tried`), the
passes and the lines added, and the verdict and reason when refused. The journal
also holds how many bugs were listed and how many source lines the suite covered
before and after, which is what the PR body is written from. The command prints the journal's path, and when bugs are
left without a decision (a signal, a ceiling, `--max-fixes`, a crash) it prints
the line that finishes the run:

```sh
covergen audit --repo <name> --resume <journal>
```

A resume does not list the gaps again and does not ask about a bug that has a
decision. It goes on with the rest, against the tests already added. It refuses,
naming the file, when a spec the run wrote or read, or a source it read, has
changed since or is gone. Both are compared over raw bytes, so a whitespace
edit counts: a case is added at a place in the file and a bug is planted again
by its line. A bug that was in hand when the run stopped has no entry and is
asked about again from its first reply. A run stopped while the gaps were still
being listed wrote no journal, and starts again.

`npm run demo:gaps` shows all of it on `fixtures/audit-gaps`, with the real vitest
and no model: two bugs listed; a test added for the first from one replayed
reply; the second bug's first reply passes without catching it, goes back with
the reason, and its second reply is added; the same run on a second copy stopped
by a signal after its first decision and finished with `--resume`, ending with
the same spec files and journal entries; the title, files and body of the PR
for the added tests, built from the journal and not opened; then no bug listed
and the same coverage. `src/fixtures.test.ts` runs the same steps with the real
`go test` and `pytest` on `fixtures/gaps-go` and `fixtures/gaps-pytest`.

What it spends: plain `audit`, `--gaps` and `--pr` call no model. `--gaps --fix` calls
the generator backend once per listed bug plus up to `gate.max_repair_rounds`
repairs, for at most `--max-fixes` bugs. `--fix` calls the
generator backend once per rewrite plus up to `gate.max_repair_rounds` repairs,
at most `--max-fixes` rewrites per run, under the run-wide ceilings
`sweep.max_tokens_per_run` and `sweep.max_minutes`, checked between cases. A
ceiling stops it cleanly, with the rewrites so far on disk and the removals
skipped. The journal at `<state dir>/runs/<id>.json` is rewritten after every
decision and names the JSON report the run decided from (written next to it as
`<id>.audit.json`). On SIGINT, SIGTERM, SIGHUP or SIGQUIT the spec and sources in flight are put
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
when it made no change, `130` on a signal (with `--pr` the code says which signal, see
["Killing a run"](unattended-sweeps.md#killing-a-run)), and `1` on dirty specs or a
refused resume.

## Try it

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

With bun on PATH the demo ends with `fixtures/untested-bun-workspace`: two packages
with a `covergen.yaml` entry each, swept by the loop `sweep --all` runs. The one with
no test file is measured at 0% with a line saying so, gets its first two tests, and
the package after it still runs.
