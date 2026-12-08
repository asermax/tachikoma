import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CONFIG_DIR_NAME,
  type LoadedMcpConfig,
  type McpExposure,
  type McpServerConfig,
  type McpServerEntry,
} from "@earendil-works/pi-coding-agent";

import type { Logger } from "../log.ts";

/**
 * Workspace-isolated MCP configuration loader.
 *
 * pi's `createMcpExtension()` defaults to reading `mcp.json` from `getAgentDir()` (`~/.pi/agent`),
 * ignoring the session's `agentDir` (`{workspace}/.tachikoma/pi`). pi's internal `loadMcpConfig` is
 * not exported from `@earendil-works/pi-coding-agent` and `package.json` `exports` blocks deep
 * imports, so this module mirrors pi 1.8.0's `mcp.json` parsing, validation, and project-override
 * rules against Tachikoma's `agentDir` and `{cwd}/.pi/mcp.json`.
 *
 * Re-verify validation parity against pi's `dist/extensions/mcp/config.js` and
 * `dist/core/mcp-servers.js` on every pi SDK upgrade (see `docs/reference/pi-sdk-notes.md`).
 */

const SERVER_NAME = /^[A-Za-z0-9_-]+$/;
const STATELESS_PROTOCOL_VERSION = "2026-07-28";
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const MCP_EXPOSURES = new Set<string>(["codemode", "deferred", "direct", "hidden"]);
const MCP_EXPOSURE_ALIASES: Record<string, McpExposure> = {
  "codemode-deferred": "codemode",
};
const OVERRIDE_KEYS = new Set(["enabled", "exposure", "toolExposure"]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isStringRecord = (value: unknown): value is Record<string, string> =>
  isRecord(value) && Object.values(value).every((entry) => typeof entry === "string");

const stripBom = (text: string): string => (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);

const mcpNamespace = (server: string): string => `mcp__${server.replace(/-/g, "_")}`;

const isMcpServerOverride = (entry: Record<string, unknown>): boolean =>
  entry.command === undefined && entry.url === undefined && entry.type === undefined;

const resolveExposureAlias = (value: unknown): unknown =>
  typeof value === "string" ? (MCP_EXPOSURE_ALIASES[value] ?? value) : value;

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

const isLoopbackRedirectUri = (value: string): boolean => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return (
    url.protocol === "http:" &&
    LOOPBACK_HOSTS.has(url.hostname) &&
    url.search === "" &&
    url.hash === ""
  );
};

const isClientMetadataDocumentCallback = (callbackUrl: string | undefined): boolean => {
  if (callbackUrl === undefined) return true;
  const url = new URL(callbackUrl);
  return url.hostname !== "[::1]" && url.pathname === "/callback";
};

const validateBaseFields = (entry: Record<string, unknown>): string | undefined => {
  const { enabled, timeout, description, protocol } = entry;
  if (enabled !== undefined && typeof enabled !== "boolean") {
    return "enabled must be a boolean";
  }
  if (protocol !== undefined && protocol !== "auto" && protocol !== STATELESS_PROTOCOL_VERSION) {
    return `protocol must be "auto" or "${STATELESS_PROTOCOL_VERSION}"`;
  }
  if (description !== undefined && typeof description !== "string") {
    return "description must be a string";
  }
  if (timeout !== undefined && (typeof timeout !== "number" || !(timeout > 0))) {
    return "timeout must be a positive number of seconds";
  }
  return undefined;
};

const validateOAuth = (value: unknown): string | undefined => {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return "oauth must be an object";
  if (value.clientId !== undefined && typeof value.clientId !== "string") {
    return "oauth.clientId must be a string";
  }
  if (value.clientSecret !== undefined && typeof value.clientSecret !== "string") {
    return "oauth.clientSecret must be a string";
  }
  const port = value.callbackPort;
  if (
    port !== undefined &&
    (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535)
  ) {
    return "oauth.callbackPort must be a port number";
  }
  if (value.callbackUrl !== undefined) {
    if (typeof value.callbackUrl !== "string" || !isLoopbackRedirectUri(value.callbackUrl)) {
      return "oauth.callbackUrl must be an http URI on localhost, 127.0.0.1, or [::1] without query or fragment";
    }
    const urlPort = new URL(value.callbackUrl).port;
    if (urlPort && port !== undefined && Number(urlPort) !== port) {
      return "oauth.callbackUrl and oauth.callbackPort name different ports";
    }
  }
  if (value.scope !== undefined && typeof value.scope !== "string") {
    return "oauth.scope must be a string";
  }
  if (
    value.clientName !== undefined &&
    (typeof value.clientName !== "string" || !value.clientName.trim())
  ) {
    return "oauth.clientName must be a non-empty string";
  }
  const registration = value.clientRegistration;
  if (registration !== undefined && registration !== "auto" && registration !== "dcr") {
    if (registration !== "cimd") {
      return 'oauth.clientRegistration must be "auto", "dcr", or "cimd"';
    }
    if (value.clientId !== undefined || value.clientName !== undefined) {
      return 'oauth.clientRegistration "cimd" cannot be combined with oauth.clientId or oauth.clientName';
    }
    const callbackUrl = typeof value.callbackUrl === "string" ? value.callbackUrl : undefined;
    if (!isClientMetadataDocumentCallback(callbackUrl)) {
      return 'oauth.clientRegistration "cimd" requires oauth.callbackUrl on localhost or 127.0.0.1 with path /callback';
    }
  }
  const metadataUrl = value.authServerMetadataUrl;
  if (metadataUrl !== undefined) {
    const url =
      typeof metadataUrl === "string" && URL.canParse(metadataUrl)
        ? new URL(metadataUrl)
        : undefined;
    if (
      url == null ||
      !(url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)))
    ) {
      return "oauth.authServerMetadataUrl must be an https URL, or http on localhost, 127.0.0.1, or [::1]";
    }
  }
  return undefined;
};

const validateExposures = (entry: Record<string, unknown>): string | undefined => {
  const { exposure, toolExposure } = entry;
  const exposures = [...MCP_EXPOSURES].map((value) => `"${value}"`).join(", ");
  if (exposure !== undefined && (typeof exposure !== "string" || !MCP_EXPOSURES.has(exposure))) {
    return `exposure must be one of ${exposures}`;
  }
  if (toolExposure !== undefined) {
    if (!isRecord(toolExposure)) return "toolExposure must map tool names to exposures";
    for (const [tool, value] of Object.entries(toolExposure)) {
      if (typeof value !== "string" || !MCP_EXPOSURES.has(value)) {
        return `toolExposure "${tool}" must be one of ${exposures}`;
      }
    }
  }
  return undefined;
};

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

const validateHttpFields = (entry: Record<string, unknown>, url: string): string | undefined => {
  if (!URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) {
    return "url must be an http or https URL";
  }
  if (entry.headers !== undefined && !isStringRecord(entry.headers)) {
    return "headers must map names to strings";
  }
  return validateOAuth(entry.oauth) ?? validateAuth(entry.auth, url);
};

const validateStdioFields = (entry: Record<string, unknown>): string | undefined => {
  const { args, env, cwd } = entry;
  if (
    args !== undefined &&
    !(Array.isArray(args) && args.every((arg) => typeof arg === "string"))
  ) {
    return "args must be an array of strings";
  }
  if (env !== undefined && !isStringRecord(env)) {
    return "env must map names to strings";
  }
  if (cwd !== undefined && typeof cwd !== "string") {
    return "cwd must be a string";
  }
  return undefined;
};

const validateServerConfig = (name: string, raw: unknown): McpServerConfig | string => {
  if (!SERVER_NAME.test(name)) {
    return `invalid server name "${name}" (use letters, digits, "_" and "-")`;
  }
  if (!isRecord(raw)) {
    return `server "${name}" must be an object`;
  }
  const entry = resolveExposureAliases(raw);
  const baseError = validateBaseFields(entry) ?? validateExposures(entry);
  if (baseError != null) return `server "${name}": ${baseError}`;

  const { type, url, command } = entry;
  if (type === "sse") {
    return `server "${name}": legacy SSE transport is not supported; use the streamable HTTP URL`;
  }
  if (
    typeof url === "string" &&
    (type === undefined || type === "http" || type === "streamable-http")
  ) {
    const httpError = validateHttpFields(entry, url);
    if (httpError != null) return `server "${name}": ${httpError}`;
    return entry as unknown as McpServerConfig;
  }
  if (typeof command === "string" && (type === undefined || type === "stdio")) {
    const stdioError = validateStdioFields(entry);
    if (stdioError != null) return `server "${name}": ${stdioError}`;
    return entry as unknown as McpServerConfig;
  }
  return `server "${name}" needs either "command" (stdio) or "url" (streamable HTTP)`;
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
      const extra = Object.keys(value).filter((key) => !OVERRIDE_KEYS.has(key));
      if (base == null) {
        state.errors.push(
          `${path}: server "${name}" needs "command" or "url", or a global server to override`,
        );
      } else if (extra.length > 0) {
        state.errors.push(
          `${path}: server "${name}": an override can only set ${[...OVERRIDE_KEYS].join(", ")}`,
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
  /** Logger for surfacing parse/validation errors in headless runs. */
  log?: Logger;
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

  if (state.errors.length > 0 && log != null) {
    for (const warning of state.errors) {
      log.warn({ warning }, "invalid mcp.json entry skipped");
    }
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
