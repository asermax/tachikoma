import { join } from "node:path";
import {
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  getAgentDir,
  type InlineExtension,
  type McpExtensionOptions,
} from "@earendil-works/pi-coding-agent";

import type { Logger } from "../log.ts";
import {
  type NotificationSink,
  notificationLevel,
  serversNeedingSignIn,
  withNotificationSink,
} from "./extension-notifications.ts";
import { loadWorkspaceMcpConfig } from "./mcp-config.ts";

/**
 * pi's 8 non-MCP built-in tool names (`allToolNames` in pi's `dist/core/tools/index.js`, not
 * root-exported from `@earendil-works/pi-coding-agent`). Used by
 * {@link canToolsAllowlistReachBuiltins} to recognize explicit file/shell-only allowlists (e.g.
 * `FILE_EDIT_TOOLS` on nightly extraction forks) that can never invoke `codemode`, `tool_search`,
 * or any MCP tool. Exported for the offline suite, which fails once pi's registered base tools
 * stop matching (see `docs/reference/pi-sdk-notes.md`).
 */
export const PI_NON_MCP_BUILTIN_TOOLS = new Set([
  "read",
  "bash",
  "powershell",
  "edit",
  "write",
  "grep",
  "find",
  "ls",
]);

/** Tool-list modifier syntax (`+name` / `-name`) accepted by pi's `defaultTools` and `tools`. */
const isToolModifier = (entry: string): boolean => entry.startsWith("+") || entry.startsWith("-");

/** Tools activated by default on sessions that load pi's built-in extensions. */
const DEFAULT_BUILTIN_TOOLS = ["codemode", "tool_search"] as const;

/**
 * Whether an explicit `tools` allowlist on a non-bare session can reach pi's built-in extensions
 * (`codemode`, `tool_search`, or `mcp__*` tools).
 *
 * Returns `true` when `tools` is omitted, uses `+`/`-` modifiers, or includes any entry outside
 * {@link PI_NON_MCP_BUILTIN_TOOLS} (such as `codemode`, `tool_search`, `mcp__docs__*`, `*`, or
 * custom tool names). Returns `false` for `[]` or built-in-only allowlists like `FILE_EDIT_TOOLS`,
 * preventing nightly per-branch extraction forks from spawning unused MCP server subprocesses.
 */
export const canToolsAllowlistReachBuiltins = (tools: readonly string[] | undefined): boolean =>
  tools == null ||
  tools.some((entry) => isToolModifier(entry) || !PI_NON_MCP_BUILTIN_TOOLS.has(entry));

/**
 * Compute `+codemode` / `+tool_search` modifiers to pass as `createAgentSession`'s `tools` option
 * when a session loads pi's built-in extensions and omits an explicit `options.tools`.
 *
 * Respects operator preferences in `settings.json`'s `defaultTools`:
 * - unset → `["+codemode", "+tool_search"]`
 * - modifier-only list (`["+grep"]`, `["-codemode"]`, …) → adds each default tool unless the
 *   operator explicitly excluded it with `-<name>`
 * - explicit plain replacement (any non-modifier entry, or `[]`) → `[]`, letting the operator's
 *   exact list win unchanged
 */
export const resolveDefaultToolModifiers = (configuredDefaultTools: unknown): string[] => {
  if (configuredDefaultTools === undefined) {
    return DEFAULT_BUILTIN_TOOLS.map((name) => `+${name}`);
  }
  // pi does not validate settings.json — mirror SettingsManager.getDefaultTools(), which treats
  // non-arrays as an empty replacement list and ignores non-string entries rather than throwing.
  if (!Array.isArray(configuredDefaultTools)) return [];

  const entries = configuredDefaultTools.filter(
    (entry): entry is string => typeof entry === "string",
  );
  const isModifierOnly = entries.length > 0 && entries.every(isToolModifier);
  if (!isModifierOnly) return [];

  // The last `+name` / `-name` entry for a tool wins, as in pi's `applyToolModifiers`.
  const isExcluded = (name: string): boolean =>
    entries.findLast((entry) => entry === `+${name}` || entry === `-${name}`) === `-${name}`;
  return DEFAULT_BUILTIN_TOOLS.filter((name) => !isExcluded(name)).map((name) => `+${name}`);
};

export interface PiBuiltinSelectionOptions {
  bare?: boolean;
  bindBackgroundFactories?: boolean;
  tools?: string[];
}

export interface PiBuiltinDeps {
  /** Dedicated pi agent dir (`{workspace}/.tachikoma/pi`). */
  piDir: string;
  /** Component logger for `mcp.json` warnings and `builtin:mcp`'s notifications. */
  log: Logger;
  /** Optional MCP extension overrides (e.g. an in-memory transport factory in offline tests). */
  mcpOptions?: Partial<McpExtensionOptions>;
}

/**
 * Whether a session with `options` should load pi's SDK-exported built-in extensions (`codemode`,
 * `tool-search`, `mcp`):
 * - background task sessions (`bindBackgroundFactories: true`) → yes
 * - non-bare sessions (main trunk and forks) whose `tools` allowlist can reach built-ins → yes
 * - built-in-only forks (e.g. `FILE_EDIT_TOOLS`), pure `bare` side runs (`shadowFork`, goal
 *   extraction, commit/resolve), and `bindSubagentFactories` delegated subagents → no
 */
export const shouldLoadPiBuiltins = (options: PiBuiltinSelectionOptions): boolean =>
  options.bindBackgroundFactories === true ||
  (options.bare !== true && canToolsAllowlistReachBuiltins(options.tools));

/**
 * `createAgentSession`'s `tools` option for a session: its explicit allowlist when given, else the
 * `+codemode` / `+tool_search` default modifiers when pi built-ins load, else `undefined` (pi's
 * own `defaultTools` applies). Modifiers keep `allowedToolNames` unset, so operator
 * `settings.json` overrides (`defaultTools` exclusions or plain replacements) win.
 * `configuredDefaultTools` is `settings.json`'s `defaultTools`.
 */
export const resolveSessionTools = (
  options: PiBuiltinSelectionOptions,
  configuredDefaultTools: unknown,
): string[] | undefined => {
  if (options.tools != null) return options.tools;
  const modifiers = shouldLoadPiBuiltins(options)
    ? resolveDefaultToolModifiers(configuredDefaultTools)
    : [];
  return modifiers.length > 0 ? modifiers : undefined;
};

/**
 * Build pi's SDK-exported built-in extensions (`codemode`, `tool-search`, `mcp`) using pi's own
 * CLI `InlineExtension` descriptor shape (`replaceable: true, builtin: true`):
 * - `builtin: true`: registers as `builtin:<name>`, loads ahead of inline factories (so
 *   `builtin:mcp`'s `before_agent_start` populates `<mcp_servers>` before Tachikoma's
 *   `provideContext` freezes the prompt), and honors `-builtin:<name>` in `settings.json`.
 * - `replaceable: true`: yields cleanly when a third-party extension claims `/mcp`, `codemode`,
 *   or `tool_search`.
 *
 * The `mcp` built-in's factory is wrapped so its notifications reach Tachikoma's logger: a
 * session bound without a `uiContext` gives every extension a no-op UI, and a server that needs
 * a sign-in or failed to connect is reported only through it.
 *
 * `llama.cpp` is CLI-only (not exported from `@earendil-works/pi-coding-agent`) and omitted.
 */
export const selectPiBuiltinExtensions = (
  options: PiBuiltinSelectionOptions,
  deps: PiBuiltinDeps,
): InlineExtension[] => {
  if (!shouldLoadPiBuiltins(options)) return [];

  const { piDir, log, mcpOptions } = deps;

  return [
    { name: "codemode", factory: createCodemodeExtension(), replaceable: true, builtin: true },
    { name: "tool-search", factory: createToolSearchExtension(), replaceable: true, builtin: true },
    {
      name: "mcp",
      factory: withNotificationSink(
        createMcpExtension({
          loadConfig: (ctx) =>
            loadWorkspaceMcpConfig({
              agentDir: piDir,
              cwd: ctx.cwd,
              projectTrusted: ctx.isProjectTrusted(),
              log,
            }),
          logPath: join(piDir, "mcp.log"),
          ...mcpOptions,
        }),
        mcpNotificationSink(log),
      ),
      replaceable: true,
      builtin: true,
    },
  ];
};

/**
 * `builtin:mcp`'s notifications, logged as pi raises them: `error` as `error`, `warning` as
 * `warn`, `info` as `info`. A server pi lists as waiting for a sign-in gets one line of its own
 * with what to run, because pi's report ends with "Run /mcp to fix.", which Tachikoma's channels
 * cannot do. OAuth credentials stay on pi's default store, the `mcp-auth.json` of pi's agent dir.
 */
const mcpNotificationSink = (log: Logger): NotificationSink => {
  const notify: NotificationSink = (text, type = "info") => {
    log[notificationLevel(type)](
      { extension: "builtin:mcp", type, text },
      "pi extension notification",
    );
    for (const server of serversNeedingSignIn(text)) {
      log.warn(
        {
          server,
          credentials: join(getAgentDir(), "mcp-auth.json"),
          signIn: `pi mcp login ${server}`,
        },
        "MCP server needs a sign-in Tachikoma cannot run — sign in with pi's CLI using its own agent dir, for a server that CLI can see",
      );
    }
  };
  return notify;
};
