# Configuration

Part of the [covergen](../README.md) docs. Related: [per-repo requirements](runners.md), [commands](commands.md).

covergen.yaml is validated with Zod. Copy `covergen.example.yaml` to
`covergen.yaml` (gitignored) and edit the paths. Repo roots resolve relative to
the config file. So do idiom pack paths, except that a path with no file at it
falls back to the pack of the same name bundled with covergen.

## Top-level keys

| Key | Default | Meaning |
|---|---|---|
| `generator` | `claude-code` | `claude-code` spends a Claude subscription, `api` the metered key, `openai-compatible` a local model. See below |
| `claude_code.binary` | `claude` | Claude Code binary for the `claude-code` generator |
| `claude_code.concurrency` | `1` | In-flight candidates on the subscription backend |
| `claude_code.max_tokens_per_sweep` | `2000000` | Tokens a subscription run may spend before it stops calling. `0` disables |
| `claude_code.timeout_ms` | `600000` | Ceiling on one headless turn |
| `openai_compatible.base_url` | none | Endpoint root with its version prefix, e.g. `http://localhost:11434/v1`. Required when any repo uses `openai-compatible` |
| `openai_compatible.model` | none | Model name the server knows. Required with `base_url` |
| `openai_compatible.timeout_ms` | `600000` | Ceiling on one chat request |
| `openai_compatible.max_tokens` | `16384` | Per-reply cap. A truncated reply is a loud error |
| `openai_compatible.concurrency` | `1` | In-flight candidates against the local server |
| `openai_compatible.seed` | none | Sent with every request, so a server that honors it samples repeatably |
| `anthropic.api_key_env` | `ANTHROPIC_API_KEY` | Name of the variable holding the key |
| `anthropic.generator_model` | `claude-opus-5` | Model that writes candidates |
| `anthropic.repair_model` | `claude-sonnet-5` | Model that runs the repair rounds |
| `anthropic.max_tokens` | `16384` | Per-reply cap. A truncated reply is a loud error |
| `gate.k` | `3` | Consecutive passing runs required (pass^k) |
| `gate.timeout_ms` | `300000` | Per-run timeout inside the gate. A run that hits it has its whole process group killed, SIGTERM then SIGKILL, so an orphaned test worker cannot stall the sweep |
| `gate.baseline_timeout_ms` | `1800000` | Ceiling for the whole-suite baseline |
| `gate.max_repair_rounds` | `3` | Chat-continuation repairs before a candidate is given up on |
| `mutation.enabled` | `true` | Spot-check accepted tests by breaking the lines they cover |
| `mutation.max_mutants` | `5` | Applicable mutants per candidate, bounded so the gate stays cheap. Mutants the compiler rejects do not fill a slot; at most `3 x max_mutants` are written and run to fill them |
| `mutation.min_killed` | `2` | Absolute floor, clamped to the mutants actually generated. Fewer killed rejects the candidate as `weak_assertions` |
| `mutation.min_killed_ratio` | `0.6` | Share of the mutants tried that must be killed. `0` leaves only the floor |
| `mutation.timeout_ms` | `300000` | Per-mutant run timeout |
| `sweep.max_tokens_per_run` | `0` | Tokens one run may spend across every repo in it. `0` disables |
| `sweep.max_minutes` | `300` | Wall-clock minutes before a run stops starting new work. `0` disables |
| `sweep.pr_max_lines` | `600` | Lines of accepted spec one draft PR may hold. A larger run is split into part PRs. `0` opens one PR however large |
| `sweep.reverify_max_commits` | `200` | Commits the default branch may gain during a run and still have the accepted specs re-run on it before the PR opens. More drift than this skips the re-run |
| `sweep.pr_max_lines_per_file` | `500` | Lines one spec file may reach before the run stops adding segments to it and leaves the rest for the next run. `0` disables |
| `segments.max_lines` | `50` | Largest uncovered chunk sent as one candidate (CoverUp's cap) |
| `segments.max_per_file` | `8` | Most segments taken from one source file |
| `state_dir` | `.covergen` | Directory inside each target repo for state and scratch |
| `repos` | required | One entry per target repo, at least one |
| `refresh_base` | `true` | Fast-forward each checkout to its default branch before an unattended run. Only ever a fast-forward: a dirty checkout, or a branch holding commits of its own, is left alone. `false` uses each checkout exactly as it is found |

## Per-repo keys

| Key | Required | Meaning |
|---|---|---|
| `name` | yes | The name you pass to `--repo` |
| `root` | yes | Path to the repo, resolved relative to covergen.yaml |
| `runner` | yes | `rspec`, `vitest`, `bun`, `jest`, `pytest`, `go`, `cargo` or `node-test`. An entry with `sweep: false` may name a runner this build does not have: it loads with a one-line warning instead of failing the whole config |
| `cwd` | no, default `.` | Working directory inside `root`, for example `apps/web` in a monorepo |
| `sources` | yes | Globs for source files eligible for generation |
| `spec_template` | no | Where the spec for a source file lives. When set, it wins over an existing nearby spec. See below |
| `pr_max_lines_per_file` | no, default the top-level `sweep.pr_max_lines_per_file` | That ceiling for this repo only, higher or lower. `0` disables it |
| `language` | no | `python`, `js`, `ruby`, `go` or `rust`. The language the mutation spot-check treats every source as, over the file extension and the shebang |
| `idiom_pack` | no | Markdown loaded verbatim into the stable prompt block |
| `generator` | no | `api` or `claude-code` for this repo only, overriding the top-level setting |
| `sweep` | no, default `true` | `false` leaves the repo out of `sweep --all`. `--repo <name>` still works |
| `command_prefix` | no | Wraps every runner command, for example `["rbenv","exec"]` or `["docker","compose","exec","-T","api"]` |
| `validate` | no, default `[]` | Commands run in `cwd` after the coverage gate passes, with the candidate still spliced in |
| `disable_rules` | no, default `[]` | Rule ids from `src/rules.ts` to switch off for this repo, e.g. `[behavioral-evidence]`. An unknown id is a config error |
| `pytest` | no | pytest only. `command` (default `["python","-m","pytest"]`), `package` (the `--cov` target, default derived from `sources`) and `test_glob` (default `tests/**/test_*.py`) |
| `go` | no | go only. `command` (default `["go","test"]`), `packages` (default `["./..."]`), `race` (default `true`, applied to the gate runs only) and `build_tags` |
| `cargo` | no | cargo only. `command` (default `["cargo","llvm-cov"]`), `packages` (crates to test, each passed as `-p <crate>`; default `[]`, the whole workspace) and `test_args`, extra arguments passed to the test harness after `--` |
| `node_test` | no | node-test only. `command` (default `["node","--import","tsx","--test"]`, or `["tsx","--test"]`), `test_glob` (default `**/*.test.ts`) and `coverage_include` (globs coverage is reported over, default `sources`) |
| `allow_no_mutants` | no, default `false` | Accept candidates the mutation spot-check found nothing applicable to mutate on, instead of rejecting them as `weak_assertions` |

`validate` is a list of argv arrays, for example
`[["bun","run","type-check"],["bunx","eslint","--max-warnings=0","src/__tests__"]]`.
Any nonzero exit rejects the candidate as `build_failed` and sends the command's
output into the repair loop, so typecheck and lint failures get fixed rather than
merged.

## spec_template

`spec_template` turns a source path into the conventional spec path. The
placeholders are `{dir}` (the source directory relative to cwd), `{dir_sans_app}`
and `{dir_sans_src}` (the same with a leading `app/` or `src/` stripped),
`{base}` (file name without extension) and `{ext}` (the extension, with the dot).
Defaults per runner:

| Runner | Default template |
|---|---|
| rspec | `spec/{dir_sans_app}/{base}_spec.rb` |
| vitest | `{dir}/{base}.test{ext}` |
| bun | `src/__tests__/{dir_sans_src}/{base}.test{ext}` |
| jest | `{dir}/__tests__/{base}.test{ext}` |
| pytest | `tests/{dir_sans_src}/test_{base}.py` |
| go | `{dir}/{base}_test.go` |
| cargo | `{dir}/{base}{ext}`, the source file itself |

Without a `spec_template` in the config, a spec that already exists near the
source (the default path or a sibling naming convention) is where new tests go.
A `spec_template` the config states explicitly wins over that: tests go to the
template's path, and the nearby spec is only shown to the model as the style
to match. That is the way out for a repo whose one hand-written test file is
already past the per-file ceiling.

Mutation operators are picked by file extension. A source with no extension,
such as a script run by its shebang, falls back to the interpreter the `#!` line
names (`python`, `node`, `ruby`); a shell shebang has no operators. The per-repo
`language` key wins over both.

## The mutation block

This step is mutation testing: covergen plants small, deliberate bugs in the
lines the candidate covers and checks that the test notices. Once a candidate
has passed pass^k, gained coverage, lost nothing, and passed
`validate`, covergen edits the source lines the candidate newly covered, one
edit per mutant, up to `mutation.max_mutants`. The operators are relational,
boolean, logical, condition, numeric, return and predicate, applied to `.rb`,
`.py`, `.go`, `.rs` and `.ts`, `.tsx`, `.js`, `.jsx` files; other extensions
produce no mutants. Python
gets its own variants where the syntax differs (`True`/`False`, `and`/`or`, an
`if` header negated in place instead of Ruby's `unless`), and Go gets comparison
flips, `&&`/`||`, `true`/`false`, integer off-by-one and a `return err` to
`return nil` swap, the `nil` direction taken only where the file has a plain
`return err` so the name is in scope. Rust gets comparison flips, `&&`/`||`,
`true`/`false` and a negated `if` header, and neither the numeric nor the return
operator, because an incremented typed literal and a substituted return value are
both compile errors rather than test results. Every edit stays inside
one line so indentation holds, and a mutant the language could not parse, or that
failed `go build` or `cargo build`, counts
as not applicable rather than killed. The
candidate is re-run against each mutated source. A mutant that makes the test
fail is killed, which is the outcome we want.

Two thresholds decide, and both must be met. `mutation.min_killed` is an absolute
floor, clamped to the number of mutants that actually existed so a line with one
mutant is judged on that one rather than rejected for a bar it could never reach.
`mutation.min_killed_ratio` is the share that must die, so the floor does not
become the whole bar when there are five mutants. Missing either rejects the
candidate as `weak_assertions`, and the PR body names every survivor: those lines
say exactly which change to the code the test would have let through.

`mutation.max_mutants` counts applicable mutants, not attempts. A mutant the
compiler rejects is not a result, so it does not consume a slot: covergen keeps
producing mutants until `max_mutants` of them actually ran or the operators run
out of edits for those lines, bounded by a hard cap of `3 x max_mutants`
attempts. If nothing applicable is left after that, the spot-check reports
`tried: 0` and the candidate is rejected as `weak_assertions` with "no bug could
be planted" rather than accepted on coverage alone: nothing on the lines it
covered can be broken in a way the test could notice, which is the outcome the
spot-check exists to catch. A repo of declaration-shaped files where that is
normal sets `allow_no_mutants: true` on its entry to accept them instead.

## Fast mode

`--fast` baselines only the target's existing spec instead of the whole suite.
It is much faster and fine for a single file, but a line some other spec already
covers then counts as a gain.

## Baseline cache and --refresh-baseline

A whole-suite baseline is slow and depends only on the tree, so it is cached at
`<repo>/.covergen/baseline/<fingerprint>-<entry>.lcov`, where the fingerprint is
HEAD plus the names and contents of dirty working-tree files. Any content change
to the tree produces a new fingerprint and a new baseline. The cache lives under
the entry's `root` and the entry key namespaces it, hashing `cwd` relative to
root plus the runner, the command prefix and the source globs, so two entries
sharing one monorepo root with different `cwd` never read each other's coverage;
on load, a cached baseline that mentions fewer than half of the entry's own
source files is treated as someone else's and the suite runs again.
`--refresh-baseline` ignores the cache and runs the suite again. Fast mode does
not use the cache.

## Choosing a generator

`generator: claude-code` is the default: covergen runs `claude -p` on the
machine's own Claude Code login, so the tokens come out of a Claude
subscription. `generator: api` is the backup, for when the subscription window
is exhausted or unavailable: it calls the Messages API with your key and bills
per token. Set either globally, per repo, or per invocation with
`COVERGEN_GENERATOR=api`. A preflight failure never switches billing for you: it
stops and names the backup.

**Behavior change in this version.** A config that does not mention `generator`
used to call the metered API and now spends a subscription. Add `generator: api`
to keep the old behavior.

The trade-offs are real in both directions:

- The subscription window is shared with every interactive session and scheduled
  job on that account, so a long sweep competes with your own typing.
- There is no dollar figure. A subscription run reports tokens and says so, and
  the runaway guard is `claude_code.max_tokens_per_sweep`, after which the
  backend refuses to call again.
- It is slower per candidate: `claude_code.concurrency` defaults to 1 in-flight
  candidate, against unlimited fan-out on the API backend.
- `anthropic.repair_model` is ignored, because a repair resumes the session that
  generated the candidate. Both run on `anthropic.generator_model`.

`preflight` checks the backend too: the binary must be on PATH and `claude auth
status` must report a login, and nothing about the credentials is read or
printed. The child runs with no tools, no MCP servers, no settings files and in
an empty scratch directory, so a target repo's hooks and `CLAUDE.md` never reach
it. It also runs with `CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT` and
`ANTHROPIC_API_KEY` stripped from its environment, so it works from inside an
agent session and never quietly falls back to API billing. Resuming a session by
id needs Claude Code 2.1.223 or newer.

## Local model

`generator: openai-compatible` sends the same prompt the Claude backends get to a
model on an OpenAI-compatible chat endpoint, Ollama's `/v1/chat/completions`
being the one it is built against. It uses plain `fetch` and no client library,
reads replies through the same code-block extraction, and has no API bill, so a
run reports `$0.00`. Preflight reads `<base_url>/models` and stops if the server
is down or does not list the configured model. There is no prompt cache on this
path and repairs run on the same model.

```yaml
generator: openai-compatible   # or per repo, or COVERGEN_GENERATOR=openai-compatible
openai_compatible:
  base_url: http://localhost:11434/v1
  model: your-local-model
  seed: 7
```

`covergen compare` is how a local model is judged against the Claude path. It
runs the same files, in the same order, through the normal pipeline once per
backend named in `--generators` (default `claude-code,openai-compatible`), every
run a dry run that leaves `state.json` alone. The target's `git status` is read
before the first run and after each one, the state directory excepted, and the
eval stops if a run left the tree different. The report, written to
`<state dir>/compare.md` unless `--out` says otherwise, lists per backend the
candidates generated, built, passed and accepted, the acceptance rate (accepted
over generated), newly covered lines per candidate, wall time and API cost.

The win criterion, fixed before any local model is trained and printed at the
top of every report:

> The local model wins if its acceptance rate is within 5 percentage points of the Claude path's on the same targets, or better, at zero API cost. A miss is recorded with a diagnosis (data mix, context window, base model), not treated as a stop.

## Where the key lives

The Anthropic key is read from a `.env` file next to `covergen.yaml`, parsed into
a private map, and handed straight to the Anthropic client. It is never put in
`process.env`, because the test runners inherit that environment and some suites
call the real API when they see a key. A variable already set in the
shell wins over the `.env` value. When no key is found, covergen warns at startup
and `run` and `sweep` fail at generation.
