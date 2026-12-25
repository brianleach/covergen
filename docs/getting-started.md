# Getting started

Part of the [covergen](../README.md) docs. Related: ["Choosing a generator"](configuration.md#choosing-a-generator), [commands](commands.md), [per-repo requirements](runners.md).

What it is, in thirty seconds: https://brianleach.github.io/covergen/

Coverage-gated LLM test generation. covergen points at a sibling repo, finds
uncovered lines, asks Claude for candidate tests, and keeps only the candidates
that build, pass `gate.k` times in a row, strictly raise line coverage, pass the
repo's own validate commands, and kill enough mutants on the lines they just
covered: by default at least two, or the only one when just one could be
planted, and 60% of those tried. Everything else is discarded automatically. No model ever runs in
CI: generated tests are committed and reviewed like any other code. The design
follows the published work on Uber AutoCover (ICSE-SEIP 2026), Meta TestGen-LLM,
and CoverUp. Architecture notes are in `CLAUDE.md`, design notes in
[docs/DESIGN.md](DESIGN.md). Which stacks it runs on today, with the
evidence, is in [docs/SUPPORT.md](SUPPORT.md).

## Install

```bash
npm i -g covergen
covergen --help
```

Node 22 or newer. Then, from the repo you want covered:

```bash
curl -o covergen.yaml https://raw.githubusercontent.com/brianleach/covergen/main/covergen.example.yaml
$EDITOR covergen.yaml                    # point the repo entries at your checkouts
echo 'ANTHROPIC_API_KEY=sk-ant-...' > .env   # only for generator: api, never committed
covergen preflight --repo <name>
```

covergen generates on your Claude Code subscription by default, so the key is
needed only with `generator: api` (see "Choosing a generator"). `preflight` is
offline and says what each runner still needs before covergen can read coverage. The eight idiom packs ship inside the package, so an
`idiom_pack: ./idioms/rspec.md` entry works without a copy of this repo: a pack of
that name next to your own config wins, and covergen falls back to the bundled one.

Contributors work from a checkout instead, with `npm run dev`. That is the Quick
start below.

## Quick start

```bash
npm install
cp covergen.example.yaml covergen.yaml   # point at sibling repos
cp .env.example .env                     # Anthropic key, only for generator: api
npm run dev -- run --repo rails-api --file app/services/foo.rb
```

`npm run dev` is `tsx src/cli.ts`. For the compiled CLI, `npm run build` then
`npm start -- run --repo rails-api --file app/services/foo.rb`.

To try covergen without wiring up another repo, run it on its own source.
`covergen.covergen.example.yaml` is a working config with `root: .`, the vitest
runner, `sources: ["src/**/*.ts"]`, and this repo's own `npm run typecheck` and
`npm test` as the validate commands:

```bash
npm run dev -- preflight --repo covergen --config covergen.covergen.example.yaml
npm run dev -- baseline  --repo covergen --config covergen.covergen.example.yaml
npm run dev -- run --repo covergen --config covergen.covergen.example.yaml --file src/git.ts
```

`preflight` and `baseline` are offline: they never call a model, so they work
before you have any credentials. `run` does call one. The config sets no `idiom_pack`
because every pack in `idioms/` is framework-specific and this project is plain
`environment: node`.

## Adding a repo

1. Add an entry to `covergen.yaml` with `name`, `root`, `runner` and `sources`.
   Set `cwd` if the suite runs from a subdirectory. Set `command_prefix` if the
   suite needs a version manager or a container.
2. Run `covergen preflight --repo <name>` and do whatever it asks. Every runner
   must be able to write an lcov file; that is the one hard requirement.
3. Point `idiom_pack` at a markdown file describing how tests are written in that
   repo. The packs in `idioms/` cover rspec, vitest on Next.js, bun test, and
   Jest on Expo, pytest and Go, and they ship inside the installed package, so
   `./idioms/rspec.md` resolves to the bundled pack when your own config
   directory has no such file. A repo without a pack still works, it just gets
   less guidance.
4. Set `spec_template` if the repo does not follow the runner's default layout.
5. Add `validate` commands so the repo's own typecheck and lint gate every
   candidate.
6. Run `covergen baseline --repo <name>` to see where the coverage holes are,
   then `covergen run --repo <name> --file <one file> --dry-run`.
