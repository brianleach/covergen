# fixtures

One tiny repository per runner covergen claims to support. Each has exactly one
covered function and one deliberately uncovered one, so a coverage run has a
known right answer. The eight `audit-*` fixtures are the exception: their point is
the tests rather than the sources, so `covergen audit` has a known right answer
too. `node-test-min` also has `src/shipping.ts`, a file with no test at all, which
Node never reports and the baseline has to list at 0%, and `untested-node` and
`untested-bun` have two such files each, and `untested-bun-workspace` has a whole package with no test file. There is no network access and no install step: every
fixture resolves its runner from this checkout's own `node_modules`, which is
why `covergen.fixtures.yaml` gives each of them `root: ..` and a `cwd` inside
`fixtures/`.

`src/fixtures.test.ts` drives them as part of `npm test`: preflight, a whole
project coverage run, lcov parsing, and segment extraction, stopping one step
short of generation so no fixture ever needs an Anthropic key. A fixture whose
toolchain is not installed is skipped rather than failed.

| Fixture | Runner | Needs |
| --- | --- | --- |
| `vitest-esm-lib` | vitest | `@vitest/coverage-v8` from this repo |
| `bun-lib` | bun | `bun` on PATH |
| `jest-cjs` | jest | `jest` from this repo |
| `rspec-min` | rspec | `bundle install` inside the fixture (rspec, simplecov, simplecov-lcov) |
| `pytest-min` | pytest | `pytest` and `pytest-cov` importable by the interpreter in its `pytest.command` |
| `go-min` | go | `go` on PATH (1.22 or newer), which brings `gofmt` with it |
| `node-test-min` | node-test | Node 22 or newer; `tsx` from this repo |
| `untested-node` | node-test | Node 22 or newer, `tsx` from this repo, and `git` on PATH. Two source files with no test: `src/shipping.ts`, and `src/ledger.ts`, whose class makes Node 25 and 26 report the function above it as run. `replies/` holds one spec for each. Driven by `npm run demo:untested` and `src/untested-demo.test.ts` against a committed temp copy, never in place |
| `untested-bun` | bun | `bun` and `git` on PATH. The same shape on bun, which also reports only the files a test loaded. `src/shipping.ts` has an import line bun counts and covergen does not, and a return type line covergen counts and bun does not. `replies/` holds one spec for each. Driven by `npm run demo:untested`, `src/untested-demo.test.ts` and `src/untested-bun.test.ts` against a temp copy, never in place |
| `untested-bun-workspace` | bun | `bun` and `git` on PATH. A workspace root and two packages with an entry each in `covergen.fixtures.yaml`: `packages/orders` has a test and imports `packages/pricing` by package name, and `packages/pricing` has no test file at all. `replies/` holds one spec for each pricing file. No install is run: the demo makes the one link an install would. Driven by `npm run demo:untested` and `src/untested-demo.test.ts` against a committed temp copy, and `packages/pricing` alone by `src/untested-bun-workspace.test.ts`, never in place |
| `audit-vitest` | vitest | `@vitest/coverage-v8` from this repo. Deliberately bad tests: one case of every shape `covergen audit` has a verdict for |
| `audit-go` | go | `go` on PATH. One `TestXxx` that calls the code and asserts nothing |
| `audit-bun` | bun | `bun` 1.4.5 or newer on PATH: line coverage is not proven below 1.4.5, so the tests skip there. One `bun:test` spec with a kept case, a weak case with coverage of its own and a redundant one, so `covergen audit` judges bun cases one by one and `audit --fix` can plan a rewrite and a removal. `replies/` holds the canned rewrite `npm run demo:audit-cases` replays for the weak case |
| `audit-pytest` | pytest | `pytest` and `pytest-cov` importable by `python3`. One spec with a kept case, a weak case with coverage of its own, a redundant one inside a test class, a decorated case and a kept class method, so `covergen audit` judges pytest cases one by one and `audit --fix` and `audit --pr` can plan a rewrite and a removal by span. `replies/` holds the canned rewrite that `npm run demo:audit-cases` and the pytest `audit --fix` test in `src/fixtures.test.ts` replay for the weak case |
| `audit-rspec` | rspec | `bundle install` inside the fixture (rspec, simplecov, simplecov-lcov). One spec with a kept case, a weak case with coverage of its own, a redundant one and a brace one-liner the lister leaves out, so `covergen audit` judges rspec `do` cases one by one and `audit --fix` can plan a rewrite and a removal |
| `audit-rust` | cargo | `cargo llvm-cov` and the LLVM tools, as for `rust-min`. Integration tests in `tests/fees.rs` with a kept case, a weak case with coverage of its own and a redundant one, plus one unit test inside `src/fees.rs`, so `covergen audit` judges cargo cases one by one, `audit --fix` can plan a rewrite and a removal, and the inline case is judged but declined |
| `audit-fix` | vitest | `@vitest/coverage-v8` from this repo, and `git` on PATH. A shopping-cart module and one spec with a case of every shape `audit --fix` acts on (kept, removed, rewritten on round one, rewritten on round two, frozen), canned rewrites in `replies/` and the replay generator in `replay.ts`. Driven by `npm run demo:audit-fix` and `src/audit-fix-demo.test.ts` against a committed temp copy, never in place |
| `audit-gaps` | vitest | `@vitest/coverage-v8` from this repo. Two sources and two specs with every line covered, and one planted bug (20 to 21 in `src/parking.ts`) no test catches. One more gets past its own spec and is caught by the other. Driven by `npm run demo:gaps` and `src/gaps-demo.test.ts` against a temp copy, never in place |
| `changed-lines` | vitest | `@vitest/coverage-v8` from this repo, and `git` on PATH. `src/` is main, with one line no test runs and one planted bug no test catches. `branch/` holds the files a branch changes: a function no test runs, a new file with no spec, and a limit no test pins down. `replies/` holds the canned tests, one of which is refused first. Driven by `npm run demo:changes` and `src/changes-demo.test.ts` against a temp git repo with a bare one as its remote, never in place |
| `gaps-go` | go | `go` and `git` on PATH. One source and one spec with every line covered, and one planted bug (20 to 21 in `shipping.go`) no test catches. `replies/` holds the canned test that `src/fixtures.test.ts` replays for it against a temp copy: the bug is listed, the test is added, the bug is gone, and the PR is built from the journal without being opened |
| `gaps-pytest` | pytest | `pytest` and `pytest-cov` importable by `python3`, and `git` on PATH. The same on pytest: one planted bug (20 to 21 in `src/library/fines.py`) no test catches, and its canned test in `replies/` |
| `explore-app` | none (explore) | A Chromium the pinned `@playwright/test` can launch (`npx playwright install chromium`, or `COVERGEN_BROWSER_PATH`). Not a coverage fixture: a notes app behind a cookie login, one existing Playwright spec and canned generator replies, driven by `npm run demo:explore` and `src/explore-demo.test.ts` against a temp copy |
| `corpus/mini-repo` | none | Not a runner fixture: input for the corpus builder's pairing tests in `scripts/corpus/corpus.test.ts`, never executed |
| `rust-min` | cargo | `cargo llvm-cov` on PATH, plus the LLVM tools: `rustup component add llvm-tools-preview`, or `LLVM_COV` and `LLVM_PROFDATA` pointing at the system binaries |

Run one by hand:

```bash
npx tsx src/cli.ts --config fixtures/covergen.fixtures.yaml preflight --repo vitest-esm-lib
npx tsx src/cli.ts --config fixtures/covergen.fixtures.yaml baseline --repo vitest-esm-lib
```

The results these produce are the evidence behind `docs/SUPPORT.md`.
