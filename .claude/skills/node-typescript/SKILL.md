---
name: node-typescript
description: Node.js 24 + TypeScript 7 (strict, ESM, npm workspaces) conventions for this monorepo — async correctness, timeouts and AbortSignal, error types, configuration, process lifecycle and graceful shutdown, logging, dependencies. Use when writing or reviewing any TypeScript under packages/core, packages/api or scripts, adding a dependency, touching main.ts/platform.ts, env/config, or debugging hangs, leaks or unhandled rejections.
---

# Node.js + TypeScript

Workspaces: `@platform/core` (pure), `@platform/api` (Fastify + worker, bundled by esbuild via `build.mjs`),
`@platform/web`, `@platform/infra`. Shared compiler settings: `tsconfig.base.json` (strict, ESNext modules,
`moduleResolution: Bundler`, `allowImportingTsExtensions`, `noEmit` — tsx runs TS in dev, esbuild bundles for prod).

## Rules
- **Types:** no `any` in new code except at true boundaries (DB rows use the `Row` type in `db.ts`). Parse untrusted
  input with Zod at the edge, then work with inferred types. Prefer discriminated unions for results
  (`{ status: 'ok' } | { status: 'denied'; reason }`, as `ToolResult` does) over throwing for expected outcomes.
- **Errors:** throw `PlatformError(code, message, { retryable, details })` from `@platform/core` for anything that
  reaches a client or the engine; the code maps to an HTTP status. Never throw strings. Mark `retryable` honestly — the
  engine's retry policy trusts it.
- **Async:** every promise is awaited, returned, or explicitly `void`-ed with a `.catch`. Independent awaits →
  `Promise.all`. No async work in constructors. `setInterval` timers in long-lived processes get `.unref()`.
- **Timeouts:** every network call has a deadline. Pass an `AbortSignal` (`AbortSignal.timeout(ms)`,
  `AbortSignal.any([...])`) to `fetch` and AWS SDK `client.send(cmd, { abortSignal })` — a `Promise.race` timeout
  alone leaves the request running (and, for Bedrock, still billing tokens).
- **Time and randomness** come from injected ports (`clock`, `now`), never `Date.now()` in core — tests drive time
  with `TestClock`.
- **Config:** read `process.env` only in `packages/api/src/platform.ts` / CLIs; validate and convert once, pass typed
  config down. Document every new variable in `.env.example`.
- **Imports:** `node:` prefix for built-ins; import from `@platform/core` (its `index.ts`), not deep paths.
- **Dependencies:** justify each new one (size, maintenance, licence); prefer built-ins (`node:crypto`, `fetch`,
  `node:test`-free — we use Vitest). Runtime deps of core are left external by esbuild, so they must also be in the
  api package's runtime install (see Dockerfile).
- **Logging:** in the API use the Fastify/pino logger (`req.log`, `app.log`) with objects, not string concatenation;
  never log tokens, secrets, prompts with customer data, or full tool inputs. Worker code currently uses
  `console.log` — prefer a pino logger for anything new.

## Process lifecycle
- `main.ts` starts roles `api | worker | all`. On SIGTERM (ECS stop, 30 s default before SIGKILL): stop accepting
  work (`app.close()` for HTTP, stop the poll interval), let in-flight work finish within a deadline, then close the
  DB pool. Add a hard timeout so shutdown can't hang past the ECS `stopTimeout`.
- Register `process.on('unhandledRejection')` → log + exit non-zero (let ECS replace the task) rather than continuing
  in an unknown state.

## Gotchas
- TypeScript 7 is the native (Go) compiler: fast, but some older tsconfig options are removed; check
  `npx tsc -p <pkg>/tsconfig.json` output rather than assuming editor diagnostics match.
- `.ts` extension imports work because of `allowImportingTsExtensions` + bundling; don't switch to `NodeNext`
  resolution without changing every import.
- PGlite (WASM) is slow to start; keep one instance per test file (helpers do this).
- `JSON.stringify` drops `undefined` and throws on `BigInt`; Postgres `bigint`/`numeric` come back from `pg` as
  strings — convert explicitly.
