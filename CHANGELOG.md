# Changelog

What changed for someone using covergen, newest release first.

## Unreleased

- `audit --gaps --changed-since <ref> --fix --pr` opens a draft PR into your
  branch with the tests it added for what the branch changed, and
  `covergen pr --from <journal>` opens the same one later. The PR says which
  changed lines and bugs each test is for and what is still open. Your branch has
  to be pushed first. What you save in a spec while the run is going is kept: in
  the spec, or in a file whose path the run prints when a test being tried cannot
  be taken out of it cleanly.
- A pull request is no longer opened when a commit hook added a file to covergen's
  commit. The message names the file, and nothing is pushed.
- `audit --gaps --changed-since <ref> --fix` adds tests for what a
  branch changed: the changed lines no test runs, then the planted bugs on
  changed lines the suite misses. It says what became of each, and without
  `--pr` leaves the tests in the checkout for you to read and commit.
- `sweep --changed-since <ref>` now finds the changed files of a repo that is a
  subfolder of a larger checkout, and an empty ref is refused instead of sweeping
  the whole repo.
- `audit --gaps --changed-since <ref>` looks only at the source lines changed
  since a git ref. It lists the changed lines no test runs, and the planted bugs
  on the changed lines some test runs that the whole suite still misses. Alone it
  only reports, and nothing is edited.
- `audit --gaps --fix --pr` opens a draft PR for the tests it added, and
  `covergen pr --from <journal>` opens the same one later. The PR says which bug
  each test catches that nothing caught before, what line coverage did, and
  which bugs are still missed and why. Only the spec files a test was added to
  are committed. `--gaps --pr` without `--fix` is refused.
- `audit --gaps --fix` gives a missed bug a second try, and a stopped run can be
  finished. A test that passes without catching its bug goes back with the
  reason. A run that was killed or reached a limit prints the
  `covergen audit --repo <name> --resume <journal>` line that goes on with the
  bugs left, without listing them again. A reply that focuses or skips a test,
  or adds anything besides its one test, is refused.
- `audit --gaps --fix` adds a test for each planted bug the suite misses. A test
  is kept when it passes on the code as it is and fails with the bug planted. It
  does not have to cover a new line. Nothing is committed or pushed.
- With `bun test`, source files no test loads are now listed at 0%, so `sweep`
  can give them a first test. Percentages can move a little, because only lines
  that hold code are counted.
- With `bun test`, a package with no test file yet no longer fails a sweep. It
  is measured at 0%, and `baseline`, `run` and `sweep` say which folder has no
  test file.
- A `covergen.yaml` with a whole number too large or too small to be exact, or
  an infinite price, is now refused with a message that names the key.
- With vitest, a gate or audit run of one spec file uses one worker instead of
  one per core on vitest releases from 1.1.0 before 4.0.0. Whole-suite runs,
  `command_prefix` runs and repos where the installed version cannot be read
  keep vitest's own pool.
- With a bun older than 1.4.5, `audit`, `run`, `sweep`, `baseline` and
  `preflight` warn that its line coverage is not proven, and `audit --fix`,
  `audit --resume` and `audit --pr` refuse to edit tests unless
  `COVERGEN_ALLOW_UNPROVEN_COVERAGE=1` is set. bun 1.3.7 reports lines a test
  never ran as covered, which can change a verdict.
- A planted bug whose test run times out is reported as not judged instead of
  counting as caught or killed, and it does not trigger a repair, rewrite,
  removal or gap verdict. Reports and PR bodies print how many planted runs
  were not judged.

## 0.2.0

0.1.0 could write unit tests. 0.2.0 can also judge the tests a repo already has,
and write end to end specs for a running web app. A `covergen.yaml` written for
0.1.0 still loads and every 0.1.0 flag still exists, but some defaults changed:
read "Breaking or changed" before you upgrade an unattended job.

### Check the tests you already have

- `covergen audit` judges the suite one test case at a time: which cases run code
  without checking it, which catch no planted bug, and which are redundant. It
  covers all eight runners, writes a report and calls no model.
- `audit --fix` rewrites the weak cases and removes the redundant ones in your
  checkout. A rewrite is kept only if it catches strictly more planted bugs than
  the original. A removal is kept only if the suite still covers every line it
  covered before. `--resume` finishes a run that was stopped.
- `audit --pr` opens a draft PR that proposes the removals, or everything `--fix`
  changed when both are given.
- `audit --gaps` lists the planted bugs on covered lines that the whole suite
  misses.

### Write end to end specs for a live app

- `covergen explore` crawls a web app, ranks the user flows no Playwright spec
  covers, then generates and gates one spec per flow. `--dry-run` only reports.
- A spec is kept only if it passes several times in a row and fails once its main
  action is removed. Specs that write data, leave the site or contain anything
  shaped like a credential are refused.
- `explore.max_clicks` or `--max-clicks` lets the crawl click harmless controls to
  find pages and controls no link reaches. It is off by default.

### Use more runners and models

- `runner: node-test` supports TypeScript suites on Node's built-in test runner. It
  lists files with no test at 0%, so `sweep` can write their first one.
- `generator: openai-compatible` generates with a local model on an
  OpenAI-compatible chat endpoint, at no API cost.
- `covergen compare` runs the same files through several generators as dry runs and
  reports them side by side.
- Python `unittest` assertions such as `self.assertEqual` are recognized, and a
  source file with no extension is read by its shebang or the new `language` key.
- A long untested file is split by function, so each test is asked only for lines
  the model was shown.

### Run it unattended

- A sweep that accepts a lot of tests opens several small draft PRs instead of one
  large one. The parts do not depend on each other.
- A sweep starts from an up to date checkout, and its PR is cut from the commit the
  tests were proven on. If the default branch moves during the run, the accepted
  specs are run again on the newer commit and the PR says how they did.
- That second run keeps clear of your own work. It is skipped if another tracked file
  is changed or staged, or if the new base adds a file where you have an untracked or
  ignored one. The PR then says to run the tests on the default branch
  before merging. If you commit or switch branches during the second run, or git
  cannot go back without losing an edit, no PR opens. The checkout stays where it is
  and the way back is printed.
- `sweep --pr` leaves alone any file an open covergen PR already writes.
- `covergen pr --from <journal>` opens the draft PR for a run that ended without one,
  without generating anything again. When only some parts of a large run opened, it
  opens the missing ones.
- Full paths under the repository, your home folder and the temporary folder are taken
  out of PR text and commit messages. Of your other uncommitted files, a PR can still
  name the source a test was written for, and a file your test runner prints with a
  relative path.

### See more in the reports

- Coverage is reported over the files a repo lists in `sources`, next to the whole
  report when the two differ, before and after the run.
- The JSON report says why each candidate was rejected and what was spent, even
  when a repo failed late in its run.
- `covergen --version` prints the installed version.

### Fixed

- Stopping `run` or `sweep` with Ctrl-C, SIGTERM, a closed terminal or Ctrl-\, once or
  twice, no longer leaves a planted bug in your source or a test the gate had not
  passed. Only a hard kill (`kill -9`, out of memory, a power cut) still can. The new
  commands stop the same way. See
  ["Killing a run"](docs/unattended-sweeps.md#killing-a-run).
- A signal during the final combined check now stops the command. It was ignored, and
  `sweep --all` went on to the next repo.
- No new model call starts after a signal.
- covergen's commit holds only its own test files. Other work you staged during a
  `sweep --pr` used to go along.
- With bun, lines covered in other files no longer count toward the target file.
- Files that are not valid UTF-8 are put back byte for byte after a run.
- A run that crashes closes its journal as `aborted` instead of leaving it
  `running`.

### Breaking or changed

Changed defaults and behavior. Each of these can affect a config you did not edit:

- **Unattended sweeps move your checkout.** `sweep --all` and `sweep --pr` now fetch
  and fast-forward a clean checkout to its default branch first. A checkout that is
  dirty or has commits of its own is left alone, and git refuses the move when it would
  lose an edit you make meanwhile. This happens with `--dry-run` too. Set
  `refresh_base: false` for the old behavior.
- **PR branches start from the commit the run used**, not from the default branch. The
  PR holds covergen's commit and every commit under it that is not on the default
  branch yet. Commits you had not pushed when the run started go along, so push them or
  move them to another branch first. If git refuses that commit, the branch is cut from
  HEAD, commits you made during the run go along too, and the PR says it was cut from
  HEAD. `audit --pr` also takes commits you make until it starts to open the PR, and
  `audit --fix --pr` those you make until the audit is done and the fixes start.
- **Large runs open several PRs.** More than 600 lines of accepted spec is split. Set
  `sweep.pr_max_lines: 0` or pass `--pr-max-lines 0` for one PR.
- **Long spec files are skipped.** `run` and `sweep` add nothing to a spec file that
  already has 500 lines or more, and stop adding once it gets there. Set
  `sweep.pr_max_lines_per_file: 0`, or `pr_max_lines_per_file` on one repo, to change
  it.
- **`spec_template` now always wins.** When a repo sets it, new tests go to that
  path. Before, an existing spec near the source won. Remove the key to go back to
  the nearby spec.
- **Go gate runs use `-race`.** `go.race` was `false` and is now `true`. It applies to
  gate runs only. Set `go.race: false` to turn it off.
- **A new rule, `no-os-specific`,** rejects tests that assume one operating system,
  for the go, vitest, jest, bun, pytest and node-test runners. It adds the candidate
  status `os_specific`. Turn it off with `disable_rules: [no-os-specific]`.
- **A long untested file can produce more candidates**, and so use more tokens,
  because it is now split by function. `segments.max_per_file` still caps it.
- **A closed terminal and Ctrl-\ are handled too.** SIGHUP and SIGQUIT now stop a
  command the way SIGINT and SIGTERM do. The work in hand is finished first, which can
  take a while. A second signal ends the process at once, except while a PR is being
  opened: there it ends the fetch, commit, push or `gh` step in hand.
- **Exit codes after a signal changed.** In 0.1.0 `run` and `sweep` gave `130`, their usual
  code when the signal came during the final check, or were ended by the signal itself
  when it came before generation started.

  | Command | Exit code after a signal |
  |---|---|
  | `run`, `sweep`, `explore`, `audit --gaps`, `audit --fix` | `130` on any signal. `explore` during its crawl, which is all `--dry-run` does: `1` on SIGTERM and SIGHUP, `131` on SIGQUIT |
  | `compare` | `130` and no report. Between two generators, the signal itself can end it |
  | `sweep --pr`, `pr --from`, `audit`, `audit --deep`, `audit --pr`, `audit --fix --pr` | `130` SIGINT, `143` SIGTERM, `129` SIGHUP, `131` SIGQUIT |

- **git and `gh` can no longer ask for a password in the terminal**, the fetch before a
  sweep included. Load your key into the ssh agent, set up a git credential helper or
  run `gh auth login` first. A PR that fails for this reason says so, as long as git's
  messages are in English.
- **A signal while a PR is being opened no longer cuts it halfway.** `sweep --pr` still
  opens its PR after one signal, and a second one stops it. The new `audit --pr`,
  `audit --fix --pr` and `pr --from` open none after one signal, unless `gh` had already
  started. They print the `pr --from` line that opens it later.
- **When no PR opens, the tests come back to your checkout.** You are on the branch you
  started on, with the tests uncommitted and your index and files as they were, except
  files git ignores. Before, the tests could be left only on a local `covergen/` branch.
  That branch is still kept, and the message names it and the command that removes it.
  If the checkout cannot go back, or you switched branches meanwhile, the commands that
  bring the tests back are printed.
  The next `sweep --pr` skips that repo as dirty and names the `pr --from` line to run.

Changed output, for anything that parses it:

- `baseline` prints `<name> sources: ...` where it printed `<name>: ...`, adds a
  `<name> whole report: ...` line when the two differ, and ranks only files in
  `sources`. `--scope all` measures and ranks the whole report.
- Reports, PR bodies and the sweep summary say "planted bugs caught" where they said
  "mutants killed". The report table's column has the same new name. JSON field names
  did not change.
- PR bodies and the sweep summary have a new coverage line. A PR title can now end in
  `(part k of n)` or start with `needs rebase:`.
- The JSON report adds `prUrls`, `coverage`, `baseSha`, `baseRefresh`, `openPrBacklog`,
  `reverify`, `unopened` and `steps` per repo. `prUrl` is still there and holds the
  first PR. A failed repo now reports its real targets, tokens and rejections instead
  of zeros. A skipped repo can have a reason that starts with `open_pr_backlog`.
- Run journals gain fields such as `baseSha`, `specHash` and `kind`. Journals written
  by 0.1.0 can still be read.
- Cached baselines from 0.1.0 are not reused, so the first run on each repo measures
  the whole suite again.

Install:

- `playwright-core` is a new dependency, used by `explore`. It does not download a
  browser.

No command, flag or config key was removed. Without a signal, exit codes for the 0.1.0
commands mean what they did before.

## 0.1.0

Published 2026-09-14. The first public release: the coverage and planted-bug gate,
`run`, `sweep`, `preflight` and `baseline`, draft PRs, and seven runners.
