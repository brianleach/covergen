# Troubleshooting

Part of the [covergen](../README.md) docs. Related: [per-repo requirements](runners.md), [reading a run](reading-a-run.md).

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
