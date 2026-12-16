# Plan: migrate Bell Pull from Deno to Bun

Reference: `rebolyte/teddygram` (Bun 1.3, Elysia, bun:test, oxlint/oxfmt, prek, multi-stage oven/bun Dockerfile).

## Status

Done on `claude/bun-migration-plan`. Deviations from the plan below:

- `@logtape/redaction` pinned to `^1.3.5` (Deno had resolved 2.x, pulling a second logtape). All logtape packages now share 1.x.
- Bun types `Response.json()` as `Promise<unknown>` (Deno: `any`); fetch helpers in openweather, google-calendar, ticktick now cast to their response types.
- `run()` keeps its `signal` option; abort calls `server.stop()` on both servers.
- oxlint `no-unused-expressions` set to `allowTaggedTemplates` (logtape's `` log.info`...` `` calls).
- Deno-only test option `{ sanitizeOps: false }` dropped from one telegram test.
- Dockerfile keeps running as root (no `USER bun`) so writes to the existing mounted data dir keep working.
- Not verified here: `docker build` (no daemon in the sandbox; the image layout and CMD were run by hand instead), CI on GitHub, Telegram webhook and OAuth against real services.

## Goal

Same app, same architecture, new runtime + toolchain. No behavior changes. One PR, ordered commits, suite green at the end.

## Decisions

| Area      | Choice                                                           | Why                                                                                      |
| --------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| HTTP      | keep Hono, `hono/deno` -> `hono/bun`                             | teddygram moved to Elysia; that is a rewrite, not a runtime swap                         |
| Results   | keep neverthrow                                                  | teddygram uses better-result; separate decision                                          |
| SQLite    | keep `node:sqlite` driver, rename `DenoSqlite*` -> `NodeSqlite*` | verified works on Bun 1.4.5; zero driver change. `bun:sqlite` (teddygram) is a follow-up |
| Tests     | `bun:test`                                                       | replaces `@std/testing/bdd`, `@std/expect`, `@std/assert`, `@std/testing/mock`           |
| Typecheck | `tsc --noEmit` + `@types/bun`                                    | replaces `deno check`                                                                    |
| Lint/fmt  | oxlint + oxfmt                                                   | match teddygram; oxfmt `printWidth: 100` to match current `deno fmt`                     |
| Hooks     | prek (optional)                                                  | teddygram runs oxlint/oxfmt pre-commit                                                   |
| Deps      | `package.json` + `bun.lock`, npm names (`remeda`, `zod`, `hono`) | jsr specifiers go away                                                                   |
| Version   | `version` moves `deno.json` -> `package.json`                    | deploy script reads it                                                                   |

Verified in a scratch Bun 1.4.5 project: `node:sqlite`, `bun:sqlite`, `BroadcastChannel`, `import.meta.main`, msw 2.12 `setupServer` intercepting `fetch` under `bun test`, `bun:test` `mock()` call shape, `hono/bun` `serveStatic`.

## Inventory of Deno touchpoints

| Where                                                                         | Today                                                        | Bun                                                                                    |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| `src/services/config.ts` (15x)                                                | `Deno.env.get("X")`                                          | `process.env.X` (Bun autoloads `.env`)                                                 |
| `src/main.ts`                                                                 | `Deno.serve({ port, signal, onListen })`, `Deno.HttpServer`  | `Bun.serve({ port, fetch })`, `Server` type; abort via `server.stop()`                 |
| `src/server.test.ts`                                                          | `Deno.test` + `t.step`, `Deno.HttpServer`, `server.finished` | `describe`/`it`, `server.url`, `await server.stop()`                                   |
| `src/server.ts`                                                               | `serveStatic` from `hono/deno`                               | `hono/bun`; `import.meta.url` root works as-is                                         |
| `src/utils/harness.ts`, `migrate.ts`                                          | `Deno.cwd()`                                                 | `process.cwd()`                                                                        |
| `migrate.ts`                                                                  | `@std/cli/parse-args`, `Deno.args`, `Deno.exit`              | `node:util` `parseArgs`, `process.argv`, `process.exit` (copy teddygram)               |
| `src/services/sqlite.ts`                                                      | `DenoSqliteDriver` on `node:sqlite`                          | rename only; drop `deno-lint-ignore`s if oxlint does not flag them                     |
| 14 test files                                                                 | `@std/testing/bdd`, `@std/expect`                            | `bun:test` (same names: `describe`, `it`, `beforeAll`, `expect`)                       |
| `tests/fixtures/mocks.ts` + 3 tests (30 uses)                                 | `spy`, `Spy`, `assertSpyCalls`, `.calls[i].args`             | `mock`, `Mock`, `expect(fn).toHaveBeenCalledTimes(n)`, `.mock.calls[i]`                |
| 20 files                                                                      | `@zod/zod`                                                   | `zod`                                                                                  |
| 6 files                                                                       | `@remeda/remeda`                                             | `remeda`                                                                               |
| `deno.json` compilerOptions                                                   | `jsx: precompile`, `jsxImportSource: hono/jsx`               | `tsconfig.json`: `jsx: react-jsx`, `jsxImportSource: hono/jsx`                         |
| `deno.json` fmt/lint                                                          | lineWidth 100, double quotes, semis                          | `.oxfmtrc.json`, `oxlint.config.ts`                                                    |
| 16 `deno-lint-ignore` comments                                                | mostly `no-explicit-any`, `require-await`                    | `// oxlint-disable-next-line <rule>` where still needed (keep comments, per CLAUDE.md) |
| `mise.toml`                                                                   | `deno` tool, `deno run/test/fmt/lint` tasks                  | `bun` tool, tasks below                                                                |
| `Dockerfile`                                                                  | `denoland/deno:alpine`, `deno run --allow-*`                 | `oven/bun:1-alpine` multi-stage (teddygram), `bun migrate.ts && bun src/main.ts`       |
| `scripts/deploy.sh`                                                           | `deno eval` reads/writes `deno.json` version                 | `bun -e` on `package.json` (copy teddygram)                                            |
| `.github/workflows/ci.yml`                                                    | `denoland/deno` image, test/lint/fmt, no typecheck           | `oven-sh/setup-bun`, `bun install --frozen-lockfile`, tsc, test, oxlint, oxfmt --check |
| `CLAUDE.md`, `AGENTS.md`, `README.md`, `.claude/skills/write-bellpull-plugin` | deno commands                                                | bun/mise commands                                                                      |
| `.gitignore`                                                                  | `.deno/`                                                     | `node_modules/`                                                                        |

## Dependency map

| deno.json                                                                                                       | package.json                                                  |
| --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `jsr:@hono/hono`                                                                                                | `hono`                                                        |
| `jsr:@logtape/*`                                                                                                | `@logtape/*` (npm)                                            |
| `jsr:@remeda/remeda`                                                                                            | `remeda`                                                      |
| `jsr:@zod/zod`                                                                                                  | `zod`                                                         |
| `jsr:@std/cli`                                                                                                  | drop (`node:util`)                                            |
| `jsr:@std/assert`, `expect`, `testing`                                                                          | drop (`bun:test`)                                             |
| `npm:*` (anthropic, arctic, capnweb, grammy, kysely, luxon, msw, neverthrow, node-cron, rss-parser, ts-pattern) | same names                                                    |
| dev                                                                                                             | `@types/bun`, `@types/luxon`, `typescript`, `oxlint`, `oxfmt` |

## mise tasks

```toml
[tools]
bun = "1.4.5"

[tasks]
dev = "bun --watch src/main.ts"
start = "bun src/main.ts"
test = "bun test"
test_watch = "bun test --watch"
"ts:check" = "tsc --noEmit"
lint = "bunx oxlint ."
fmt = "bunx oxfmt ."
migrate = "bun migrate.ts"
```

Use `--watch`, not `--hot`: `--hot` keeps module state, so node-cron tasks and both servers would leak across reloads.

`mise run test --filter X` becomes `bun test -t X`.

## Steps (one commit each)

1. **Scaffold.** Add `package.json` (deps above, `version`, `packageManager: bun@1.4.5`), `tsconfig.json` (teddygram's, minus DOM/preact, plus `jsxImportSource: hono/jsx`), `bun install`. Keep `deno.json` for now.
2. **Imports.** sed `@zod/zod` -> `zod`, `@remeda/remeda` -> `remeda`, `hono/deno` -> `hono/bun`. Check: `tsc --noEmit` (expect only Deno-global errors).
3. **Runtime globals.** `config.ts` env, `harness.ts`/`migrate.ts` cwd, `migrate.ts` args/exit, `main.ts` `Bun.serve`, rename sqlite driver. Check: `tsc` clean, `bun migrate.ts` on a copy of the prod DB, `bun src/main.ts` serves `/health` on both ports.
4. **Tests.** Swap bdd/expect imports to `bun:test`; port `mocks.ts` spies to `mock()` and update the 3 spy-using tests; rewrite `server.test.ts` without `t.step`. Check: `bun test` matches the Deno run (14 files, 146 steps today).
5. **Lint/fmt.** Add oxlint/oxfmt configs, convert `deno-lint-ignore` comments, one reformat commit on its own so review can skip it. Check: `oxlint`, `oxfmt --check` clean.
6. **Ops.** Dockerfile, `deploy.sh`, CI workflow, `.gitignore`, `mise.toml`. Check: `mise run docker_build && mise run docker_run`, hit `/health`, run one plugin cron via the dashboard "run now".
7. **Cleanup.** Delete `deno.json`, `deno.lock`; update `CLAUDE.md`, `AGENTS.md`, README, plugin skill. Check: `rg -i deno` returns only intentional hits.

## Risks / verify early

- **`Bun.serve` lifecycle.** No `signal` option or `finished` promise; `run()` returns servers and the test calls `stop()`. Shape of `RunResult` changes.
- **JSX.** `precompile` is Deno-only; `react-jsx` with `hono/jsx` is the documented Bun setup. Render the dashboard and plugin settings pages once.
- **Kysely result types.** `node:sqlite` on Bun returns `number` for `changes`; code already wraps with `Number(...)`. Watch `insertId` consumers if any appear.
- **oxlint vs deno lint.** Different rule sets; expect new warnings (e.g. unused vars in tests). Fix or configure, don't bulk-disable.
- **Formatting churn.** oxfmt is prettier-compatible, not identical to `deno fmt`. Isolate in one commit.
- **Lost sandbox.** Deno `--allow-*` permissions go away. Acceptable for a single-user VPS app; note it.
- **capnweb, grammy webhook, arctic OAuth.** Pure npm/fetch; expected fine. Exercise the Telegram webhook and one OAuth connect in staging before deploy.

## Out of scope (possible follow-ups)

- `bun:sqlite` driver (teddygram's `BunSqliteDriver`; wrap `changes`/`lastInsertRowid` in `BigInt` as it does).
- Hono -> Elysia, neverthrow -> better-result.
- `Bun.serve` `routes` instead of Hono static serving.
- prek pre-commit hooks.
