# Configuration

Tachikoma is configured by a TOML file, created from a template on first run at
`~/.config/tachikoma/config.toml` (override the directory with `XDG_CONFIG_HOME`). When the
person asks what the assistant can do or how a behavior is tuned, read this file — you can
see every option that shapes what you are. Most changes take effect on the next restart.

## Core options

| Option                                                                                         | Default                                                           | Shapes                                                                                                                                          |
| ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `workspace.path`                                                                               | `~/tachikoma`                                                     | Where your memories, context files, and notes live                                                                                              |
| `agent.main` / `agent.searcher` / `agent.processor` / `agent.classifier`                       | unset                                                             | Model per role, as `provider/model-id[:thinkingLevel]` (unset roles fall back along classifier → processor → main, then to pi's own resolution) |
| `classification.skillSelection` / `classification.topicShift` / `classification.relatedBranch` | unset                                                             | Ordered model list for one classification job; unset or empty, the `classifier` role's model                                                    |
| `channels.default`                                                                             | `telegram`                                                        | Which channel you are spoken to over — Telegram is the only built-in channel, so any other value fails at startup                               |
| `scheduler.timezone`                                                                           | system                                                            | Zone for your date header, scheduling, and commit timestamps                                                                                    |
| `scheduler.nightlyCloseHour`                                                                   | `4`                                                               | Hour the daily conversation is closed out and post-processed                                                                                    |
| `scheduler.commitDebounceMinutes`                                                              | `5`                                                               | Minutes of quiet before workspace (and registered-project) changes are committed and pushed mid-session (`0` = only at close)                   |
| `coordinator.pendingInputTtlMs`                                                                | `120000`                                                          | How long a bare argument-taking command waits for its argument                                                                                  |
| `coordinator.generatingStatuses`                                                               | `["Generating response…", "Thinking…", "Working on a response…"]` | Status lines shown while a response is being generated — one is picked at random per exchange (a single string counts as a one-entry list)      |
| `env`                                                                                          | `{}`                                                              | Environment variables applied app-wide at startup                                                                                               |
| `logging.*`                                                                                    | `info` / `true` / `true` / `daily` / `7`                          | `level`, `pretty`, `toFile`, `rotateFrequency`, `retentionDays` (diagnostics only)                                                              |

`[classification]` gives each of the three per-turn classification jobs an ordered model list:
the first entry handles a call, and when it fails the next entry handles that same call. An
entry has the roles' `provider/model-id[:thinkingLevel]` form and may name a chat model or a pi
classifier-type model (which takes no thinking level). A bare reference counts as a one-entry
list.

## Extension options

Each loaded feature reads its own `[extensions.<name>]` table, validated against that
feature's own schema — an unknown key there is silently ignored, and only some features carry
an `enabled = false` switch. When a capability seems missing or mis-tuned, check the feature's
own guidance (its usage section's reference names the knobs that matter) and this file before
concluding it doesn't exist — and mention the option to the person rather than working around
it.

## Pi configuration and MCP servers

Pi-level state and configuration live under `{workspace}/.tachikoma/pi/` (isolated from the
operator's personal `~/.pi/agent/`, except machine-level credential sharing for
`~/.pi/agent/auth.json` and `~/.pi/agent/mcp-auth.json`):

- **`{workspace}/.tachikoma/pi/settings.json`** (and `{workspace}/.pi/settings.json`) — pi
  settings: default model/thinking, compaction, retries, `packages`, `defaultTools`, and built-in
  extension opt-outs (`"extensions": ["-builtin:mcp"]`, `"-builtin:codemode"`,
  `"-builtin:tool-search"`).
- **`{workspace}/.tachikoma/pi/models.json`** — custom provider/model entries.
- **`{workspace}/.tachikoma/pi/mcp.json`** (agent-dir, recommended for personal servers) and
  **`{workspace}/.pi/mcp.json`** (project-level overrides) — MCP server definitions under
  `"mcpServers"`, supporting stdio (`command`, `args`, `env`, `cwd`) and streamable HTTP (`url`,
  `headers`, `oauth`, `auth`; legacy `sse` is unsupported). Add
  `"$schema": "https://pi.dev/schemas/mcp.schema.json"` for validation.
  - Default `"exposure"` (`"codemode"`) and `"deferred"` make server tools reachable both from
    `codemode` scripts and on demand via `tool_search` (which loads matches into directly callable
    tools without removing them from `codemode`).
  - `"exposure": "direct"` declares tools immediately **and** keeps them callable from `codemode`
    scripts; `"hidden"` suppresses them; `"toolExposure"` overrides individual tools or globs.
  - An OAuth server's sign-in lives in the main pi folder (`~/.pi/agent/mcp-auth.json`), not under
    `.tachikoma/pi/`. pi's CLI writes it there only when run with its own agent dir, and only for a
    server it can see — `~/.pi/agent/mcp.json` or a trusted project's `.pi/mcp.json`, never
    `.tachikoma/pi/mcp.json`. Add the server under the same name and URL (`pi mcp add <server>
    --url <url>`), then run `pi mcp login <server>`. A sign-in made with
    `PI_CODING_AGENT_DIR={workspace}/.tachikoma/pi` lands where no session reads it.
  - A server that cannot connect or needs a sign-in is reported in the log once per session with
    its name and the reason; a missing sign-in is picked up on the next turn once it is stored.
  - Server log messages write to `{workspace}/.tachikoma/pi/mcp.log`.
  - Changes to `{workspace}/.tachikoma/pi/mcp.json`, `{workspace}/.pi/mcp.json`, or pi settings
    take effect on the next session open / restart.
