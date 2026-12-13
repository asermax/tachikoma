# DES-003: Testing Conventions

## Status

Accepted

## Context

This document establishes the testing conventions for this repo's stack: vitest running TypeScript sources directly, a mirrored test structure with AC traceability, structural fakes instead of patch-based mocking, and real SQLite/git/process integration in temp directories. Tests are part of the quality gates — `just check` runs Biome, `tsc --noEmit`, and `vitest run`.

## Pattern

### 1. Directory structure

Tests mirror the source layout: extension tests live in `tests/<extension>/<topic>.test.ts`, matching `src/extensions/<extension>/<topic>.ts`; core tests sit at the `tests/` root (`config.test.ts`, `db.test.ts`, `events.test.ts`, `adapter.test.ts`, `smoke.test.ts`). Shared per-area fixtures go in `tests/<extension>/setup.ts` or `helpers.ts` — plain modules imported explicitly, never auto-loaded. A fixture that must run as a process of its own is a script under `tests/<extension>/fixtures/`, shares its contract through the area's `setup.ts`, and is spawned, never imported. Suite-wide Vitest harness hooks live under `tests/setup/` (`globalSetup` and `setupFiles` wired in `vitest.config.ts`), with subprocess harness fixtures under `tests/setup/fixtures/*.fixture.ts` (outside `tests/**/*.test.ts`, spawned via `tests/setup/fixtures/vitest.config.ts` which inherits the root harness).

Naming: `describe("<function or unit>")` blocks with `it("<behavior in plain prose>")` cases. Import test APIs by name from `vitest` (`describe`, `it`, `expect`, `vi`) — no globals.

### 2. Narrow structural fakes over module mocking

Modules under test take their collaborators as **narrow `Pick<>` seams**, and tests construct plain objects with `vi.fn()`:

```ts
// src/extensions/skills/suggest.ts
export type SkillClassifier = Pick<SideRunner, "runJob" | "classify" | "choose">;

// tests/skills/suggest.test.ts — a plain object of vi.fn()s, no provider and no network; the job
// call is the REAL runner walking the entries the case chose (tests/agent/helpers.ts: runnerOver,
// roleEntry, chatEntry, jevEntry, unusableEntry)
const classifier = { runJob: runnerOver(fakeLog, [jevEntry]), classify: vi.fn(), choose: vi.fn() };
```

The same pattern covers `Completer` (`Pick<SideRunner, "complete">`), `Runner` (`Pick<SideRunner, "run">`), and dependency bags like `SpawnDeps`/`ReconcileDeps`. A classification job's seam names the methods its call site uses, and its fake runs the real runner over the entries a case chooses, so the fake shows the order, the `isLast` flag and the all-failed error: `runnerOver` and the entry fixtures live in `tests/agent/helpers.ts`, and the boundary and skills suites import them from there. Loggers are faked structurally: `{ warn: vi.fn(), error: vi.fn() } as unknown as Logger`.

Do not reach for `vi.mock()` module replacement — if a dependency is hard to fake, narrow the seam in the module under test instead.

vitest clears every mock's call history before each test (`clearMocks` is on by default), so what a mock records while the suite loads — in `beforeAll`, for example — is read where it is recorded, not in a later test.

### 3. Database tests: real SQLite, temp dirs, DDL mirrors

Database-touching tests use a **real SQLite file in a temp directory** — never an abstraction over the DB:

```ts
const dir = await mkdtemp(join(tmpdir(), "tachi-tasks-"));
const db = createDatabase(join(dir, "test.db"));
runMigrations(db);
```

Extension tables not yet covered by the central `drizzle/` migrations are created from a **DDL mirror** in the area's `setup.ts` (see `tests/tasks/setup.ts`, `tests/detached-processes/setup.ts`), always marked with the comment `// DDL mirror of schema.ts — remove once central migrations include these tables`. Keep the mirror byte-faithful to what drizzle-kit would generate; delete it when the central migration lands.

### 4. Real integration in temp dirs

Where the unit's job _is_ the external system, test against the real thing, sandboxed in `mkdtemp` directories:

- **git** (`tests/git/`, `tests/projects/`): run the real `git` binary via `runGit`. Helpers in `tests/git/helpers.ts` provide `initRepo` (repo-local identity, `commit.gpgsign false` so commits work anywhere), `commitFile`, and `setupRemotePair` (bare origin + two clones for ahead/behind/diverged topologies).
- **processes** (`tests/detached-processes/`): spawn real OS processes and observe exit/output through the repository.
- **pi sessions** (`tests/agent/session-tree-projection.test.ts`): a real `AgentSession` that reaches no model — an isolated agent dir whose `auth.json` only satisfies the auth preflight, a model from the built-in catalog, and `session.agent.streamFunction` replaced by a recorder that reads the provider-facing context with `getCurrentSystemMessage()` and `getCurrentTools()`. Use it where a unit's job is what pi puts in a request or how it moves a leaf; a fake `sessionManager` shows neither.

- **a call on the wire** (`tests/agent/side-run-offline.test.ts`): where the unit's job is what a request carries — a thinking level, a credential, how many requests one attempt makes — run the real pi-ai code against a stubbed `globalThis.fetch` (`vi.stubGlobal`, undone in `vi.unstubAllGlobals()`) that records each body and answers a canned stream or status, over an offline `ModelRuntime` (`modelsPath: null`, `refreshOnCreate: false`) whose isolated `auth.json` holds only fake keys.
- **pi's own retries** (`tests/agent/shadow-fork-offline.test.ts`): a real session whose stream stand-in fails every request with a message pi retries (`fetch failed`) shows how many requests a turn makes; where a unit must prove that it writes nothing, the case snapshots its own directories — path, modification time and content — before and after.
- **turn boundaries inside one exchange** (`tests/agent/adapter-offline.test.ts`): a real session whose stream stand-in scripts each request shows what one prompt emits between two assistant turns. To steer inside the running turn, hold the first request open after its text and release it once `session.steer()` was called — pi polls steering only after a turn ends, so the order needs no sleep. To reach the truncated-response recovery, answer with a `length` stop below the model's `maxTokens` and register an inline extension whose `session_before_compact` handler returns a canned compaction, so no summary request reaches the stand-in.

Temp-directory lifecycle is owned by the Vitest harness rather than individual test files:

- **Run sandbox (`tests/setup/temp-dir-global.ts`, `globalSetup`)**: creates a per-run directory (`run-<pid>-t<ticks>-<rand>` when `/proc/<pid>/stat` is available, `run-<pid>-<rand>` otherwise) inside a namespace directory under the caller's OS temp dir (`tachikoma-test-runs-<uid>` where `process.getuid()` is available, `tachikoma-test-runs` otherwise) and redirects `TMPDIR`, `TMP`, `TEMP`, and `TACHIKOMA_TEST_TMP_ROOT` into it. On startup it sweeps dead, zombie, and PID-reused `run-<pid>-*` orphans while preserving live concurrent runs and unrelated entries ([DES-012](DES-012-namespace-sweep-cleanup.md)). Teardown performs best-effort synchronous cleanup of the run root (and removes the namespace directory when empty) and retires the `exit` handler once the run root is gone. An exit that reaches the `exit` handler — `SIGINT`/`SIGTERM` and an unhandled rejection end Vitest before its teardown and before the pool close that would have ended the workers — first stops verified direct-child workers, then performs the same cleanup without overriding Vitest's exit code (any detached grandchild outliving a killed worker is healed on the next run's startup sweep).
- **Per-file sandbox (`tests/setup/temp-dir-file.ts`, `setupFiles`)**: creates a fresh `file-<pid>-*` subdirectory under `TACHIKOMA_TEST_TMP_ROOT` (falling back to `tmpdir()`), points `TMPDIR`/`TMP`/`TEMP` to it, and restores those variables and removes the subdirectory in `afterAll`.

Tests calling `mkdtemp(join(tmpdir(), ...))` — as well as production `tmpdir()` callers and spawned child processes — land inside this managed sandbox and need no per-test `rm()` boilerplate. Tests that start background timers or file writers inside temp directories (for example `pino-roll` file sinks in `tests/log.test.ts`) close those handles in `afterEach` before per-file teardown removes the directory.

### 5. No live LLM or network

Tests never call a model or the network. `SideRunner` is always faked through its `Pick<>` seams; Telegram tests fake the Bot API surface; a pi session a test does build (see §4) runs against a recording stream function in an isolated agent dir, and a one-shot or a classifier call against a stubbed `fetch`, so neither reaches a model or the network. If a behavior seems to require a live model, the unit is cut wrong — split the prompt-assembly/parsing logic from the call.

### 6. Async and time

- Poll conditions with a `waitFor(condition, timeoutMs)` helper (see `tests/detached-processes/setup.ts`) instead of fixed sleeps.
- Use `vi.useFakeTimers()` for hold-window/digest timing logic (see `tests/notifications/router.test.ts`); restore real timers in `afterEach`.
- Never leave a test dependent on wall-clock races.

## Rationale

1. **Structural fakes**: `Pick<>` seams document exactly what a module needs, keep fakes one object literal long, and break loudly at compile time when the real interface changes — unlike patch-by-path mocking.
2. **Real SQLite/git/processes/pi sessions**: the behaviors under test (migrations, rebase topologies, PID lifecycles, what a request carries) live in those systems; faking them tests the fake.
3. **DDL mirrors**: let extension tests run before central migration generation (DES-002 forbids running `drizzle-kit generate` from feature work) without committing throwaway migrations.
4. **Mirrored layout**: finding the tests for any module is mechanical.

## Exceptions

- `tests/smoke.test.ts` wires more of the app together than a unit test would — acceptable as the single end-to-end guard.
- Pure helpers with no collaborators need no fakes or temp dirs; test them directly.

## Related Patterns

- DES-001: Unified extension API (the seams extensions expose)
- DES-002: Extension authoring conventions (test placement, validation gates)
- DES-004: Logging conventions (fake loggers in tests)
- DES-012: Namespace sweep over tracked creation (dead-PID test-run temp-dir sweep)
