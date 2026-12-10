# Tachikoma

Tachikoma is a proactive personal assistant built on the [pi agent SDK](https://github.com/earendil-works/pi). It maintains persistent memory across conversations, extracts learnings automatically, handles background tasks during idle time, and is reachable through Telegram or a local REPL.

The core is deliberately thin — config, database, scheduler, channels, session orchestration, and an extension host — and **every feature is an extension**: memory, conversation boundary detection, skills, workflows, scheduled tasks, project tracking, git-versioned workspace, Telegram, detached process supervision, notifications, and external extension loading (out-of-tree extensions on the same contract, installable from git).

## Install

```bash
npm i -g @asermax/tachikoma
tachikoma           # start the agent (REPL channel)
tachikoma -c telegram
```

Releases are published automatically: `just release` bumps the version and tags via commit-and-tag-version, then `git push --follow-tags` triggers the publish workflow. Maintainers must configure an `NPM_TOKEN` repository secret with publish access to the `@asermax` scope.

## Requirements

- Node.js >= 22.19 (the project runs TypeScript sources directly via native type stripping)
- pnpm
- LLM provider credentials: an existing [pi](https://pi.dev) login (`~/.pi/agent/auth.json`) is picked up automatically, or set a provider key like `ANTHROPIC_API_KEY` in the environment

## Quick start

```bash
just install            # pnpm install
just run                # start the agent (REPL channel)
just run -c telegram    # start with the Telegram channel
```

On first run a commented config file is generated at `~/.config/tachikoma/config.toml` and the workspace at `~/tachikoma` is initialized (SOUL.md, USER.md, memory layout, git repo).

## Configuration

TOML at `~/.config/tachikoma/config.toml`. Core sections: `[workspace]`, `[agent]` (optional per-role models as `provider/model-id[:thinkingLevel]` — anything unset defers to pi), `[classification]` (an optional ordered fallback list per classification job — skill selection, topic shift, related-branch match — over the same references, chat models or pi's classifier-type models), `[logging]`, `[channels]`, `[sessions]`, `[scheduler]`. pi-level knobs (default model, thinking budgets, compaction, retry, custom providers, MCP servers) live in pi's own `settings.json`, `models.json`, and `mcp.json` under `{workspace}/.tachikoma/pi/`. Each extension reads its own `[extensions.<name>]` section — see the generated file and the feature specs in `docs/feature-specs/`.

### MCP servers and pi built-in extensions

Tachikoma loads pi's SDK-exported built-in extensions (`codemode`, `tool-search`, and `mcp`) for the main session, reachable forks, and background task sessions, with both `codemode` (`mode: "on"`) and `tool_search` active by default.

Configure MCP servers in either of two workspace-local files (Tachikoma never reads `~/.pi/agent/mcp.json`):

- **`{workspace}/.tachikoma/pi/mcp.json`** — agent-dir MCP config (recommended for personal servers and credentials).
- **`{workspace}/.pi/mcp.json`** — project-level MCP config (overrides same-named entries from the agent-dir file; an entry with only `enabled`, `exposure`, and/or `toolExposure` overrides just those fields).

```json
{
  "$schema": "https://pi.dev/schemas/mcp.schema.json",
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."],
      "description": "Read and search files outside the workspace"
    },
    "docs": {
      "url": "https://example.com/mcp",
      "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" },
      "exposure": "direct",
      "description": "Search and read product documentation"
    }
  }
}
```

- **Transports**: stdio (`command`, `args`, `env`, `cwd`) and streamable HTTP (`url`, `headers`, `oauth`, `auth`). Legacy `sse` is unsupported. Environment variables (`${NAME}`) and command substitutions (`!cmd`) work in `env` and `headers`.
- **Tool exposure (`exposure` / `toolExposure`)**:
  - `"codemode"` (default) and `"deferred"` keep MCP tools out of upfront declarations while making them reachable both from `codemode` scripts and on demand via `tool_search` (which loads matches as directly callable tools without removing them from `codemode`).
  - `"direct"` declares tools immediately to the model **and** keeps them callable from `codemode` scripts.
  - `"hidden"` suppresses tools.
- **OAuth & logs**: For remote servers that require OAuth, run `pi mcp login <server>` once (credentials are read from `~/.pi/agent/mcp-auth.json`, matching machine-level login sharing). MCP server log notifications write to `{workspace}/.tachikoma/pi/mcp.log`.
- **Opting out**: Disable any pi built-in extension in `{workspace}/.tachikoma/pi/settings.json` with `"extensions": ["-builtin:mcp"]` (or `-builtin:codemode`, `-builtin:tool-search`), or exclude tools via `"defaultTools": ["-codemode"]` / `["-tool_search"]`. Third-party pi extensions claiming `/mcp`, `codemode`, or `tool_search` replace the built-in automatically.

## Development

```bash
just check       # lint + typecheck + tests (run before considering anything done)
just test        # vitest
just lint        # biome check
just fmt         # biome check --write
just typecheck   # tsc --noEmit
```

Database migrations: schema lives in `src/db/schema.ts` (aggregating per-extension `schema.ts` modules); generate migrations with `pnpm drizzle-kit generate` — they apply automatically at startup.

## Architecture

```
Channel (telegram/repl extension)
  → Coordinator (core): inbound middleware → session ensure/resume
    → context providers (parallel) → pi AgentSession prompt
    → AgentEvents streamed back to the channel
  → exchange processors (rolling summary, …)
  → on idle close: post-processing phases (memory extraction, git commit, …)
```

- **Extensions** implement features through one contract (`defineExtension`) with app-level hooks (scheduler, db, sessions, channels) and pi-native session hooks (`app.agent.use((pi) => …)`). Start at `docs/design/DES-001-unified-extension-api.md` and `DES-002-extension-authoring.md`.
- **pi SDK ground truth** for this codebase: `docs/reference/pi-sdk-notes.md`.
- **Planning docs**: `docs/planning/VISION.md`, `docs/planning/DELTAS.md`; decisions in `docs/architecture/ADR-*`; feature documentation under `docs/feature-specs/` and `docs/feature-designs/`.

The agent's pi state (sessions, settings) lives isolated under `{workspace}/.tachikoma/pi`, so it never interferes with a personal pi installation; provider credentials are shared from the machine-level pi login when present.
