# Results so far

Part of the [covergen](../README.md) docs. Related: [support matrix](SUPPORT.md).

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

## Demo batch, a real run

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
