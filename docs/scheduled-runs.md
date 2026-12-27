# Scheduled local runs

Part of the [covergen](../README.md) docs. Related: [unattended sweeps](unattended-sweeps.md).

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
