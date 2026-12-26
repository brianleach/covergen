# Development

Part of the [covergen](../README.md) docs. Related: [contributing](../CONTRIBUTING.md), [design notes](DESIGN.md), [decisions](DECISIONS.md).

```bash
npm run dev -- run --repo rails-api --file app/services/foo.rb   # tsx src/cli.ts
npm test           # vitest run
npm run test:watch # vitest
npm run typecheck  # tsc --noEmit plus the test tsconfig
npm run build      # tsc into dist/
npm start -- --help
```

TypeScript, Node 22, ESM with NodeNext, so relative imports end in `.js`.
commander for the CLI, Zod plus YAML for config, pino for logging, Vitest for
tests, `@anthropic-ai/sdk` for generation. There is no database; per-repo state
lives in `<repo>/.covergen/`.

Tests are `*.test.ts` beside the source file they cover, 68 of them under `src/` today.
`src/types.ts` is the contract between pipeline stages: change it deliberately
and update every consumer. Other conventions from `CLAUDE.md`:

- Lean. No abstractions for hypothetical futures.
- Never run a model in CI.
- Never open a PR without an explicit go-ahead. `sweep --pr`, `audit --pr` and
  `pr --from` are the only paths that push; every other run leaves the work in
  the checkout.
- The Anthropic key never enters `process.env`.
- Runners shell out with `execFile`, honor `commandPrefix`, and always write lcov
  to a path they return.
- No em dashes in any written output.
