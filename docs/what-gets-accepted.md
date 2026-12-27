# How covergen chooses and accepts tests

Part of the [covergen](../README.md) docs. Related: [reading a run](reading-a-run.md), [the mutation block](configuration.md#the-mutation-block), [design notes](DESIGN.md).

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
[docs/DECISIONS.md](DECISIONS.md).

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
