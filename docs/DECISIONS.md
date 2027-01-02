# covergen decisions

Decision records, newest facts folded into the record they belong to. Dates come from the
commit that made the decision real.

## 1. pass^k, not pass@k

2026-09-02

**Context.** A generated test can pass once by luck: ordering, leftover state, a real clock, an
unseeded random. TestGen-LLM ran each candidate 5 times and discarded any that failed once.
pass@k in the literature means the opposite thing, at least one success in k samples.

**Decision.** Require k consecutive passing runs of the same candidate. Default k is 3. The
first run collects coverage, the rest do not.

**Consequences.** Flakiness gets its own status rather than reading as a plain test failure, so
the repair prompt can name nondeterminism directly. The gate costs k runner invocations per
candidate, which is the main reason candidates are gated one at a time.

## 2. Acceptance per test case, not per file

2026-09-02

**Context.** Judging a whole spec file lets a good test carry a worthless one. Meta's reviewers
asked for coverage attributed per test case for exactly this reason.

**Decision.** One candidate is one unit of acceptance, gated and accepted or rejected alone.

**Consequences.** Each accepted candidate raises the bar for the next: its newly covered lines
are marked in the baseline in memory, so two tests for the same lines cannot both land. Every
candidate needs its own gate run, which is slow but is what makes the coverage numbers in the
report true per test.

## 3. Gain against the suite, loss against the spec alone

2026-09-02

**Context.** The gate runs one spec file at a time. Diffing that run against the whole-suite
baseline made every line covered by some other spec look lost, so good candidates were rejected
as regressions.

**Decision.** Two baselines. Gain is measured against the whole-suite baseline, so a line counts
only if nothing in the suite covered it. Loss is measured against a run of the candidate's own
spec file alone, taken before the splice.

**Consequences.** One extra runner invocation per target that already has a spec. The After
percentage cannot come from the spec-alone run, so it is reported as Before plus the gain. In
fast mode the spec baseline is a snapshot, because the suite baseline is mutated as candidates
are accepted.

## 4. No model in CI

2026-09-02

**Context.** A model in the CI gate makes builds nondeterministic, spends tokens on every push,
and puts an external service on the critical path of merging.

**Decision.** covergen runs on a developer machine or a scheduled local job. CI runs the
committed tests only.

**Consequences.** Generated tests are reviewed and committed like any other code. Coverage never
regresses because of an API outage. The tool has no CI integration to maintain.

## 5. The tool never opens pull requests

2026-09-02

**Context.** AutoCover's headless surface opens merge requests routed to owning teams. That
works with a monorepo, CODEOWNERS everywhere and thousands of engineers to absorb the review
load. Here it would mean unreviewed generated tests landing in six repos.

**Decision.** covergen writes files. The nightly job commits accepted tests to a local branch
`covergen/nightly/<date>` and switches back. It never pushes. A human opens the PR.

**Consequences.** Every generated test is read by a person before anyone else sees it. Output is
capped by review appetite, not by generation throughput. Repos with a dirty working tree are
skipped rather than committed into.

**Update.** This no longer holds as written. `sweep --pr`, `audit --pr` and `pr --from` push a
branch and open a draft PR, and only when that flag is given. Every other command still leaves
its work in the checkout, and the nightly job still only commits locally. A person still reads
every generated test before it merges.

## 6. The Anthropic key never enters process.env

2026-09-02

**Context.** The key was loaded from `.env` into `process.env`. Runners inherit `process.env`,
and one target repo's suite calls the real API when it sees a key: 18 tests timed out and no lcov
was written, so the run could prove nothing.

**Decision.** Parse `.env` next to `covergen.yaml` into a private map and pass the key to the
Anthropic client through `PipelineArgs.apiKey`. Runners inherit the environment minus the key.

**Consequences.** A suite under test cannot make a real model call with our credentials.
Preflight warns when no key is found, since the failure would otherwise show up as an API error
mid-run.

## 7. Runner adapters, not language adapters

2026-09-02

**Context.** Six repos, four test runners, three languages. AutoCover has language and repository
adapters because it also owns codegen and mocks through Bazel. We own neither.

**Decision.** One adapter per test runner, and every adapter emits lcov. One parser, one diff,
one coverage model.

**Consequences.** Adding a repo that uses an existing runner is a config entry, not code. The
cost is pushed into the target repo: each one has to be able to write lcov, which is what the
Phase 0 branches do. Anything a runner cannot express in lcov (branch coverage, scenarios) is
invisible to the gate.

## 8. Segments capped at 50 lines, 8 per file

2026-09-02

**Context.** A whole uncovered file is too much for one prompt and produces sprawling tests. A
single line is too little context to write anything. CoverUp's default cap is 50 lines.

**Decision.** `segments.max_lines` 50, `segments.max_per_file` 8. Uncovered lines are clustered
with gaps of up to 3 covered lines, expanded to the enclosing definition when detectable, and
otherwise trimmed to the cluster plus 5 lines of context.

**Consequences.** One prompt maps to roughly one function, which is what the model handles best.
A file with heavy uncovered surface is only partly attacked in one run; the rest is picked up on
a later run once the first tests have landed.

Updated 2026-12-23: a group of uncovered lines longer than the limit is now split by function or
method, and into runs where that is not enough, instead of trimmed, because trimming cut the text
shown and still asked for the lines past the cut.

## 9. Stable, semi-stable, volatile prompt blocks

2026-09-02

**Context.** Every segment of one file re-sends the same idiom pack, the same rules and the same
source listing. AutoCover restructured its prompts into exactly these three tiers to make
caching pay, and reports cache hit rates above 50% for its generator.

**Decision.** `stable` (idiom pack, rules, output format) and `semiStable` (file under test,
nearest spec) go into `system`, each with its own cache breakpoint. Only `volatile` (the segment)
rides in the user message.

**Consequences.** A run over one file pays for the prefix once. The same blocks are re-sent on
every repair round so the cached prefix still matches, which is why `Candidate` carries them.
Token accounting tracks cache reads and writes separately.

## 10. Opus for generation, Sonnet for repair

2026-09-02

**Context.** Test writing is the reasoning-heavy half of the work, and a rejected candidate costs
a full gate run: k runner invocations plus validate plus up to 5 mutant runs. Repair is narrower,
since the model already has the file, the spec and the error in context.

**Decision.** `generator_model` defaults to `claude-opus-5` and `repair_model` to
`claude-sonnet-5`, both overridable per config. Adaptive thinking is on and `max_tokens` defaults
to 16384.

**Consequences.** Generation costs more per call and rejects less often, which is the cheaper
trade when a rejection costs runner time. The 16384 default exists because 4096 silently
truncated component tests; a truncated reply is now a loud error rather than a broken candidate.
`repair_model` is not wired up yet: the repair loop continues the same chat through the same
generator, so it currently runs on the generator model.

## 11. Reuse the test-writer agent prompts as idiom packs

2026-09-02

**Context.** Four Claude Code test-writer agents already encode each repo's conventions: the
RSpec factories and auth setup, the Vitest and Next.js mocks, the bun and RTL helpers, the Expo
router mocking. Maintaining a second, parallel description of the same conventions would drift.

**Decision.** Copy those prompts into `idioms/` (`rspec.md`, `vitest-nextjs.md`, `bun.md`,
`jest-expo.md`) and load them verbatim into the stable prompt block, selected per repo.

**Consequences.** Generated tests look like the repo's existing tests on the first try, which is
most of what makes them reviewable. The packs are copies, so a change to an agent prompt has to
be brought over deliberately. A repo without a pack falls back to imitating its nearest spec.

## 12. A local scheduled job, not a cloud routine

2026-09-03

**Context.** The plan called for `sweep` to run from a cloud routine. A whole-suite baseline on
these repos needs their databases, their Ruby and Node toolchains, and a bundle installed. None
of that exists in a cloud runner.

**Decision.** `scripts/nightly-sweep.sh` on a box that already has the dev stack, with a launchd
template for 02:30 daily. Reports and logs land in `.covergen/logs/`.

**Consequences.** The headless surface only runs where a developer environment already exists.
It is not installed anywhere yet. The job's guarantees (clean tree, local branch, never push) are
what make an unattended run safe.

## 13. Mutation rejects only when zero mutants are killed

2026-09-03

**Context.** A test that runs a line is not a test that asserts anything about it. MUTGEN's
example is a suite at 100% coverage with a 4% mutation score. But a full mutation run is far too
slow for a gate, and a strict kill ratio would reject reasonable tests.

**Decision.** Up to `max_mutants` 5 single-line mutants, restricted to the lines the candidate
newly covered, run after everything else has passed. `min_killed` is 1: a candidate is rejected
as `weak_assertions` only when it kills none. Zero mutants generated means the check is skipped,
not failed.

**Consequences.** At most 5 extra runner invocations on candidates that were otherwise about to
be accepted. The check catches the "executes it, asserts nothing" case and nothing subtler. Live: a generated
test for a React app helper killed 3 of 5. How many previously accepted tests this now
rejects has not been measured yet.

## 14. Whole-file candidates write themselves, later segments become blocks

2026-09-03

**Context.** A source file with no spec at all needs a complete new file. The gate deletes any
file it created, so only the first segment of such a target could ever be gated. The rest were
frozen, and files with no spec are exactly the files with the most uncovered code.

**Decision.** When a whole-file candidate is accepted, write it at its spec path immediately.
Every still-queued whole-file candidate for that same path is dropped and regenerated as an
appendable block against the accepted file.

**Consequences.** A spec-less target can be covered across several segments in one run. A dry run
has to undo those writes, including the directories it created. `applyAccepted` skips files
already on disk so it never writes them twice.

## 15. Frozen hashes are never regenerated

2026-09-02

**Context.** A candidate that fails the same way twice will fail a third time. Regenerating it
next run burns tokens and gate time on a known dead end, and AutoCover's Fixer freezes chronic
non-improvers for the same reason.

**Decision.** `state.json` records the sha256 of every candidate that ended in a failure status,
plus every accepted hash. Both sets are skipped on later runs. Writes are atomic so a killed
sweep does not lose what it learned. Dry runs record freezes but not accepted hashes.

**Consequences.** Repeated sweeps get cheaper and stop re-proposing the same test. Freezing is by
content hash, so a genuinely different attempt at the same lines is still allowed. A candidate
frozen because of a since-fixed bug in the tool stays frozen until the state file is edited.

## 16. Personal private repo first

2026-09-02

**Context.** The tool reads source files and test output, never application data, so it could live
in a work organization or as a personal repo. It was also unproven.

**Decision.** Build it as a private personal repo, and move it if it sticks.

**Consequences.** No org review overhead while the design was still moving. Nothing about it is
org-specific except `covergen.yaml`, which is gitignored, so relocating it later is a repo move
and not a rewrite.

## 17. Accepted tests are written when they are accepted, not at the end

2026-09-10

**Context.** A sweep gated 15 candidates over 36 minutes and several hundred thousand tokens
before the harness that launched it was killed mid-target. Accepted tests were only applied in one
batch after the last target, and the run's cleanup restored every spec it had touched, so the
candidates directory came back empty and last-run.md still described the previous run. Nothing
that run paid for survived.

**Decision.** Each accepted test is written into its spec file as soon as it is accepted. A run
journal at `.covergen/runs/<id>.json` is rewritten after every gate decision with the accepted
spec paths, their hashes and the tokens spent. SIGINT, SIGTERM, SIGHUP and SIGQUIT are handled: the
in-flight candidate and any mutant still in a source file are rolled back synchronously, the run
stops starting new work, writes its report, and exits 130, or with `--pr` the code of that signal.

Only a signal or a crash leaves behind tests that were never proven together. When a run reaches the
end and the combined verification fails, every spec it wrote is rolled back, nothing is recorded as accepted,
and the reason goes into `last-run.md` under "Reverted" and into the journal as
`status: reverted`. Tests that pass alone and fail together are not output worth keeping, and a
dirty checkout no one asked for would stop the next unattended sweep on that repo (owner decision,
2026-09-10).

**Consequences.** A killed run leaves a dirty checkout of tests that each passed the gate, plus
the journal naming them, instead of nothing. The combined verification is skipped on an aborted
run, so those specs are proven individually but not together, and a human reviews them before
committing. A verification failure behaves as it always did, clean checkout and a nonzero exit,
except that the run now explains itself in the report and the journal instead of only in stderr.

## 18. A test that runs the code without checking it is worse than no test

2026-09-10

**Context.** The mutation spot-check shipped with `min_killed: 1` out of up to five mutants. One
of five is close to no bar at all: a test that only proves the module loads and the function
returns something can kill a single relational mutant by accident and land. The cost of such a
test is not zero. It takes a review, it runs on every CI job forever, and it reports confidence
that is not there, which is worse than an honest gap in the coverage report.

**Decision.** The mutation bar is a ratio, `mutation.min_killed_ratio`, default 0.6, with
`mutation.min_killed` kept as an absolute floor, raised to 2. Both must be met. The floor is
clamped to the number of mutants actually generated, so a line that yields one mutant is judged on
that one instead of being rejected for a threshold it could never reach. Every survivor is named
in the PR body, and the run report leads with the mutation score before the coverage delta. The
JSON report carries `mutation.score` per run and per repo plus a per-spec line with the matcher
names each accepted test uses, so the coverage ledger can track what the suite checks and not just
what it runs.

**Consequences.** Fewer candidates are accepted per run and more tokens go to repair rounds. That
is the intended trade: the tool's output is reviewed by hand, so a smaller pile of tests that
each notice a break is worth more than a larger pile that does not. Repos where the ratio proves
too strict can set it back to `0` and keep the floor. The static half of this principle, rejecting
a candidate whose assertions are all tautological or that only asserts on the shape of a
declaration, is a separate change on top of the assertion classifier this one added.

## 19. Targets are ranked by value, not by the size of the hole

2026-09-10

**Context.** `--order gap` ranked targets by uncovered line count, which measures how red a file
is and not what a test on it would catch. It sent sweeps at declaration-heavy files, where the
biggest holes are: a schema module took a whole run and came back with a test that snapshotted
column names and killed 2 mutants of 5. The small, branchy, frequently edited code a regression
actually hides in was never reached, because it is never the biggest thing in the repo.

**Decision.** `--order value` is the default:

```
score = sqrt(uncovered) * branchWeight * churnWeight * importWeight

branchWeight = 0.05 + min(branches / uncovered, 2)
churnWeight  = 1 + min(commits in the last 180 days, 20) / 10
importWeight = 1 + min(files importing this one, 10) / 10
```

`branches` comes from a tokenizer over the uncovered lines only, comments and string literals
blanked first: control keywords, `&& || ?? ?.` and ternaries count 1, bare exits 0.5. Size enters
under a square root so it separates comparable files without deciding the ranking, and the 0.05
floor is what sinks a schema or a constant table however large it is. Churn is one
`git log --since=180.days --name-only` per repo tallied per path, and a root that is not a git
repository scores zero rather than failing. Segment selection inside a file weights by the same
density, with size left linear there because those holes compete for one file's prompt budget.
No AST and no new dependency, so the same code scores Ruby and TypeScript.

**Consequences.** Sweeps go at logic and leave declarations alone, so a run produces fewer
candidates on files where a candidate was never going to assert anything. The weights are
judgment, not measurement: `baseline --top` prints every component beside the score so the
ranking can be argued with, and `--order gap` stays for the case where the biggest hole really is
the point. Ordering now reads each target file and runs one `git log`, milliseconds against a
suite run but new work on a path that previously needed only the cached lcov.

## 20. Preflight is cheap by default, and a mutant slot means an applicable mutant

2026-09-13

**Context.** Two costs that had crept in. `preflight` ended with a smoke coverage run on the
runners that have one (pytest, go, cargo), and the cargo runner also built the tree with
`cargo test --no-run` first, so a check advertised as "offline, a few seconds" compiled a
workspace twice and measured coverage once, on every invocation. And the mutation spot-check
spent its `max_mutants` slots on attempts rather than on results: a mutant the compiler rejects
is dropped from the tally, so a file where two of five mutants did not compile was judged on
three, and a candidate where none of them compiled was accepted on coverage alone, which is
decision 13's escape hatch working exactly backwards.

**Decision.** `preflight` has two tiers. The default keeps only the cheap checks (tool versions
and presence, a test file exists, the coverage tool answers a no-op). `--deep` adds the smoke
coverage run, and `run` and `sweep` pass it themselves the first time they touch a repo, while
`<repo>/.covergen/baseline/` holds no cached baseline: after that, a baseline on disk is the same
proof and more of it. cargo's `--no-run` probe is gone, since the smoke run and the first baseline
each build the same crates. On the mutation side, `max_mutants` now counts applicable mutants:
uncompilable ones do not consume a slot, covergen keeps producing mutants until the slots are
full or the operators are exhausted (hard cap `3 x max_mutants` attempts), and `tried: 0` after
that is a `weak_assertions` rejection reading "no applicable mutants" rather than an acceptance.
`allow_no_mutants: true` per repo restores the old behavior for a tree of declaration-shaped
files.

**Consequences.** This amends decision 13: zero mutants is now a rejection, not a skip. A
candidate that covers only lines nothing can break is turned away, which is the point, at the
cost of rejecting some honest tests on genuinely inert code until a repo sets the flag. A cheap
preflight no longer proves the coverage plumbing writes lcov, so a misconfigured `--cov` or
`go.packages` now surfaces on the first baseline instead of in preflight; the first run still
catches it, one step later.

## 21. The Go gate runs under -race, and a test may not assume one operating system

2026-09-16

**Context.** Two classes of accepted test that the gate had no way to see, both found in a suite
that runs on a Linux runner and a macOS runner. A generated Go test wrote a captured variable
from goroutines nothing synchronized: it passed pass^k on one idle machine every time, and the
repo's own CI failed it under the race detector. Six others baked one operating system into an
OS-agnostic package: a real Keychain lookup, `/proc` paths, a hardcoded `PATH_MAX`, a procfs
trick to make a file unreadable. Every one of them passed the machine it was generated on.

**Decision.** `go.race` defaults to true and applies to the gate runs only, reversing decision
19's note that it was off to save time: a race the detector catches is exactly a test that would
flake in CI later, so paying for it at gate time is the cheaper end of the trade. Baselines stay
uninstrumented, because they measure coverage. Alongside it, a rule, `no-os-specific`, rejects a
candidate that reaches for `/proc` or `/sys`, a `syscall` constant, the Keychain or the
`security` binary, or a hardcoded path limit, and one that branches on `runtime.GOOS` without
skipping, unless the same test guards it with a platform check that calls `t.Skip`. Its verdict
is `os_specific` and its repair round names the guard. The rule covers go, vitest, jest, bun and
pytest; the Node and Python runners see the same list minus what their language cannot say.

**Consequences.** A Go gate run costs an instrumented build, several times the plain one, which
is the price of the check. A repo whose suite cannot bear that sets `go.race: false`. The rule is
text matching, so a test that names one of those paths in a string it never opens is rejected
with the rest: the escape hatch is the guard, and `disable_rules` is there for a repo that only
ever runs on one operating system.

## 22. Explore mode measures flows, not lines, and that costs a browser

2026-09-17

**Context.** Every gate in covergen is built on lcov: a candidate is kept when it strictly raises
line coverage. A web app behind a login has no such number for the thing that actually breaks,
which is a user flow, and nothing in the pipeline can see one. Building end to end generation
means either inventing a coverage signal for flows or not doing it.

**Decision.** A flow is a route plus the interactive elements on it, and it is covered when an
existing spec navigates to the route and names its elements. That is the measurement; the gate
keeps its shape, with pass^k against the live target and an action-removal check standing in for
the mutation spot-check. Reading a live page needs a real browser, so `playwright-core` is a
regular dependency, the first this repo has taken that is not a small library. Browsers are not
bundled: the reader resolves one from `PLAYWRIGHT_BROWSERS_PATH` or `COVERGEN_BROWSER_PATH`.
Both readers, browser and static, feed one hand-rolled parser, so the crawl, the matching, the
ranking and the report are unit tested with no browser at all. Design in docs/explore-mode.md.

**Consequences.** `npm i -g covergen` now pulls a package built for a browser nobody may have
installed, for a mode most users will never run. Nothing outside `src/explore*.ts` imports it and
`explore` is the only command that loads it, so a user who never explores pays install size and
nothing else. The flow model is coarser than lcov on purpose and will call some covered routes
uncovered, which costs a duplicate spec rather than a false acceptance.

## 23. Existing tests face the same gate as generated ones

2026-09-16

**Context.** An owner principle, stated plainly: the job is high-quality coverage, not a high
coverage number, and squashing test runs that cost CI time without catching anything is part of
that job. Every bar this tool has, the assertion rules and the planted-bug spot-check, applied
only to tests covergen wrote itself. Tests that were already in the tree were exempt from all of
it, which is backwards: they are the ones nobody has looked at in a year, they are most of the
suite, and decision 18 says a test that runs the code without checking it is worse than none
whoever wrote it.

**Decision.** `covergen audit` runs the same judgment over the tests a repo already has. The unit
is the test case, not the file. The static pass is the rules registry unchanged. The dynamic pass
is the spot-check unchanged: plant bugs on the lines one case covers, re-run the case, and see
whether it notices. Nothing is deleted, edited, or proposed for deletion here; the command writes
a ranked report and stops, so the removal decision stays with a human reading a diff. The dynamic
pass is bounded to the spec files the static pass already flagged, because mutation testing a
whole suite is an overnight job and the point is a report someone reads tomorrow.

**Consequences.** Runners need one new capability, naming a single test case, and four of the
seven have it; the rest are audited a file at a time and the report says which. A case the audit
flags is a finding, not a verdict: the removal proposal is a separate step, reviewed on its own.
The redundancy measure subtracts a whole spec file from the suite's coverage rather than one case,
so it under-reports redundancy, which is the safe direction for anything that leads to deleting a
test.

That separate step is `audit --pr`, and it inherits the same conservatism. It cuts only a case
that catches nothing and covers nothing of its own, and two rules have no override: a case that
caught a planted bug is never proposed however redundant it looks, and a case that is some line's
only coverage is never proposed however little it asserts, because deleting it would lower
coverage. The second group is listed in the PR as a repair, which is the honest answer for a test
that guards a line and checks nothing. The cut is textual at the block the case opens on, so a
runner that cannot name a case gets no proposal at all, and a case this repo's block heuristic
cannot bound is skipped rather than guessed at. After the cut the suite runs in full with
coverage, and one lost line puts every file back and opens nothing. The decision itself stays with
whoever reads the diff: the tool proposes, a human deletes. The lost-line check compares sets of
`path:line` keys measured on the checkout just before and just after the cut, not a count from the
report, and before the cut each case is re-run alone against every bug that can be planted on the
lines it covers (up to three times the audit's sample), so a case that catches one of them is kept
rather than cut on the audit's bounded sample.

Update 2026-12-25: `audit --gaps` turns the question round and lists the planted bugs on covered lines
that the whole suite passes with. It is an overnight job on a large repo, as said above, so it is asked
for by name, stops at the same ceiling, and reports how many bugs it left unjudged. Some planted bugs
change nothing a test could see, so the list is a report and never a failure.

Update 2026-12-28: `audit --gaps --fix` writes a test for each listed bug. Such a test covers no new
line, so the unit gate would refuse it, and it is not a rewrite of a case that exists, so the rewrite
gate cannot judge it either. It has a gate of its own (`src/gap-gate.ts`) whose one proof is that the
added case passes as the code is and fails with the named bug planted, with the whole suite still
green and no covered line given up. It also runs each existing case of the file alone before and
after, because a reply that focuses the file on its own case silences the rest without failing
anything or moving coverage. That check reads coverage per name filter, so it cannot see a case that
covers no source line alone, and it needs the new case's name to be one no filter confuses with an
old one, which the gate checks first. The gates of `run`, `sweep` and `audit --fix` are unchanged.

Update 2026-12-29: a refused reply for a missed bug now goes back to the generator with the reason, up
to `gate.max_repair_rounds` times, through the same repair loop as every other candidate. A rule
violation, a moved source and an unjudged planted run are not repaired, as for rewrites. The run
journals each decision and keeps a copy of the gaps report beside the journal, so `audit --resume`
finishes a stopped run without listing the gaps or paying for a decided bug again; it hashes the specs
as well as the sources over raw bytes, because a case is added at a place in the file. The gap gate
also closes the hole its coverage check left: code outside the one added case runs under every name
filter and would be counted as each existing case's coverage, so a reply may add nothing but its
case, and a focus or skip spelling is refused as text before any run. The measured check stays behind
that list, which cannot be complete. No rule was added to the shared registry, so `run`, `sweep` and
`audit --fix` behave as before.

Update 2026-12-30: `audit --gaps --fix --pr` and `covergen pr --from` on a gaps journal open the draft
PR for the added tests, through the same function as every other journal, so there is still no third
path to a push. The journal now records each bug's source line and edit, the lines each case added
and the suite's covered lines before and after, because the body has to be written from the journal
alone and has to lead with the bugs, not with coverage, which does not move. Only the specs a case was
added to are committed.

Update 2026-12-31: `audit --gaps --changed-since <ref>` asks the question about one change instead of
the whole repo, which is what makes it cheap enough to run before a merge. It plants bugs only on the
changed lines some test runs, and it also lists the changed lines no test runs, which the whole-repo
report never did because line coverage already shows them. For a change they are the first thing to
know, so both lists come from one run. That run measures the whole project, so a changed file no test
loads shows its lines at no hits instead of being absent, and a file that is absent anyway has every
changed line listed. A changed line the runner does not measure in a measured file is left out: a
comment is not untested code. It reports only, like plain `--gaps`.

Update 2027-01-01: `--gaps --changed-since <ref> --fix` adds tests for both lists. The lines no test
runs go through the unit pipeline and its gate, not a third one, told which lines the run is about:
segments are cut from those lines, a test has to run one of them, and its planted bugs go there. The
missed bugs go last and through the gap gate as before, because their journal hashes the specs as it
starts, so a stopped run can still be resumed. That gate assumes the suite passes with the bug
planted, which a test added a minute earlier can break, so those specs are asked about each bug
before a call is spent. Neither journal describes the whole run, so no pull request is opened from
either yet.

Update 2027-01-02: `--gaps --changed-since <ref> --fix --pr` opens one draft PR for both lists, still
through `openPrFromJournal`. The second half's journal takes over the first half's tests, line outcomes
and tokens, and the first names its successor, so one journal describes the run. The PR goes into the
branch the run was on, not the default branch: it is cut from that branch's tip, so a PR into the
default branch would show the person's whole change beside the tests. A push also publishes every
commit under it, so covergen refuses while the remote does not hold the tested commit, and refuses
instead of cutting from HEAD when git will not go back to it. A person's edit to a spec is not
covergen's to publish either, so on such a run a spec has to hold what it held when it was found clean,
or what the run last wrote, right before each test goes in and again before the commit. When a person saves
a spec with a test being tried in it, only the test's exact bytes are taken out; any other version is
put aside and the old file goes back, since a guess at where a changed test ends would leave one behind
or take a person's lines. A commit that holds any other file, which a
hook can add, is not pushed on any path. It does not push the branch itself: what
a person publishes is theirs to decide. Sources the tests are for have to be in that commit, or the PR
would fail on code only the checkout has.

## 24. The audit fixes what it finds, behind the same gate

2026-12-11

**Context.** Decision 23 left repair to a human: the audit named weak cases, `audit --pr` proposed
cutting the ones that check nothing and cover nothing of their own, and every case that guards a
line while asserting nothing was listed as "repair these instead" for someone else to fix. That
was right while the audit recorded only counts. It now records the evidence behind them (the lines
a case covers, the planted bugs that compiled and the ones it caught), and a rewrite gate exists
that can judge a replacement case against exactly that evidence.

**Decision.** `audit --fix` rewrites a weak case only where the case can be named and its block
bounded, and accepts a rewrite only when it is strictly better: same name and place, k passes
alone, its spec file still green, every line the original covered still covered, every planted bug
the original caught still caught, more of the rest caught, and the rules registry clean. It
removes a case only with the same proof `audit --pr` uses: caught nothing in the audit and nothing
on a re-check against every bug that can be planted on its lines, no line of its own, and the
suite's covered lines after the cut a superset of the lines before it. Plain `audit` still edits
nothing. `--fix` is the one mode that spends tokens. The PR still waits for an explicit go-ahead:
`audit --pr` (with or without `--fix`) or `covergen pr --from <journal>`, and both build it from
the run's journal through the same function, with no third path to a push.

**Consequences.** pytest, bun, cargo and rspec get no rewrites until their cases can be bounded
and named, so on those runners `--fix` only reports. Equivalent mutants exist, so "every missed bug
killed" is not demanded of a rewrite; the configured thresholds are. A rewrite can only add
covered lines, never trade one for another. Because the journal is written before anything is
pushed, a push that fails leaves the work in the checkout and a journal `pr --from` can finish.

Update 2026-12-22: pytest, bun, cargo and rspec all have named, bounded cases now, so `--fix` rewrites
and removes on those runners too.
