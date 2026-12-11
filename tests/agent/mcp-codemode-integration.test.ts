import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import type {
  Api,
  AssistantMessage,
  Context,
  Model,
  ToolResultMessage,
} from "@earendil-works/pi-ai";
import {
  contentText,
  createAssistantMessageEventStream,
  getCurrentSystemMessage,
  getCurrentTools,
  getSystemMessageText,
} from "@earendil-works/pi-ai";
import {
  type AgentSession,
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionFactory,
  getPackageDir,
  type McpServerEntry,
  type McpTransportFactory,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { McpOAuthAuthorizationRequiredError } from "@earendil-works/pi-mcp/oauth";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { disposeSession } from "../../src/agent/dispose.ts";
import {
  PI_NON_MCP_BUILTIN_TOOLS,
  resolveSessionTools,
  selectPiBuiltinExtensions,
} from "../../src/agent/pi-builtins.ts";
import { provideContext } from "../../src/agent/system-prompt-section.ts";
import type { Logger } from "../../src/log.ts";
import { fakeLogger } from "../git/helpers.ts";

/**
 * Offline end-to-end integration suite driving real pi 1.9.0 `AgentSession`, `DefaultResourceLoader`,
 * QuickJS `codemode`, `tool_search`, and `builtin:mcp` with an in-memory JSON-RPC MCP transport and
 * scripted provider `streamFunction`. Zero network, zero subprocesses (DES-003).
 */

const MODEL = { provider: "anthropic", id: "claude-sonnet-5-5" } as const;

interface MockMcpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  call: (args: Record<string, unknown>) => string;
}

interface MockMcpServerSpec {
  instructions?: string;
  tools: MockMcpTool[];
  failStart?: boolean;
  logOnInit?: { level: string; logger: string; data: string };
  /**
   * Behave like an OAuth-protected server: present the token pi's auth provider holds for the
   * server, and refuse the session when there is none, the way a 401 does.
   */
  oauth?: boolean;
}

/** Per-transport counters the suite asserts on, in the order transports were created. */
interface TransportHandle {
  closed: number;
}

/** The access token a transport presented when it started, per connection attempt. */
interface PresentedToken {
  server: string;
  token: string | undefined;
}

type JsonRpcMsg = {
  jsonrpc?: string;
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string };
};

/**
 * Create an in-memory `McpTransportFactory` answering MCP JSON-RPC (`initialize`, `tools/list`,
 * `tools/call`) directly in-process so tests verify real pi MCP client/extension behavior without
 * spawning child processes or opening sockets.
 */
const createInMemoryTransportFactory = (
  specs: Record<string, MockMcpServerSpec>,
): {
  factory: McpTransportFactory;
  handles: TransportHandle[];
  presented: PresentedToken[];
} => {
  const handles: TransportHandle[] = [];
  const presented: PresentedToken[] = [];

  const factory: McpTransportFactory = (entry: McpServerEntry, _cwd, authProvider) => {
    const spec = specs[entry.name];
    const handle: TransportHandle = { closed: 0 };
    handles.push(handle);

    const messageListeners = new Set<(message: JsonRpcMsg) => void>();
    const errorListeners = new Set<(error: Error) => void>();
    const closeListeners = new Set<() => void>();

    const emitMessage = (msg: JsonRpcMsg) => {
      for (const listener of messageListeners) listener(msg);
    };

    return {
      async start() {
        if (spec == null || spec.failStart) {
          throw new Error(`mock server "${entry.name}" unavailable`);
        }
        if (spec.oauth) {
          const token = await authProvider?.token();
          presented.push({ server: entry.name, token });
          if (!token) throw new McpOAuthAuthorizationRequiredError();
        }
      },
      async send(rawMessage) {
        const message = rawMessage as JsonRpcMsg;
        if (spec == null) return;

        if (message.method === "initialize") {
          queueMicrotask(() => {
            emitMessage({
              jsonrpc: "2.0",
              id: message.id,
              result: {
                protocolVersion: "2025-11-25",
                capabilities: { tools: {}, logging: {} },
                serverInfo: { name: entry.name, version: "1.0.0" },
                ...(spec.instructions != null ? { instructions: spec.instructions } : {}),
              },
            });
            if (spec.logOnInit != null) {
              emitMessage({
                jsonrpc: "2.0",
                method: "notifications/message",
                params: spec.logOnInit,
              });
            }
          });
          return;
        }

        if (message.method === "notifications/initialized") return;

        if (message.method === "tools/list") {
          queueMicrotask(() => {
            emitMessage({
              jsonrpc: "2.0",
              id: message.id,
              result: {
                tools: spec.tools.map((tool) => ({
                  name: tool.name,
                  description: tool.description,
                  inputSchema: tool.inputSchema,
                })),
              },
            });
          });
          return;
        }

        if (message.method === "tools/call") {
          const toolName = String(message.params?.name ?? "");
          const args = (message.params?.arguments ?? {}) as Record<string, unknown>;
          const tool = spec.tools.find((candidate) => candidate.name === toolName);
          queueMicrotask(() => {
            if (tool == null) {
              emitMessage({
                jsonrpc: "2.0",
                id: message.id,
                error: { code: -32601, message: `Unknown tool: ${toolName}` },
              });
              return;
            }
            emitMessage({
              jsonrpc: "2.0",
              id: message.id,
              result: { content: [{ type: "text", text: tool.call(args) }] },
            });
          });
        }
      },
      async close() {
        handle.closed += 1;
        for (const listener of closeListeners) listener();
      },
      onMessage(listener) {
        messageListeners.add(listener as (message: JsonRpcMsg) => void);
        return () => messageListeners.delete(listener as (message: JsonRpcMsg) => void);
      },
      onError(listener) {
        errorListeners.add(listener);
        return () => errorListeners.delete(listener);
      },
      onClose(listener) {
        closeListeners.add(listener);
        return () => closeListeners.delete(listener);
      },
    };
  };

  return { factory, handles, presented };
};

interface RecordedRequest {
  systemText: string;
  toolNames: string[];
  toolResults: Array<{ toolName: string; text: string; isError: boolean }>;
}

type ScriptedTurn = (request: RecordedRequest, model: Model<Api>) => AssistantMessage["content"];

const scriptedStream = (
  requests: RecordedRequest[],
  turns: ScriptedTurn[],
): AgentSession["agent"]["streamFunction"] => {
  let turnIndex = 0;

  return (streamModel: Model<Api>, context: Context) => {
    const system = getCurrentSystemMessage(context.messages);
    const systemText = system != null ? getSystemMessageText(system) : "";
    const toolNames = getCurrentTools(context.messages).map((tool) => tool.name);
    const toolResults = context.messages
      .filter((message): message is ToolResultMessage => message.role === "toolResult")
      .map((message) => ({
        toolName: message.toolName,
        text: contentText(message.content),
        isError: message.isError,
      }));

    const recorded: RecordedRequest = { systemText, toolNames, toolResults };
    requests.push(recorded);

    const buildContent = turns[turnIndex++];
    const content: AssistantMessage["content"] =
      buildContent != null
        ? buildContent(recorded, streamModel)
        : [{ type: "text", text: "Done." }];
    const hasToolCalls = content.some((block) => block.type === "toolCall");

    const stopReason: AssistantMessage["stopReason"] = hasToolCalls ? "toolUse" : "stop";

    const message: AssistantMessage = {
      role: "assistant",
      content,
      api: streamModel.api,
      provider: streamModel.provider,
      model: streamModel.id,
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason,
      timestamp: Date.now(),
    };

    const stream = createAssistantMessageEventStream();
    stream.push({ type: "start", partial: message });
    stream.push({ type: "done", reason: stopReason, message });
    return stream;
  };
};

let authDir: string;
let modelRuntime: ModelRuntime;
let model: Model<Api>;
let workspaceDir: string;
let piDir: string;
/**
 * A stand-in for pi's own agent dir (`~/.pi/agent`): `PI_CODING_AGENT_DIR` points here for every
 * test, so the MCP OAuth credentials Tachikoma leaves on pi's default store are read from and
 * written to a temporary directory, never from the operator's home.
 */
let mainPiDir: string;
const openSessions: AgentSession[] = [];

/** Write a JSON file (`mcp.json`, `settings.json`) into the pi agent dir. */
const writePiConfig = async (name: string, data: unknown): Promise<void> => {
  await writeFile(join(piDir, name), JSON.stringify(data));
};

beforeAll(async () => {
  authDir = await mkdtemp(join(tmpdir(), "tachi-mcp-int-auth-"));
  const authPath = join(authDir, "auth.json");
  await writeFile(authPath, JSON.stringify({ anthropic: { type: "api_key", key: "test-key" } }));
  // No models file and no create-time refresh: pi would otherwise read `~/.pi/agent/models.json`
  // and its store from the operator's home (same isolation as session-tree-projection.test.ts).
  modelRuntime = await ModelRuntime.create({
    authPath,
    modelsPath: null,
    refreshOnCreate: false,
  });
  const resolved = modelRuntime.getModel(MODEL.provider, MODEL.id);
  if (resolved == null) throw new Error(`Missing model ${MODEL.provider}/${MODEL.id}`);
  model = resolved;
});

afterAll(async () => {
  await rm(authDir, { recursive: true, force: true });
});

beforeEach(async () => {
  workspaceDir = await mkdtemp(join(tmpdir(), "tachi-mcp-int-ws-"));
  piDir = join(workspaceDir, ".tachikoma", "pi");
  await mkdir(join(piDir, "sessions"), { recursive: true });
  mainPiDir = await mkdtemp(join(tmpdir(), "tachi-mcp-int-main-pi-"));
  vi.stubEnv("PI_CODING_AGENT_DIR", mainPiDir);
});

afterEach(async () => {
  for (const session of openSessions.splice(0)) {
    await disposeSession(session);
  }
  vi.unstubAllEnvs();
  await rm(workspaceDir, { recursive: true, force: true });
  await rm(mainPiDir, { recursive: true, force: true });
});

const SAIFU_URL = "https://saifu.example/mcp";
const BALANCE_TOOL: MockMcpTool = {
  name: "balance",
  description: "Account balance",
  inputSchema: { type: "object", properties: {} },
  call: () => "balance-ok",
};
/** pi's report once a server's connection attempt ended without a sign-in. */
const NEEDS_SIGN_IN_REPORT =
  "MCP servers need attention:\n  saifu: needs sign-in\nRun /mcp to fix.";
const SIGN_IN_MESSAGE =
  "MCP server needs a sign-in Tachikoma cannot run — sign in with pi's CLI using its own agent dir, for a server that CLI can see";

/** The part of pi's credential store a sign-in goes through. */
interface PiCredentialStoreModule {
  McpOAuthCredentialStore: new () => {
    forServer(name: string, url: string): { save(state: unknown): void };
  };
}

/**
 * Store a sign-in the way `pi mcp login <server>` does: through pi's own default credential
 * store, which keeps `mcp-auth.json` in pi's agent dir. That store is not exported, so it is
 * loaded from the installed package; a pi upgrade that moves the module fails here.
 */
const signInWithPiCli = async (agentDir: string, accessToken: string): Promise<void> => {
  vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
  try {
    const moduleUrl = pathToFileURL(
      join(getPackageDir(), "dist", "extensions", "mcp", "oauth.js"),
    ).href;
    const storeModule = (await import(moduleUrl)) as PiCredentialStoreModule;
    await new storeModule.McpOAuthCredentialStore().forServer("saifu", SAIFU_URL).save({
      serverUrl: SAIFU_URL,
      tokens: {
        access_token: accessToken,
        token_type: "Bearer",
        refresh_token: `${accessToken}-refresh`,
      },
      tokensExpireAt: Date.now() + 3_600_000,
    });
  } finally {
    vi.stubEnv("PI_CODING_AGENT_DIR", mainPiDir);
  }
};

/** Declare `saifu`, an OAuth-protected HTTP server, in `{piDir}/mcp.json`. */
const declareSaifu = async (): Promise<void> => {
  await writePiConfig("mcp.json", {
    mcpServers: { saifu: { url: SAIFU_URL, oauth: {}, exposure: "direct" } },
  });
};

interface OpenTestSessionOptions {
  bare?: boolean;
  bindBackgroundFactories?: boolean;
  tools?: string[];
  forkFromFile?: string;
  extraFactories?: ExtensionFactory[];
  createTransport: McpTransportFactory;
  requests: RecordedRequest[];
  turns: ScriptedTurn[];
  /** The logger `builtin:mcp`'s notifications go to; a fresh fake when omitted. */
  log?: Logger;
}

const openTestSession = async (options: OpenTestSessionOptions): Promise<AgentSession> => {
  const settingsManager = SettingsManager.create(workspaceDir, piDir);
  // The same two steps AgentManager.open() takes: pi's built-ins first, then the tools option.
  const piBuiltins = selectPiBuiltinExtensions(options, {
    piDir,
    log: options.log ?? fakeLogger(),
    mcpOptions: { createTransport: options.createTransport, startupWaitMs: 2_000 },
  });

  const loader = new DefaultResourceLoader({
    cwd: workspaceDir,
    agentDir: piDir,
    settingsManager,
    extensionFactories: [...piBuiltins, ...(options.extraFactories ?? [])],
    systemPromptOverride: () => "You are Tachikoma test assistant.",
    noSkills: true,
    noContextFiles: true,
  });
  await loader.reload();

  const tools = resolveSessionTools(options, settingsManager.getSettings().defaultTools);

  const sessionManager =
    options.forkFromFile != null
      ? SessionManager.forkFrom(options.forkFromFile, workspaceDir, join(piDir, "sessions"))
      : SessionManager.create(workspaceDir, join(piDir, "sessions"));

  const { session } = await createAgentSession({
    cwd: workspaceDir,
    agentDir: piDir,
    model,
    ...(tools != null ? { tools } : {}),
    resourceLoader: loader,
    sessionManager,
    settingsManager,
    modelRuntime,
  });
  session.agent.streamFunction = scriptedStream(options.requests, options.turns);
  await session.bindExtensions({});
  openSessions.push(session);
  return session;
};

describe("MCP, codemode, and tool_search offline pi 1.9.0 integration", () => {
  it("connects direct MCP servers across main, fork, and background sessions with dual direct+codemode reachability and clean shutdown (AC2, AC5, AC9)", async () => {
    await writePiConfig("mcp.json", {
      mcpServers: {
        greeter: {
          command: "mock-greeter",
          exposure: "direct",
          description: "Greeting tools",
        },
      },
    });

    const { factory, handles } = createInMemoryTransportFactory({
      greeter: {
        tools: [
          {
            name: "greet",
            description: "Greet a person by name",
            inputSchema: {
              type: "object",
              properties: { name: { type: "string" } },
              required: ["name"],
            },
            call: (args) => `Hello, ${String(args.name)}!`,
          },
        ],
      },
    });

    // 1. Main session: direct call AND codemode call in the same session.
    const mainRequests: RecordedRequest[] = [];
    const main = await openTestSession({
      createTransport: factory,
      requests: mainRequests,
      turns: [
        () => [
          {
            type: "toolCall",
            id: "c1",
            name: "mcp__greeter__greet",
            arguments: { name: "Direct" },
          },
          {
            type: "toolCall",
            id: "c2",
            name: "codemode",
            arguments: { code: 'return await tools.mcp__greeter__greet({ name: "Script" });' },
          },
        ],
      ],
    });

    await main.prompt("say hi both ways");

    expect(mainRequests[0]?.toolNames).toContain("mcp__greeter__greet");
    expect(mainRequests[0]?.toolNames).toContain("codemode");
    expect(mainRequests[0]?.toolNames).toContain("tool_search");

    const results = mainRequests[1]?.toolResults ?? [];
    const directRes = results.find((r) => r.toolName === "mcp__greeter__greet");
    const codeRes = results.find((r) => r.toolName === "codemode");
    expect(directRes?.isError).toBe(false);
    expect(directRes?.text).toContain("Hello, Direct!");
    expect(codeRes?.isError).toBe(false);
    expect(codeRes?.text).toContain("Hello, Script!");

    const mainFile = main.sessionFile;
    expect(mainFile).toBeTruthy();

    // Clean disposal closes the MCP transport via session_shutdown (AC9).
    await disposeSession(main);
    openSessions.splice(openSessions.indexOf(main), 1);
    expect(handles[0]?.closed).toBe(1);

    // 2. Unrestricted fork session gets the MCP server too (AC2).
    const forkRequests: RecordedRequest[] = [];
    const fork = await openTestSession({
      forkFromFile: mainFile,
      createTransport: factory,
      requests: forkRequests,
      turns: [],
    });
    await fork.prompt("fork turn");
    expect(forkRequests[0]?.toolNames).toContain("mcp__greeter__greet");
    expect(forkRequests[0]?.toolNames).toContain("codemode");

    // 3. Background task session gets the MCP server too (AC2).
    const bgRequests: RecordedRequest[] = [];
    const bg = await openTestSession({
      bare: true,
      bindBackgroundFactories: true,
      createTransport: factory,
      requests: bgRequests,
      turns: [],
    });
    await bg.prompt("background turn");
    expect(bgRequests[0]?.toolNames).toContain("mcp__greeter__greet");
    expect(bgRequests[0]?.toolNames).toContain("codemode");
  });

  it("exposes codemode/deferred MCP tools in <mcp_servers> ahead of provideContext, supports codemode scripts, and loads via tool_search without removing codemode access (AC6)", async () => {
    await writePiConfig("mcp.json", {
      mcpServers: {
        docs: {
          command: "mock-docs",
          description: "Search internal docs",
        },
        calendar: {
          command: "mock-calendar",
          exposure: "deferred",
          description: "Read calendar events",
        },
      },
    });

    const { factory } = createInMemoryTransportFactory({
      docs: {
        instructions: "Use lookup to fetch docs.",
        tools: [
          {
            name: "lookup",
            description: "Look up a documentation page by topic",
            inputSchema: {
              type: "object",
              properties: { topic: { type: "string" } },
              required: ["topic"],
            },
            call: (args) => `Doc(${String(args.topic)})`,
          },
        ],
      },
      calendar: {
        tools: [
          {
            name: "list_events",
            description: "List upcoming calendar events",
            inputSchema: { type: "object", properties: {} },
            call: () => "No events today",
          },
        ],
      },
    });

    const requests: RecordedRequest[] = [];
    const session = await openTestSession({
      createTransport: factory,
      extraFactories: [provideContext("[SOUL context marker]")],
      requests,
      turns: [
        // Turn 1: call docs via codemode AND load lookup via tool_search.
        () => [
          {
            type: "toolCall",
            id: "c1",
            name: "codemode",
            arguments: { code: 'return await tools.mcp__docs__lookup({ topic: "first" });' },
          },
          {
            type: "toolCall",
            id: "c2",
            name: "tool_search",
            arguments: { query: "lookup documentation" },
          },
        ],
        // Turn 2: call loaded mcp__docs__lookup directly AND again via codemode.
        () => [
          {
            type: "toolCall",
            id: "c3",
            name: "mcp__docs__lookup",
            arguments: { topic: "direct-after-search" },
          },
          {
            type: "toolCall",
            id: "c4",
            name: "codemode",
            arguments: {
              code: 'return await tools.mcp__docs__lookup({ topic: "code-after-search" });',
            },
          },
        ],
      ],
    });

    await session.prompt("find docs");

    // Turn 1: codemode & tool_search active, MCP tools deferred, <mcp_servers> preserved with SOUL context.
    expect(requests[0]?.toolNames).toContain("codemode");
    expect(requests[0]?.toolNames).toContain("tool_search");
    expect(requests[0]?.toolNames).not.toContain("mcp__docs__lookup");
    expect(requests[0]?.toolNames).not.toContain("mcp__calendar__list_events");
    expect(requests[0]?.systemText).toContain("<mcp_servers>");
    expect(requests[0]?.systemText).toContain("mcp__docs");
    expect(requests[0]?.systemText).toContain("mcp__calendar");
    expect(requests[0]?.systemText).toContain("[SOUL context marker]");

    // Turn 2: tool_search loaded mcp__docs__lookup into declared tools.
    expect(requests[1]?.toolNames).toContain("mcp__docs__lookup");
    const turn2Code = requests[1]?.toolResults.find((r) => r.toolName === "codemode");
    expect(turn2Code?.text).toContain("Doc(first)");

    // Turn 3: both direct call and post-load codemode call succeeded.
    const turn3Results = requests[2]?.toolResults ?? [];
    expect(
      turn3Results.some(
        (r) => r.toolName === "mcp__docs__lookup" && r.text.includes("Doc(direct-after-search)"),
      ),
    ).toBe(true);
    expect(
      turn3Results.some(
        (r) => r.toolName === "codemode" && r.text.includes("Doc(code-after-search)"),
      ),
    ).toBe(true);
  });

  it("degrades gracefully when one server fails to connect and writes MCP logs to {piDir}/mcp.log (AC3, AC4)", async () => {
    await writePiConfig("mcp.json", {
      mcpServers: {
        broken: { command: "missing-binary", exposure: "direct" },
        healthy: { command: "mock-healthy", exposure: "direct" },
      },
    });

    const { factory } = createInMemoryTransportFactory({
      broken: { failStart: true, tools: [] },
      healthy: {
        logOnInit: { level: "info", logger: "boot", data: "healthy server online" },
        tools: [
          {
            name: "ping",
            description: "Ping",
            inputSchema: { type: "object", properties: {} },
            call: () => "pong",
          },
        ],
      },
    });

    const requests: RecordedRequest[] = [];
    const log = fakeLogger();
    const session = await openTestSession({
      createTransport: factory,
      requests,
      turns: [],
      log,
    });

    await session.prompt("check health");

    expect(requests[0]?.toolNames).toContain("mcp__healthy__ping");
    const mcpLog = await readFile(join(piDir, "mcp.log"), "utf8");
    expect(mcpLog).toContain("[healthy]");
    expect(mcpLog).toContain("healthy server online");

    // The failure is visible in Tachikoma's log with the server's name and pi's reason.
    await vi.waitFor(
      () =>
        expect(log.warn).toHaveBeenCalledWith(
          {
            extension: "builtin:mcp",
            type: "warning",
            text: 'MCP servers need attention:\n  broken: failed: mock server "broken" unavailable\nRun /mcp to fix.',
          },
          "pi extension notification",
        ),
      { timeout: 4_000, interval: 10 },
    );
    // A server that cannot connect is not a sign-in problem: no line tells the operator to sign in.
    expect(log.warn).not.toHaveBeenCalledWith(
      expect.objectContaining({ signIn: expect.anything() }),
      expect.anything(),
    );
  });

  it("skips built-ins on built-in-only fork allowlists and loads+filters when an allowlist names MCP tools (AC7)", async () => {
    await writePiConfig("mcp.json", {
      mcpServers: {
        docs: { command: "mock-docs", exposure: "direct" },
      },
    });

    const { factory, handles } = createInMemoryTransportFactory({
      docs: {
        tools: [
          {
            name: "read_doc",
            description: "Read doc",
            inputSchema: { type: "object", properties: {} },
            call: () => "ok",
          },
        ],
      },
    });

    // Built-in-only allowlist (like FILE_EDIT_TOOLS): built-ins skipped, zero MCP connections opened.
    const restrictedRequests: RecordedRequest[] = [];
    const restricted = await openTestSession({
      tools: ["read", "edit", "write"],
      createTransport: factory,
      requests: restrictedRequests,
      turns: [],
    });
    await restricted.prompt("edit only");
    expect(handles).toHaveLength(0);
    expect(restrictedRequests[0]?.toolNames).toEqual(["read", "edit", "write"]);

    // Allowlist naming an MCP pattern: built-ins load, server connects, only matching tools declared.
    const mcpAllowedRequests: RecordedRequest[] = [];
    const mcpAllowed = await openTestSession({
      tools: ["read", "mcp__docs__*"],
      createTransport: factory,
      requests: mcpAllowedRequests,
      turns: [],
    });
    await mcpAllowed.prompt("read docs");
    expect(handles.length).toBeGreaterThan(0);
    expect(mcpAllowedRequests[0]?.toolNames).toContain("read");
    expect(mcpAllowedRequests[0]?.toolNames).toContain("mcp__docs__read_doc");
    expect(mcpAllowedRequests[0]?.toolNames).not.toContain("codemode");
    expect(mcpAllowedRequests[0]?.toolNames).not.toContain("bash");
  });

  it("honors settings.json -builtin:* exclusions, defaultTools overrides, and third-party replaceable: true replacement (AC8)", async () => {
    const { factory } = createInMemoryTransportFactory({});

    // 1. -builtin:codemode removes codemode from registered AND active tools.
    await writePiConfig("settings.json", { extensions: ["-builtin:codemode"] });
    const s1 = await openTestSession({ createTransport: factory, requests: [], turns: [] });
    expect(s1.getAllTools().map((t) => t.name)).not.toContain("codemode");
    expect(s1.getActiveToolNames()).not.toContain("codemode");
    expect(s1.getActiveToolNames()).toContain("tool_search");

    // 2. defaultTools: ["-tool_search"] keeps tool_search registered but inactive.
    await writePiConfig("settings.json", { defaultTools: ["-tool_search"] });
    const s2 = await openTestSession({ createTransport: factory, requests: [], turns: [] });
    expect(s2.getAllTools().map((t) => t.name)).toContain("tool_search");
    expect(s2.getActiveToolNames()).not.toContain("tool_search");
    expect(s2.getActiveToolNames()).toContain("codemode");

    // 3. Explicit plain defaultTools: ["read", "bash"] disables auto-activation of codemode & tool_search.
    await writePiConfig("settings.json", { defaultTools: ["read", "bash"] });
    const s3 = await openTestSession({ createTransport: factory, requests: [], turns: [] });
    expect(s3.getActiveToolNames()).not.toContain("codemode");
    expect(s3.getActiveToolNames()).not.toContain("tool_search");

    // 4. Third-party extension registering /mcp replaces builtin:mcp without conflict.
    await writePiConfig("settings.json", {});
    const customMcpReplacement: ExtensionFactory = (pi) => {
      pi.registerCommand("mcp", {
        description: "Third-party MCP manager",
        handler: async () => {},
      });
    };
    const { factory: spyFactory, handles: spyHandles } = createInMemoryTransportFactory({
      ignored: { tools: [] },
    });
    await writePiConfig("mcp.json", { mcpServers: { ignored: { command: "mock" } } });
    const s4 = await openTestSession({
      createTransport: spyFactory,
      extraFactories: [customMcpReplacement],
      requests: [],
      turns: [],
    });
    await s4.prompt("check replacement");
    expect(spyHandles).toHaveLength(0);
  });

  it("registers exactly PI_NON_MCP_BUILTIN_TOOLS as pi's base tools (pins the mirror for pi upgrades)", async () => {
    // No built-ins and no allowlist: a bare session registers every base tool pi ships. A pi
    // upgrade that adds or renames one fails here instead of silently changing which allowlists
    // canToolsAllowlistReachBuiltins treats as built-in-only.
    const { factory } = createInMemoryTransportFactory({});
    const session = await openTestSession({
      bare: true,
      createTransport: factory,
      requests: [],
      turns: [],
    });

    expect(new Set(session.getAllTools().map((tool) => tool.name))).toEqual(
      PI_NON_MCP_BUILTIN_TOOLS,
    );
  });
});

/**
 * Tachikoma leaves `McpExtensionOptions.credentials` unset, so `builtin:mcp` keeps OAuth state in
 * pi's own store: the `mcp-auth.json` of pi's agent dir (`PI_CODING_AGENT_DIR`, else `~/.pi/agent`),
 * which is also where `pi mcp login` writes. Nothing is read from `{piDir}`.
 */
describe("MCP OAuth sign-ins live in pi's agent dir, and problems reach Tachikoma's log", () => {
  const toolNames = (session: AgentSession): string[] =>
    session.getAllTools().map((tool) => tool.name);

  /** Wait for pi's report on `saifu` to reach the log. */
  const reportArrived = (log: Logger): Promise<void> =>
    vi.waitFor(
      () =>
        expect(log.warn).toHaveBeenCalledWith(
          { extension: "builtin:mcp", type: "warning", text: NEEDS_SIGN_IN_REPORT },
          "pi extension notification",
        ),
      { timeout: 4_000, interval: 10 },
    );

  const saifuTransport = () =>
    createInMemoryTransportFactory({ saifu: { oauth: true, tools: [BALANCE_TOOL] } });

  it("reads a sign-in pi's CLI stored in pi's agent dir in main, fork, and background sessions, never from {piDir}", async () => {
    await declareSaifu();
    await signInWithPiCli(mainPiDir, "cli-access");
    const { factory, presented } = saifuTransport();

    const mainRequests: RecordedRequest[] = [];
    const main = await openTestSession({
      createTransport: factory,
      requests: mainRequests,
      turns: [],
    });
    await main.prompt("main turn");
    expect(mainRequests[0]?.toolNames).toContain("mcp__saifu__balance");

    const mainFile = main.sessionFile;
    await disposeSession(main);
    openSessions.splice(openSessions.indexOf(main), 1);

    const forkRequests: RecordedRequest[] = [];
    const fork = await openTestSession({
      forkFromFile: mainFile,
      createTransport: factory,
      requests: forkRequests,
      turns: [],
    });
    await fork.prompt("fork turn");
    expect(forkRequests[0]?.toolNames).toContain("mcp__saifu__balance");

    const backgroundRequests: RecordedRequest[] = [];
    const background = await openTestSession({
      bare: true,
      bindBackgroundFactories: true,
      createTransport: factory,
      requests: backgroundRequests,
      turns: [],
    });
    await background.prompt("background turn");
    expect(backgroundRequests[0]?.toolNames).toContain("mcp__saifu__balance");

    // Every connection presented the access token pi's CLI stored.
    expect(presented.length).toBeGreaterThanOrEqual(3);
    expect(new Set(presented.map((attempt) => attempt.token))).toEqual(new Set(["cli-access"]));
    // pi's store lives in pi's agent dir: no credential file was written under {piDir}.
    await expect(readdir(piDir)).resolves.not.toContain("mcp-auth.json");
  });

  it("does not read a sign-in made against the Tachikoma agent dir: the server still needs a sign-in", async () => {
    // `PI_CODING_AGENT_DIR={workspace}/.tachikoma/pi pi mcp login saifu` stores the sign-in here.
    await declareSaifu();
    await signInWithPiCli(piDir, "tachikoma-dir-access");
    const log = fakeLogger();
    const { factory, presented } = saifuTransport();

    const requests: RecordedRequest[] = [];
    const session = await openTestSession({ createTransport: factory, requests, turns: [], log });
    await session.prompt("hi");

    expect(requests[0]?.toolNames).not.toContain("mcp__saifu__balance");
    expect(presented).toEqual([{ server: "saifu", token: undefined }]);
    await reportArrived(log);
  });

  it("reports a server with no sign-in once, with its name, where Tachikoma reads credentials, and what to run", async () => {
    await declareSaifu();
    const log = fakeLogger();
    const { factory } = saifuTransport();
    const requests: RecordedRequest[] = [];
    const session = await openTestSession({ createTransport: factory, requests, turns: [], log });

    await session.prompt("first turn");

    // Session open succeeds and the other tools are usable.
    expect(requests[0]?.toolNames).toContain("codemode");
    expect(requests[0]?.toolNames).not.toContain("mcp__saifu__balance");
    await reportArrived(log);
    expect(log.warn).toHaveBeenCalledWith(
      {
        server: "saifu",
        credentials: join(mainPiDir, "mcp-auth.json"),
        signIn: "pi mcp login saifu",
      },
      SIGN_IN_MESSAGE,
    );
    // pi's default store created its empty file in pi's agent dir; nothing was written under {piDir}.
    await expect(readFile(join(mainPiDir, "mcp-auth.json"), "utf8")).resolves.toBe("{}");
    await expect(readdir(piDir)).resolves.not.toContain("mcp-auth.json");

    // Reported once: a later turn that still lacks the sign-in does not repeat it.
    await session.prompt("second turn");
    const reports = vi
      .mocked(log.warn)
      .mock.calls.filter(
        ([bindings]) => (bindings as { text?: string }).text === NEEDS_SIGN_IN_REPORT,
      );
    expect(reports).toHaveLength(1);
  });

  it("picks up a sign-in made while the session is open on its next turn", async () => {
    await declareSaifu();
    const log = fakeLogger();
    const { factory, presented } = saifuTransport();
    const requests: RecordedRequest[] = [];
    const session = await openTestSession({ createTransport: factory, requests, turns: [], log });
    await session.prompt("first turn");
    await reportArrived(log);
    expect(toolNames(session)).not.toContain("mcp__saifu__balance");

    await signInWithPiCli(mainPiDir, "late-access");
    await session.prompt("second turn");

    await vi.waitFor(() => expect(toolNames(session)).toContain("mcp__saifu__balance"), {
      timeout: 4_000,
      interval: 10,
    });
    expect(presented.at(-1)).toEqual({ server: "saifu", token: "late-access" });
  });
});
