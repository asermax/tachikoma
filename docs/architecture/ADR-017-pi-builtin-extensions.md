# ADR-017: Adopt pi's SDK-exported built-in extensions

**Status**: Accepted
**Date**: 2026-12-08

## Context

pi ships built-in extensions for MCP servers (`mcp`), sandboxed JavaScript tool orchestration (`codemode`), and BM25 deferred tool loading (`tool-search`). Its CLI loads them automatically, but embedded SDK sessions (`createAgentSession` + `DefaultResourceLoader`) load only the extension factories the host supplies.

Tachikoma needs external MCP servers declared in `mcp.json`, sandboxed code mode scripts, and deferred tool discovery to work consistently across interactive conversations, forks, and autonomous background tasks — without breaking Tachikoma's workspace isolation (`{workspace}/.tachikoma/pi`), daily-trunk session lifecycle ([ADR-014](ADR-014-session-source-of-truth.md)), subagent isolation ([ADR-015](ADR-015-subagent-extension-tool-grants.md)), or third-party pi package compatibility.

## Decision

Load all SDK-exported pi built-in extensions (`codemode`, `tool-search`, `mcp`) through a centralized policy in `src/agent/pi-builtins.ts` rather than handling individual capabilities as one-off hooks.

- **Descriptor shape and ordering**: Supply each built-in to `DefaultResourceLoader` using pi's CLI `InlineExtension` descriptor (`{ name, factory, replaceable: true, builtin: true }`) ahead of Tachikoma's inline factories (`selectExtensionFactories`). `builtin: true` registers them as `builtin:<name>` (honoring `-builtin:<name>` opt-outs in `settings.json`) and runs `builtin:mcp`'s `before_agent_start` ahead of Tachikoma's `provideContext` appends so `<mcp_servers>` reaches the model alongside SOUL/USER context. `replaceable: true` lets a third-party pi extension registering `/mcp`, `codemode`, or `tool_search` replace the built-in without conflict. CLI-only unexported built-ins (`llama.cpp`) are omitted.
- **Session-scope matrix**: Load pi built-ins when `bindBackgroundFactories: true` is set, or when the session is not `bare` and its `tools` allowlist is omitted, uses `+`/`-` modifiers, or includes any name outside pi's 8 non-MCP built-in tools (`read`, `bash`, `powershell`, `edit`, `write`, `grep`, `find`, `ls`). Omit pi built-ins for built-in-only forks (such as `FILE_EDIT_TOOLS` extraction forks), `bare` sessions without `bindBackgroundFactories` (`shadowFork`, plain headless side runs), and `bindSubagentFactories` delegated subagents ([ADR-015](ADR-015-subagent-extension-tool-grants.md)).
- **Default activation and dual reachability**: On sessions loading pi built-ins without an explicit `options.tools`, pass `+codemode` and `+tool_search` tool modifiers (respecting `settings.json` `defaultTools` exclusions and plain replacements, and tolerating malformed `defaultTools` values). Leave `codemode.mode` on pi's `"on"` default and preserve stock pi `exposure` semantics: `"codemode"` (default) and `"deferred"` MCP tools are reachable both from `codemode` scripts and on demand via `tool_search` (loading via `tool_search` keeps them callable from `codemode`), while `"direct"` MCP tools are both declared upfront and callable from `codemode`.
- **Workspace-isolated MCP configuration and logs**: Pass `McpExtensionOptions.loadConfig` (`src/agent/mcp-config.ts`) and `logPath: join(workspace.piDir, "mcp.log")` so servers load from `{workspace}/.tachikoma/pi/mcp.json` (global) and, when `ctx.isProjectTrusted()` holds, `{workspace}/.pi/mcp.json` (project overrides), never `~/.pi/agent/mcp.json`. Leave OAuth `credentials` on pi's default (`~/.pi/agent/mcp-auth.json`), matching Tachikoma's machine-level credential sharing for `auth.json`. `pi mcp login` writes that same file when its CLI runs with pi's own agent dir, and only for a server that CLI can see (`~/.pi/agent/mcp.json`, or a trusted project's `.pi/mcp.json`) — never the workspace `mcp.json`; the README and the agent reference give the procedure. Validate server entries with `@earendil-works/pi-mcp`'s exported `validateMcpServerConfig` (a direct dependency, pinned with the other pi packages) and mirror only pi's unexported reader and its exposure/`auth` layer.
- **Clean session shutdown**: Stay on `AgentManager` rather than migrating to `AgentSessionRuntime` ([ADR-014](ADR-014-session-source-of-truth.md)), and route every clean session disposal through `disposeSession(session)` (`src/agent/dispose.ts`), which awaits `session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" })` before calling `session.dispose()` in `finally` — including coordinator process shutdown/restart teardown (leaving the persisted trunk pointer open with no close pipeline). A `finally` or shutdown path calls it as `disposeSessionQuietly`, which logs a failed teardown instead of propagating it. Process teardown additionally awaits `modelRuntime.settleCredentialWrites()`.
- **Headless notification bridge**: Sessions bind extensions without a `uiContext`, so `ctx.hasUI()` stays false and pi hands every handler a no-op UI. `builtin:mcp` reports a failed connection or a missing sign-in only through `ctx.ui.notify`, so `selectPiBuiltinExtensions` wraps that built-in's factory with `withNotificationSink` (`src/agent/extension-notifications.ts`): the reports reach Tachikoma's logger, and one line per server that needs a sign-in names the credential file and the command. No other extension is wrapped.

First-party Tachikoma tools continue registering directly via `pi.registerTool()` per [DES-001](../design/DES-001-unified-extension-api.md).

## Consequences

### Positive

- External MCP servers, `codemode`, and `tool_search` work across main, reachable fork, and background task sessions with stock pi semantics and dual deferred + code-mode reachability.
- Operators configure MCP servers in workspace-local `mcp.json` without colliding with personal `~/.pi/agent/mcp.json`, and can opt out of individual built-ins via standard pi `settings.json`.
- Third-party pi extensions that register `/mcp`, `codemode`, or `tool_search` replace the built-ins cleanly rather than colliding.
- A configured MCP server that cannot connect or needs a sign-in is named in Tachikoma's log with pi's reason, instead of being silently absent.
- `disposeSession` closes stdio MCP child processes and HTTP streams cleanly on fork end, background task end, trunk close, process exit, and in-place `process.execve` restarts.

### Negative

- Background task sessions connect configured MCP servers per session (bounded by task concurrency and async connection for non-`direct` servers).
- `loadMcpConfig`, `allToolNames`, `emitSessionShutdownEvent` and the `defaultTools` modifier semantics are not root-exported by `@earendil-works/pi-coding-agent` (`package.json` `exports` blocks deep imports), so `src/agent/mcp-config.ts`, `PI_NON_MCP_BUILTIN_TOOLS`, `disposeSession` and `resolveDefaultToolModifiers` mirror them and must be re-verified on every pi SDK upgrade (`docs/reference/pi-sdk-notes.md`).
- Using pi-mcp's validator instead of mirroring it costs one more exact-pinned direct dependency, `@earendil-works/pi-mcp`.
- OAuth sign-ins for remote MCP servers live in `~/.pi/agent/mcp-auth.json`, on a store pi does not export. `pi mcp login` finds a server only in `~/.pi/agent/mcp.json` or a trusted project's `.pi/mcp.json`, so a server declared only in the workspace `mcp.json` must be made known to the CLI before the sign-in.
- Only `builtin:mcp`'s notifications are bridged; a config error is logged twice, once by the loader and once inside pi's report.
- Unclean process crashes (SIGKILL) can still leave stdio child processes behind until cleaned up externally.

## Alternatives Considered

### Mutate `process.env.PI_CODING_AGENT_DIR` to redirect `createMcpExtension()`

- **Description**: Set `PI_CODING_AGENT_DIR={workspace}/.tachikoma/pi` at startup so `createMcpExtension()`'s default `getAgentDir()` reads workspace `mcp.json`, `mcp.log`, and `mcp-auth.json`.
- **Why rejected**: Process-global mutation would break machine-level `~/.pi/agent/auth.json` fallback resolution and leak into child processes spawned by the `bash` tool, interfering with any personal `pi` invocation.

### Mirror `@earendil-works/pi-mcp`'s validator instead of depending on the package

- **Description**: Copy `validateMcpServerConfig`'s roughly 170 lines (server names, OAuth, HTTP and stdio field rules) into `src/agent/mcp-config.ts` next to the mirrored `loadMcpConfig`, keeping the number of direct dependencies unchanged.
- **Why rejected**: Those rules are the public API of a package already in the lockfile at the pinned version, and they move with every MCP protocol revision, so a copy only adds a surface to re-diff on each upgrade — the copy this replaced had already drifted from pi in which of two errors it reported first for one entry. `@earendil-works/pi-ai` and `@earendil-works/pi-agent-core` set the precedent for declaring a pi package Tachikoma imports directly.

### Bind a `uiContext` so pi's notifications have somewhere to go

- **Description**: Pass a logging `uiContext` to `session.bindExtensions(...)` instead of wrapping one factory.
- **Why rejected**: any `uiContext` turns `ctx.hasUI` true for every extension in the session: pi's MCP extension would start a real browser sign-in on `/mcp login`, and a third-party permission extension that asks `ctx.ui.confirm()` only when a UI exists would get a stub's answer.

### Move OAuth state into the workspace agent dir

- **Description**: Build pi's `McpOAuthCredentialStore` on `{workspace}/.tachikoma/pi/mcp-auth.json` — by loading the unexported classes from the installed package, or by copying them — so a sign-in made against the Tachikoma agent dir is read by Tachikoma.
- **Why rejected**: neither class is exported, so this costs either two internal file paths to re-check on every SDK upgrade or about 220 lines of file locking that can drift from the CLI's implementation silently. The machine-level store already matches how `auth.json` is shared, and one documented sign-in procedure covers the rest.

### Adopt `AgentSessionRuntime` for session lifecycle

- **Description**: Replace `AgentManager`'s direct `createAgentSession` management with `createAgentSessionRuntime` to get built-in `session_shutdown` and `settleCredentialWrites()` disposal.
- **Why rejected**: `AgentSessionRuntime` models one interactive slot replaced in-place via `/new`/`/resume`/`/fork`, does not load pi's built-in extensions or fix `createMcpExtension()`'s `getAgentDir()`, and still leaves concurrent forks, background tasks, and headless side runs outside its lifecycle. `disposeSession` plus one `settleCredentialWrites()` call on exit achieves identical teardown with minimal footprint.

### Default omitted `exposure` in `mcp.json` to `"direct"`

- **Description**: Override pi's default `"codemode"` exposure so every configured MCP server declares all of its tools upfront.
- **Why rejected**: Bloats the model prompt for large MCP servers, removes the deferred-loading path, and diverges from stock pi. Activating both `codemode` (`mode: "on"`) and `tool_search` by default makes stock `"codemode"`/`"deferred"` servers immediately reachable from code mode and loadable via `tool_search`, while `"exposure": "direct"` opts individual servers or tools into immediate direct declaration plus code mode.

### Load pi built-ins in delegated subagents (`bindSubagentFactories`)

- **Description**: Include `codemode`, `tool-search`, and `mcp` when `delegate_to_agent` opens a subagent session with `extensionTools`.
- **Why rejected**: Keeps delegated subagents strictly isolated and fast per [ADR-015](ADR-015-subagent-extension-tool-grants.md) (async MCP server startup would not be ready during synchronous `getAllTools()` grant validation). Can be revisited as a dedicated extension to ADR-015 if subagent MCP grants become needed.

---

## Notes

- Related: [ADR-001](ADR-001-agent-sdk.md) (partially superseded — MCP built-in adoption), [ADR-014](ADR-014-session-source-of-truth.md), [ADR-015](ADR-015-subagent-extension-tool-grants.md).
- Verified SDK details and mirrored-internal re-check items live in `docs/reference/pi-sdk-notes.md`.
