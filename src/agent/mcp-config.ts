import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CONFIG_DIR_NAME,
  type LoadedMcpConfig,
  type McpExposure,
  type McpServerConfig,
  type McpServerEntry,
} from "@earendil-works/pi-coding-agent";
import {
  isMcpServerOverride,
  mcpNamespace,
  validateMcpServerConfig as validateMcpServerFields,
} from "@earendil-works/pi-mcp";

import type { Logger } from "../log.ts";

/**
 * Workspace-isolated MCP configuration loader.
 *
 * pi's `createMcpExtension()` defaults to reading `mcp.json` from `getAgentDir()` (`~/.pi/agent`),
 * ignoring the session's `agentDir` (`{workspace}/.tachikoma/pi`). pi's `loadMcpConfig` and its
 * pi-specific validation layer are not exported from `@earendil-works/pi-coding-agent`
 * (`package.json` `exports` blocks deep imports), so this module mirrors those two files of
 * pi 1.9.0 against Tachikoma's `agentDir` and `{cwd}/.pi/mcp.json`. The shared server-entry
 * validation underneath is pi's own, imported from `@earendil-works/pi-mcp`.
 *
 * Re-verify parity against pi's `dist/extensions/mcp/config.js` and `dist/core/mcp-servers.js`
 * on every pi SDK upgrade (see `docs/reference/pi-sdk-notes.md`).
 */

/** The exposures a server or tool may have, and the older names pi replaces when validating. */
const MCP_EXPOSURES = new Set<string>(["codemode", "deferred", "direct", "hidden"]);
const MCP_EXPOSURE_ALIASES: Record<string, McpExposure> = {
  "codemode-deferred": "codemode",
};
const EXPOSURE_LIST = [...MCP_EXPOSURES].map((value) => `"${value}"`).join(", ");
/** The fields a project entry without `command`, `url`, or `type` may override. */
const OVERRIDE_KEYS = ["enabled", "exposure", "toolExposure"];
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const stripBom = (text: string): string => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);

/** The exposure an alias stands for; other values are returned unchanged. */
const resolveExposureAlias = (value: unknown): unknown =>
  typeof value === "string" ? (MCP_EXPOSURE_ALIASES[value] ?? value) : value;

/** A copy of the server entry with exposure aliases replaced by their current names. */
const resolveExposureAliases = (entry: Record<string, unknown>): Record<string, unknown> => {
  const resolved: Record<string, unknown> = { ...entry };
  if (entry.exposure !== undefined) {
    resolved.exposure = resolveExposureAlias(entry.exposure);
  }
  if (isRecord(entry.toolExposure)) {
    resolved.toolExposure = Object.fromEntries(
      Object.entries(entry.toolExposure).map(([tool, value]) => [
        tool,
        resolveExposureAlias(value),
      ]),
    );
  }
  return resolved;
};

/**
 * Whether pi's Client ID Metadata Documents list a redirect URI for the loopback `callbackUrl`:
 * they list `/callback` on localhost and 127.0.0.1, on any port. Without `callbackUrl`, pi uses
 * such a URI.
 */
const isClientMetadataDocumentCallback = (callbackUrl: string | undefined): boolean => {
  if (callbackUrl === undefined) return true;
  const url = new URL(callbackUrl);
  return url.hostname !== "[::1]" && url.pathname === "/callback";
};

/** Checks `exposure` and `toolExposure` after aliases were resolved. Returns an error message. */
const validateExposures = (entry: Record<string, unknown>): string | undefined => {
  const { exposure, toolExposure } = entry;
  if (exposure !== undefined && (typeof exposure !== "string" || !MCP_EXPOSURES.has(exposure))) {
    return `exposure must be one of ${EXPOSURE_LIST}`;
  }
  if (toolExposure !== undefined) {
    if (!isRecord(toolExposure)) return "toolExposure must map tool names to exposures";
    for (const [tool, value] of Object.entries(toolExposure)) {
      if (typeof value !== "string" || !MCP_EXPOSURES.has(value)) {
        return `toolExposure "${tool}" must be one of ${EXPOSURE_LIST}`;
      }
    }
  }
  return undefined;
};

/** Checks `auth` of an HTTP server, which sends a provider's credential to `url`. */
const validateAuth = (auth: unknown, url: string): string | undefined => {
  if (auth === undefined) return undefined;
  if (!isRecord(auth) || typeof auth.provider !== "string" || auth.provider.length === 0) {
    return "auth.provider must be a provider name";
  }
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" && !LOOPBACK_HOSTS.has(parsed.hostname)) {
    return "auth requires an https URL, or http on localhost, 127.0.0.1, or [::1]";
  }
  return undefined;
};

/**
 * Validate one server entry, mirroring pi's `validateMcpServerConfig`
 * (`dist/core/mcp-servers.js`): pi-mcp's shared field validation, then pi's own exposure and
 * `auth` rules. Returns the validated config, or the error message.
 */
const validateServerConfig = (name: string, raw: unknown): McpServerConfig | string => {
  const result = validateMcpServerFields(name, isRecord(raw) ? resolveExposureAliases(raw) : raw, {
    checkMetadataDocumentCallback: (callbackUrl) =>
      isClientMetadataDocumentCallback(callbackUrl)
        ? undefined
        : 'oauth.clientRegistration "cimd" requires oauth.callbackUrl on localhost or 127.0.0.1 with path /callback',
  });
  if (result.kind === "invalid") return result.error;
  const error =
    validateExposures(result.config) ??
    (result.kind === "http" ? validateAuth(result.config.auth, result.config.url) : undefined);
  return error != null ? `server "${name}": ${error}` : result.config;
};

interface LoadState {
  servers: Map<string, McpServerEntry>;
  autoEnableCodemode?: boolean;
  errors: string[];
}

const readConfigFile = (path: string, scope: "global" | "project", state: LoadState): void => {
  if (!existsSync(path)) return;

  let parsed: unknown;
  try {
    parsed = JSON.parse(stripBom(readFileSync(path, "utf8")));
  } catch (error) {
    state.errors.push(`${path}: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }

  if (!isRecord(parsed) || (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers))) {
    state.errors.push(`${path}: expected an object with an "mcpServers" object`);
    return;
  }

  if (typeof parsed.autoEnableCodemode === "boolean") {
    state.autoEnableCodemode = parsed.autoEnableCodemode;
  } else if (parsed.autoEnableCodemode !== undefined) {
    state.errors.push(`${path}: autoEnableCodemode must be a boolean`);
  }

  for (const [name, value] of Object.entries(parsed.mcpServers ?? {})) {
    if (scope === "project" && isRecord(value) && isMcpServerOverride(value)) {
      const base = state.servers.get(name);
      const extra = Object.keys(value).filter((key) => !OVERRIDE_KEYS.includes(key));
      if (base == null) {
        state.errors.push(
          `${path}: server "${name}" needs "command" or "url", or a global server to override`,
        );
      } else if (extra.length > 0) {
        state.errors.push(
          `${path}: server "${name}": an override can only set ${OVERRIDE_KEYS.join(", ")}`,
        );
      } else {
        const config = validateServerConfig(name, { ...base.config, ...value });
        if (typeof config === "string") {
          state.errors.push(`${path}: ${config}`);
        } else {
          state.servers.set(name, { ...base, config, override: path });
        }
      }
      continue;
    }

    const config = validateServerConfig(name, value);
    if (typeof config === "string") {
      state.errors.push(`${path}: ${config}`);
      continue;
    }

    // Names that differ only in `-` and `_` would share a namespace.
    const clash = [...state.servers.keys()].find(
      (other) => other !== name && mcpNamespace(other) === mcpNamespace(name),
    );
    if (clash != null) {
      state.errors.push(`${path}: server "${name}" conflicts with "${clash}"`);
      continue;
    }

    if (scope === "project" && "url" in config && config.auth != null) {
      state.errors.push(`${path}: server "${name}": auth is only allowed in the global mcp.json`);
      continue;
    }

    state.servers.set(name, { name, config, source: path, scope });
  }
};

export interface LoadWorkspaceMcpConfigOptions {
  /** Dedicated pi agent dir (`{workspace}/.tachikoma/pi`). */
  agentDir: string;
  /** Session working directory (`workspace.root`). */
  cwd: string;
  /** Whether project-level `{cwd}/.pi/mcp.json` may be loaded (from `ctx.isProjectTrusted()`). */
  projectTrusted: boolean;
  /** Receives one warning per unreadable file or skipped entry. */
  log: Logger;
}

/**
 * Load MCP servers from Tachikoma's agent dir (`{agentDir}/mcp.json`) and, when trusted, from the
 * workspace project config (`{cwd}/.pi/mcp.json`). Never reads `~/.pi/agent/mcp.json`.
 */
export const loadWorkspaceMcpConfig = ({
  agentDir,
  cwd,
  projectTrusted,
  log,
}: LoadWorkspaceMcpConfigOptions): LoadedMcpConfig => {
  const state: LoadState = { servers: new Map(), errors: [] };
  readConfigFile(join(agentDir, "mcp.json"), "global", state);

  const projectConfig = projectTrusted ? join(cwd, CONFIG_DIR_NAME, "mcp.json") : undefined;
  if (projectConfig != null) {
    readConfigFile(projectConfig, "project", state);
  }

  for (const warning of state.errors) {
    log.warn({ warning }, "invalid mcp.json entry skipped");
  }

  return {
    servers: [...state.servers.values()],
    ...(state.autoEnableCodemode === undefined
      ? {}
      : { autoEnableCodemode: state.autoEnableCodemode }),
    errors: state.errors,
    ...(projectConfig != null ? { projectConfig } : {}),
  };
};
