import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadWorkspaceMcpConfig } from "../../src/agent/mcp-config.ts";
import { fakeLogger } from "../git/helpers.ts";

let rootDir: string;
let agentDir: string;
let workspaceDir: string;

beforeEach(async () => {
  rootDir = await mkdtemp(join(tmpdir(), "tachi-mcp-config-"));
  agentDir = join(rootDir, "pi-agent-dir");
  workspaceDir = join(rootDir, "workspace");
  await mkdir(agentDir, { recursive: true });
  await mkdir(join(workspaceDir, ".pi"), { recursive: true });
});

afterEach(async () => {
  await rm(rootDir, { recursive: true, force: true });
});

const writeJson = (path: string, data: unknown) =>
  writeFile(path, JSON.stringify(data, null, 2), "utf8");

describe("loadWorkspaceMcpConfig (AC3)", () => {
  it("returns empty servers and zero errors when no mcp.json files exist", () => {
    const log = fakeLogger();
    const result = loadWorkspaceMcpConfig({
      agentDir,
      cwd: workspaceDir,
      projectTrusted: true,
      log,
    });

    expect(result.servers).toEqual([]);
    expect(result.errors).toEqual([]);
    expect(result.projectConfig).toBe(join(workspaceDir, ".pi", "mcp.json"));
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("treats an empty mcpServers object as a clean no-op", async () => {
    await writeJson(join(agentDir, "mcp.json"), { mcpServers: {} });
    const log = fakeLogger();

    const result = loadWorkspaceMcpConfig({
      agentDir,
      cwd: workspaceDir,
      projectTrusted: true,
      log,
    });

    expect(result.servers).toEqual([]);
    expect(result.errors).toEqual([]);
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("loads stdio and HTTP servers from the agent dir (stripping UTF-8 BOM and normalizing exposure aliases)", async () => {
    const content = `﻿${JSON.stringify({
      autoEnableCodemode: false,
      mcpServers: {
        local: {
          command: "node",
          args: ["server.js"],
          env: { FOO: "bar" },
          cwd: ".",
          exposure: "codemode-deferred",
          protocol: "2026-07-28",
          timeout: 30,
          description: "Local stdio server",
        },
        remote: {
          type: "streamable-http",
          url: "https://mcp.example.com/mcp",
          // biome-ignore lint/suspicious/noTemplateCurlyInString: literal pi ${VAR} header syntax
          headers: { Authorization: "Bearer ${TOKEN}" },
          exposure: "direct",
          toolExposure: { "delete_*": "hidden", read_item: "codemode-deferred" },
          auth: { provider: "anthropic" },
        },
      },
    })}`;
    await writeFile(join(agentDir, "mcp.json"), content, "utf8");

    const result = loadWorkspaceMcpConfig({
      agentDir,
      cwd: workspaceDir,
      projectTrusted: true,
    });

    expect(result.errors).toEqual([]);
    expect(result.autoEnableCodemode).toBe(false);
    expect(result.servers).toHaveLength(2);
    expect(result.servers[0]).toMatchObject({
      name: "local",
      scope: "global",
      source: join(agentDir, "mcp.json"),
      config: { command: "node", exposure: "codemode", protocol: "2026-07-28" },
    });
    expect(result.servers[1]).toMatchObject({
      name: "remote",
      scope: "global",
      config: {
        url: "https://mcp.example.com/mcp",
        exposure: "direct",
        toolExposure: { "delete_*": "hidden", read_item: "codemode" },
      },
    });
  });

  it("merges trusted project mcp.json overrides without dropping global credentials or config", async () => {
    await writeJson(join(agentDir, "mcp.json"), {
      autoEnableCodemode: true,
      mcpServers: {
        docs: {
          url: "https://docs.example.com/mcp",
          headers: { Authorization: "Bearer secret" },
          exposure: "codemode",
        },
        fs: { command: "npx", args: ["server-fs"] },
      },
    });
    await writeJson(join(workspaceDir, ".pi", "mcp.json"), {
      autoEnableCodemode: false,
      mcpServers: {
        docs: { exposure: "direct", enabled: true },
        fs: { command: "node", args: ["custom-fs.js"] },
        extra: { command: "uvx", args: ["extra-mcp"] },
      },
    });

    const result = loadWorkspaceMcpConfig({
      agentDir,
      cwd: workspaceDir,
      projectTrusted: true,
    });

    expect(result.errors).toEqual([]);
    expect(result.autoEnableCodemode).toBe(false);
    const byName = new Map(result.servers.map((entry) => [entry.name, entry]));
    expect(byName.get("docs")).toMatchObject({
      scope: "global",
      override: join(workspaceDir, ".pi", "mcp.json"),
      config: {
        url: "https://docs.example.com/mcp",
        headers: { Authorization: "Bearer secret" },
        exposure: "direct",
      },
    });
    expect(byName.get("fs")).toMatchObject({
      scope: "project",
      config: { command: "node", args: ["custom-fs.js"] },
    });
    expect(byName.get("extra")).toMatchObject({ scope: "project" });
  });

  it("skips project mcp.json when projectTrusted is false", async () => {
    await writeJson(join(agentDir, "mcp.json"), {
      mcpServers: { global_only: { command: "node" } },
    });
    await writeJson(join(workspaceDir, ".pi", "mcp.json"), {
      mcpServers: { project_only: { command: "node" } },
    });

    const result = loadWorkspaceMcpConfig({
      agentDir,
      cwd: workspaceDir,
      projectTrusted: false,
    });

    expect(result.projectConfig).toBeUndefined();
    expect(result.servers.map((entry) => entry.name)).toEqual(["global_only"]);
  });

  it("ignores ~/.pi/agent/mcp.json and reads only the configured agentDir", async () => {
    // Pass an explicit isolated agentDir with no mcp.json; even if HOME had one, it is never read.
    const fakeHome = join(rootDir, "fake-home");
    await mkdir(join(fakeHome, ".pi", "agent"), { recursive: true });
    await writeJson(join(fakeHome, ".pi", "agent", "mcp.json"), {
      mcpServers: { personal: { command: "node" } },
    });

    const result = loadWorkspaceMcpConfig({
      agentDir,
      cwd: workspaceDir,
      projectTrusted: true,
    });

    expect(result.servers).toEqual([]);
  });

  it("logs warnings and skips invalid entries without blocking valid servers", async () => {
    await writeJson(join(agentDir, "mcp.json"), {
      mcpServers: {
        good: { command: "node", args: ["ok.js"] },
        "bad name!": { command: "node" },
        legacy_sse: { type: "sse", url: "https://example.com/sse" },
        bad_timeout: { command: "node", timeout: 0 },
        bad_exposure: { command: "node", exposure: "invalid" },
        "my-server": { command: "node" },
        my_server: { command: "node" },
        bad_auth_http: { url: "http://example.com/mcp", auth: { provider: "anthropic" } },
      },
    });
    await writeJson(join(workspaceDir, ".pi", "mcp.json"), {
      mcpServers: {
        project_auth: { url: "https://example.com/mcp", auth: { provider: "anthropic" } },
        orphan_override: { enabled: false },
        good: { enabled: false, timeout: 10 },
      },
    });

    const log = fakeLogger();
    const result = loadWorkspaceMcpConfig({
      agentDir,
      cwd: workspaceDir,
      projectTrusted: true,
      log,
    });

    expect(result.servers.map((entry) => entry.name)).toEqual(["good", "my-server"]);
    expect(result.errors.length).toBeGreaterThanOrEqual(8);
    expect(result.errors.some((e) => e.includes("legacy SSE"))).toBe(true);
    expect(result.errors.some((e) => e.includes('conflicts with "my-server"'))).toBe(true);
    expect(
      result.errors.some((e) => e.includes("auth is only allowed in the global mcp.json")),
    ).toBe(true);
    expect(result.errors.some((e) => e.includes("an override can only set"))).toBe(true);
    expect(vi.mocked(log.warn)).toHaveBeenCalledTimes(result.errors.length);
  });

  it("reports malformed JSON without throwing", async () => {
    await writeFile(join(agentDir, "mcp.json"), "{ not valid json", "utf8");
    const log = fakeLogger();

    const result = loadWorkspaceMcpConfig({
      agentDir,
      cwd: workspaceDir,
      projectTrusted: true,
      log,
    });

    expect(result.servers).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(vi.mocked(log.warn)).toHaveBeenCalledTimes(1);
  });
});
