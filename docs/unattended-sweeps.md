# Unattended sweeps

Part of the [covergen](../README.md) docs. Related: [scheduled local runs](scheduled-runs.md), [reading a run](reading-a-run.md).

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

## The two ceilings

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

## Draft PRs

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

## Splitting a big night into part PRs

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

## The run report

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
when a signal stopped the sweep. With `--pr` the code says which signal it was (see
["Killing a run"](#killing-a-run)).

## The base a run is proved on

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

## Not generating for a file twice

Covergen reads coverage, and an unmerged PR does not change coverage. Two
consecutive nights will otherwise pick the same uncovered file, spend the same
tokens on it, and open a second PR that collides with the first.

So with `--pr`, every open PR on a `covergen/` branch is read before targeting
and the files those PRs write are taken off the list. A repo whose matched
sources are all covered that way is skipped for the night with reason
`open_pr_backlog`, and the run summary names the count. Merge or close the
backlog and the next run picks the files up again. `gh` answering with anything
else excludes nothing, which is the behavior from before this existed.

## Killing a run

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
done writes no report. `explore` stops this way only once its crawl is done. During the
crawl, which is all `explore --dry-run` does, nothing is written yet, SIGTERM and SIGHUP
exit `1` and SIGQUIT exits `131`.

Once a pull request is being opened, git and `gh` run in their own process group, so a
Ctrl-C in the terminal does not cut them halfway. The step in hand is finished, and a
second signal ends it if it is a fetch, a commit, a push or `gh`. When no pull request
opened, after a signal or a failure, the checkout is back on the branch it was on with the
same index and files, except files git ignores, and one line says what exists. The new
local branch is never deleted: the line names it and the `git branch -D` command that
removes it, and a second try makes a branch of its own. If you switched branches
meanwhile, the checkout stays where you put it. If the checkout cannot go back, for
example because a commit of yours has its editor open, the line says which branch it is
on and how to get back, and the commands that bring the tests back into the checkout are
printed before the `pr --from` line. If git's index was held before the commit, the tests
can stay staged, and the line says so.

The pull request holds covergen's commit and every commit under it that is not on the
default branch yet. A commit of yours that you had not pushed when the run started goes
along, so push it or move it to another branch first. A commit you make once the pull
request is being opened does not. If git refuses the tested commit, the branch is cut from
HEAD, and a commit you made during the run goes along too. The pull request then says it
was cut from HEAD. The two audits settle on their commit later. `audit --pr` takes along
every commit you make until it starts to open the pull request, and `audit --fix --pr`
every commit you make until the audit itself is done and the fixes start.

The PR of an `audit --gaps --changed-since --fix --pr` run is the exception: it goes into
your own branch, is refused while `origin` does not hold the tested commit, and is never
cut from HEAD, so no commit you have not pushed goes along. A spec edited since the run
wrote it stops it too. Only a change made between covergen's last look, right before the
commit, and the end of the commit goes along.

No pull request is opened from a commit that holds a file the run did not write. A
commit hook that runs `git add -A` makes one, so covergen says which file it was and
pushes nothing.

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

## Opening the PR a killed run never opened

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

## A cron line

```cron
0 2 * * * cd /path/to/covergen && /usr/local/bin/covergen sweep --all --pr --limit 5 --max-minutes 240 --report .covergen/logs/sweep-$(date +\%Y\%m\%d).json >> .covergen/logs/sweep.log 2>&1
```

Whole-suite baselines need each repo's database and toolchain, so this is a
local job on the machine that can run those suites, not a cloud routine. Percent
signs are escaped because cron eats them.
