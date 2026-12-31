# What a `bun test` adapter for loopwright needs

Loopwright 0.3.0 ships test adapters for Vitest and Jest only, so the `tests` collector of this repo
is `unconfigured`: the gate reports failing tests and coverage as `n/a`. The tests run in `ci.yml`,
not in the gate. Everything below was observed with Bun 1.3.14.

## Where it fits

| File | Change |
|---|---|
| `scripts/adapters/bun-test.mjs` | New adapter: `{ name: 'bun-test', collector: 'tests', defaultCommand, collect(ctx) }` |
| `scripts/adapters/index.mjs` | Register it |
| `scripts/detect-stack.mjs` | `detectTests`: pick it when `bun.lock` exists and the `test` script is `bun test` |
| `config.json` | `collectors.tests = { "adapter": "bun-test" }` |

`lib/collect-metrics.mjs` and `lib/evaluate.mjs` need no change.

## Input

```sh
bun test --coverage --coverage-reporter=lcov --coverage-dir=.loopwright/reports/coverage \
  --reporter=junit --reporter-outfile=.loopwright/reports/junit.xml
```

plus the process exit code and stderr.

## Output, under `.loopwright/reports/`

- `test-summary.json`: `{ ok, ranSuccessfully, total, passed, failed, skipped, suitesFailed,
  failures: [{ file, title, message }], fileFailures: [{ file, message }] }`
- `coverage/coverage-summary.json`: `{ total: { lines: { pct }, functions: { pct } },
  "<absolute file>": { lines: { pct } } }`
- A missing `bun` or a run with no JUnit file is `{ ok: false, error }`, never a pass.

## Traps

1. A test file that fails to load (bad import) is **absent from the JUnit XML**. It only shows in
   stderr, as `# Unhandled error between tests`. `suitesFailed` has to come from there, and a
   non-zero exit with no failure in the XML must still count as a failed suite.
2. `<failure>` carries a `type` and no message. The message has to be read from stderr.
3. `test.todo` is `<skipped message="TODO">`; count it with the skipped ones.
4. lcov has no branch records (`BRDA`) and no statements. `coverage.branches` and
   `coverage.statements` stay `n/a`, so the branch floor is not enforced on a Bun repo.
5. lcov lists only the files the tests loaded. A file no test imports does not lower the percentage.

## Around the adapter

- The full suite takes about 24 minutes on `ubuntu-latest`; `quality-gate.yml` stops at
  `timeout-minutes: 20`.
- This repo already runs the suite in `ci.yml`. Running it again in the gate doubles that time,
  unless the gate reads the reports CI produced.

## Other engine problems found here

- `analyze-source.mjs` crashed on any call named like a test with no arguments (`it.next()`,
  `fit()`): `ts.isStringLiteralLike(undefined)`. Patched locally with a one-line guard, which the
  next `install.sh` run overwrites.
- `fit(...)`, a text-fitting helper here, is read as Jasmine's focused test: 25 false
  `integrity.focusedTests`, which has `hardMax: 0`. **Every PR is blocked by this.** The repo has no
  `.only` at all.
- `detect-stack.mjs` misses TypeScript declared as a `peerDependency`, and source under `packages/`.
- `quality-gate.yml` has no Bun install; this repo's copy adds one.
- On a case-insensitive filesystem (macOS default) `tsc` reports 39 errors in `packages/tui`
  (`chrome.ts` beside `Chrome.tsx`). Linux, and CI, report none. This one is the repo's, not the
  engine's.
