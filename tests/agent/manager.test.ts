import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionFactory,
  McpExtensionOptions,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ClassifierJobs } from "../../src/agent/classifier-jobs.ts";
import {
  isolatedLoaderOptions,
  selectExtensionFactories,
  settingsWithoutAutoRetry,
} from "../../src/agent/manager.ts";
import type { AgentExtensionFactory } from "../../src/extensions/api.ts";

const h = vi.hoisted(() => {
  const fsState = { exists: true, size: 100 };
  const capturedLoaderOptions: Array<Record<string, unknown>> = [];
  const sessionManagerCalls: Array<{ kind: string; args: unknown[] }> = [];
  const tiersInstances: Array<Record<string, ReturnType<typeof import("vitest").vi.fn>>> = [];
  // Drives the ModelRegistry fakes: each instance's find / findOfType, read by classifierJobs.
  const registryInstances: Array<Record<string, ReturnType<typeof import("vitest").vi.fn>>> = [];
  // Drives the SessionManager fakes for shadowFork: what getLeafId/createBranchedSession return.
  const shadowState: { leafId: string | null; forkedFile: string | undefined } = {
    leafId: "leaf-1",
    forkedFile: "/ws/root/.tachikoma/pi/sessions/forked.jsonl",
  };
  // Drives the shared SettingsManager fake: its effective settings and project-trust state. Like
  // the real one, `getSettings` answers a clone, so a caller cannot change the shared settings.
  const settingsState: { settings: Record<string, unknown>; projectTrusted: boolean } = {
    settings: {},
    projectTrusted: true,
  };

  return {
    fsState,
    capturedLoaderOptions,
    sessionManagerCalls,
    tiersInstances,
    registryInstances,
    shadowState,
    settingsState,
    loaderReload: vi.fn(),
    createAgentSessionMock: vi.fn(),
    // The mcp built-in's factory as the package mock hands it out, and pi's agent dir.
    createMcpExtensionMock: vi.fn<(options?: McpExtensionOptions) => ExtensionFactory>(() =>
      vi.fn(),
    ),
    mainPiDir: "/home/pi/.pi/agent",
    modelRuntimeCreate: vi.fn((options?: Record<string, unknown>) => ({
      kind: "runtime",
      options,
    })),
    getApiKeyMock: vi.fn(),
    createBranchedSessionMock: vi.fn(),
    rmMock: vi.fn(),
    // The private settings copy: a record of what `SettingsManager.inMemory` was handed, with
    // `getSettings` of its own so a test can tell a read on the copy from one on the shared one.
    settingsInMemory: vi.fn(
      (settings: Record<string, unknown> = {}, options?: { projectTrusted?: boolean }) => ({
        kind: "settings-copy",
        settings,
        options,
        getSettings: vi.fn(() => structuredClone(settings)),
        isProjectTrusted: vi.fn(() => options?.projectTrusted === true),
      }),
    ),
  };
});

const {
  fsState,
  capturedLoaderOptions,
  sessionManagerCalls,
  tiersInstances,
  registryInstances,
  shadowState,
  settingsState,
  loaderReload,
  createAgentSessionMock,
  createMcpExtensionMock,
  mainPiDir,
  modelRuntimeCreate,
  getApiKeyMock,
  createBranchedSessionMock,
  rmMock,
  settingsInMemory,
} = h;

vi.mock("node:fs", () => ({
  existsSync: vi.fn(() => h.fsState.exists),
  statSync: vi.fn(() => ({ size: h.fsState.size })),
}));

vi.mock("node:fs/promises", () => ({
  rm: (...args: unknown[]) => h.rmMock(...args),
}));

vi.mock("@earendil-works/pi-coding-agent", () => {
  const fakeSessionManager = (kind: string) =>
    vi.fn((...args: unknown[]) => {
      h.sessionManagerCalls.push({ kind, args });
      return {
        kind,
        args,
        getLeafId: () => h.shadowState.leafId,
        createBranchedSession: (leafId: string) => {
          h.createBranchedSessionMock(leafId);
          return h.shadowState.forkedFile;
        },
      };
    });

  return {
    CONFIG_DIR_NAME: ".pi",
    createCodemodeExtension: vi.fn(() => vi.fn()),
    createToolSearchExtension: vi.fn(() => vi.fn()),
    createMcpExtension: h.createMcpExtensionMock,
    getAgentDir: () => h.mainPiDir,
    ModelRuntime: {
      create: (options?: Record<string, unknown>) => h.modelRuntimeCreate(options),
    },
    ModelRegistry: class {
      readonly runtime: unknown;
      getApiKeyForProvider = h.getApiKeyMock;
      find = vi.fn(() => undefined);
      findOfType = vi.fn(() => undefined);
      constructor(runtime: unknown) {
        this.runtime = runtime;
        h.registryInstances.push(this as unknown as Record<string, ReturnType<typeof vi.fn>>);
      }
    },
    SettingsManager: {
      create: vi.fn(() => ({
        kind: "settings",
        getSettings: vi.fn(() => structuredClone(h.settingsState.settings)),
        isProjectTrusted: vi.fn(() => h.settingsState.projectTrusted),
      })),
      inMemory: h.settingsInMemory,
    },
    SessionManager: {
      inMemory: fakeSessionManager("inMemory"),
      forkFrom: fakeSessionManager("forkFrom"),
      open: fakeSessionManager("open"),
      create: fakeSessionManager("create"),
    },
    DefaultResourceLoader: class {
      constructor(options: Record<string, unknown>) {
        h.capturedLoaderOptions.push(options);
      }
      reload = h.loaderReload;
    },
    createAgentSession: (...args: unknown[]) => h.createAgentSessionMock(...args),
  };
});

vi.mock("../../src/agent/models.ts", async () => {
  const actual = await vi.importActual<typeof import("../../src/agent/models.ts")>(
    "../../src/agent/models.ts",
  );

  return {
    ...actual,
    ModelTiers: class {
      resolveRef = vi.fn();
      configuredRef = vi.fn(() => null);
      resolve = vi.fn();

      constructor() {
        h.tiersInstances.push(this as unknown as Record<string, ReturnType<typeof vi.fn>>);
      }
    },
  };
});

const { AgentManager } = await import("../../src/agent/manager.ts");

const makeWorkspace = () =>
  ({
    root: "/ws/root",
    piDir: "/ws/root/.tachikoma/pi",
    sessionsDir: "/ws/root/.tachikoma/pi/sessions",
  }) as unknown as import("../../src/workspace.ts").Workspace;

const makeConfig = (
  classification: import("../../src/config/schema.ts").Config["classification"] = {},
) =>
  ({
    agent: {},
    scheduler: {},
    classification,
  }) as unknown as import("../../src/config/schema.ts").Config;

const makeLog = () =>
  ({
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  }) as unknown as import("../../src/log.ts").Logger;

const makeSources = (
  overrides: Partial<import("../../src/agent/manager.ts").AgentSessionSources> = {},
) => ({
  piFactories: [{ id: "pi" }] as unknown as ExtensionFactory[],
  backgroundFactories: [{ id: "bg" }] as unknown as ExtensionFactory[],
  subagentFactories: [{ id: "sub" }] as unknown as ExtensionFactory[],
  ...overrides,
});

/** A manager over the default workspace, sources and log. */
const makeManager = (
  log = makeLog(),
  classification: import("../../src/config/schema.ts").Config["classification"] = {},
) => AgentManager.create(makeWorkspace(), makeConfig(classification), makeSources(), log);

const makeSession = (
  overrides: Partial<{
    prompt: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
    messages: Array<{
      role: string;
      content: Array<{ type: string; text?: string }>;
      stopReason?: string;
      errorMessage?: string;
    }>;
  }> = {},
) => ({
  prompt: vi.fn().mockResolvedValue(undefined),
  dispose: vi.fn(),
  // open() awaits session.bindExtensions({}) so pi fires resources_discover and the skills
  // extension can contribute the workspace skills/ dir; the fake session must expose it too.
  bindExtensions: vi.fn().mockResolvedValue(undefined),
  ...overrides,
});

beforeEach(() => {
  fsState.exists = true;
  fsState.size = 100;
  capturedLoaderOptions.length = 0;
  sessionManagerCalls.length = 0;
  tiersInstances.length = 0;
  registryInstances.length = 0;
  loaderReload.mockClear();
  modelRuntimeCreate.mockClear();
  getApiKeyMock.mockReset();
  createBranchedSessionMock.mockClear();
  rmMock.mockReset();
  rmMock.mockResolvedValue(undefined);
  shadowState.leafId = "leaf-1";
  shadowState.forkedFile = "/ws/root/.tachikoma/pi/sessions/forked.jsonl";
  settingsState.settings = {};
  settingsState.projectTrusted = true;
  settingsInMemory.mockClear();
  createAgentSessionMock.mockReset();
  createAgentSessionMock.mockResolvedValue({
    session: makeSession(),
    modelFallbackMessage: null,
  });
});

afterEach(() => {
  vi.clearAllMocks();
});

const currentTiers = () => tiersInstances[tiersInstances.length - 1];
/** The method `name` on the latest fake of `instances`, typed and known to exist. */
const recorded = (
  instances: Array<Record<string, ReturnType<typeof vi.fn>>>,
  name: string,
): ReturnType<typeof vi.fn> => {
  const method = instances[instances.length - 1]?.[name];
  if (method == null) throw new Error(`no fake recorded a ${name} mock`);
  return method;
};

describe("isolatedLoaderOptions", () => {
  it("suppresses pi's append, project context files, and skills catalog (AC4)", () => {
    const options = isolatedLoaderOptions();

    expect(options.appendSystemPromptOverride()).toEqual([]);
    expect(options.noContextFiles).toBe(true);
    expect(options.noSkills).toBe(true);
  });
});

describe("selectExtensionFactories", () => {
  // A named spy factory: when the wrapped form pi calls is invoked, it records the session context it
  // was handed, so the tests assert the scope each selected factory is bound with.
  const factory = (id: string): AgentExtensionFactory =>
    Object.assign(vi.fn(), { id }) as unknown as AgentExtensionFactory;
  const invoke = (selected: ExtensionFactory[]): void => {
    for (const wrapped of selected) wrapped({} as ExtensionAPI);
  };

  it("binds the background subset, each with the background scope, for background task runs", () => {
    const a = factory("a");
    const b = factory("b");
    const c = factory("c");
    const sources = {
      piFactories: [a, b, c],
      backgroundFactories: [a, c],
      subagentFactories: [a, c],
    };

    const selected = selectExtensionFactories(
      { bindBackgroundFactories: true, bare: true },
      sources,
    );

    expect(selected).toHaveLength(2);
    invoke(selected);
    expect(a).toHaveBeenCalledWith(expect.anything(), { scope: "background" });
    expect(c).toHaveBeenCalledWith(expect.anything(), { scope: "background" });
    expect(b).not.toHaveBeenCalled();
  });

  it("binds the subagent subset, each with the subagent scope, for a delegated subagent run", () => {
    const a = factory("a");
    const b = factory("b");
    const c = factory("c");
    const sources = {
      piFactories: [a, b, c],
      backgroundFactories: [a, c],
      subagentFactories: [a, c],
    };

    const selected = selectExtensionFactories({ bindSubagentFactories: true, bare: true }, sources);

    expect(selected).toHaveLength(2);
    invoke(selected);
    expect(a).toHaveBeenCalledWith(expect.anything(), { scope: "subagent" });
    expect(c).toHaveBeenCalledWith(expect.anything(), { scope: "subagent" });
    expect(b).not.toHaveBeenCalled();
  });

  it("gives background precedence over subagent when both flags are set", () => {
    const a = factory("a");
    const b = factory("b");
    const sources = {
      piFactories: [a, b],
      backgroundFactories: [a],
      subagentFactories: [b],
    };

    const selected = selectExtensionFactories(
      { bindBackgroundFactories: true, bindSubagentFactories: true, bare: true },
      sources,
    );

    // background wins: the background subset (a) binds, the subagent subset (b) does not.
    expect(selected).toHaveLength(1);
    invoke(selected);
    expect(a).toHaveBeenCalledWith(expect.anything(), { scope: "background" });
    expect(b).not.toHaveBeenCalled();
  });

  it("binds nothing for other bare side runs", () => {
    const a = factory("a");
    const sources = { piFactories: [a], backgroundFactories: [a], subagentFactories: [a] };

    expect(selectExtensionFactories({ bare: true }, sources)).toEqual([]);
  });

  it("binds every factory, each with the main scope, for a normal (non-bare) session", () => {
    const a = factory("a");
    const b = factory("b");
    const sources = { piFactories: [a, b], backgroundFactories: [], subagentFactories: [] };

    const selected = selectExtensionFactories({ bare: false }, sources);

    expect(selected).toHaveLength(2);
    invoke(selected);
    expect(a).toHaveBeenCalledWith(expect.anything(), { scope: "main" });
    expect(b).toHaveBeenCalledWith(expect.anything(), { scope: "main" });
  });
});

describe("AgentManager.create", () => {
  it("uses workspace-local auth.json when it has content", async () => {
    fsState.exists = true;
    fsState.size = 100;

    await AgentManager.create(makeWorkspace(), makeConfig(), makeSources(), makeLog());

    expect(modelRuntimeCreate).toHaveBeenCalledWith({
      authPath: "/ws/root/.tachikoma/pi/auth.json",
      modelsPath: "/ws/root/.tachikoma/pi/models.json",
    });
  });

  it("falls back to the shared pi login when the local auth file is missing", async () => {
    fsState.exists = false;

    await AgentManager.create(makeWorkspace(), makeConfig(), makeSources(), makeLog());

    expect(modelRuntimeCreate).toHaveBeenCalledWith({
      modelsPath: "/ws/root/.tachikoma/pi/models.json",
    });
  });

  it("falls back to the shared pi login when the local auth file is effectively empty", async () => {
    fsState.exists = true;
    fsState.size = 2;

    await AgentManager.create(makeWorkspace(), makeConfig(), makeSources(), makeLog());

    expect(modelRuntimeCreate).toHaveBeenCalledWith({
      modelsPath: "/ws/root/.tachikoma/pi/models.json",
    });
  });
});

describe("AgentManager.apiKeyFor", () => {
  it("returns the stored api key for a provider", async () => {
    getApiKeyMock.mockResolvedValue("sk-123");
    const manager = await AgentManager.create(
      makeWorkspace(),
      makeConfig(),
      makeSources(),
      makeLog(),
    );

    await expect(manager.apiKeyFor("anthropic")).resolves.toBe("sk-123");
    expect(getApiKeyMock).toHaveBeenCalledWith("anthropic");
  });

  it("coerces a missing key to undefined", async () => {
    getApiKeyMock.mockResolvedValue(null);
    const manager = await AgentManager.create(
      makeWorkspace(),
      makeConfig(),
      makeSources(),
      makeLog(),
    );

    await expect(manager.apiKeyFor("anthropic")).resolves.toBeUndefined();
  });
});

describe("AgentManager.classifierJobs", () => {
  it("owns a job resolver over its registry and tiers", async () => {
    const model = { provider: "zai", id: "glm-5.4" };
    const manager = await makeManager();
    recorded(tiersInstances, "resolve").mockReturnValue({
      model,
      thinkingLevel: "low",
      fromPiDefaults: false,
    });

    // A job with no list resolves its role through the manager's tiers.
    expect(manager.classifierJobs).toBeInstanceOf(ClassifierJobs);
    expect(manager.classifierJobs.resolve("skillSelection")).toEqual([
      { kind: "chat", source: "role", ref: "zai/glm-5.4:low", model, thinkingLevel: "low" },
    ]);
    expect(recorded(tiersInstances, "resolve")).toHaveBeenCalledWith("classifier");

    // A written reference is looked up in the manager's registry, classifier type first.
    const listed = await makeManager(makeLog(), { skillSelection: ["zai/glm-5.4"] });
    recorded(registryInstances, "find").mockReturnValue(model);

    expect(listed.classifierJobs.resolve("skillSelection")).toEqual([
      { kind: "chat", source: "list", ref: "zai/glm-5.4", model },
    ]);
    expect(recorded(registryInstances, "findOfType")).toHaveBeenCalledWith(
      "classifier",
      "zai",
      "glm-5.4",
    );
    expect(recorded(registryInstances, "find")).toHaveBeenCalledWith("zai", "glm-5.4");
    expect(recorded(tiersInstances, "resolve")).not.toHaveBeenCalled();
  });
});

describe("settingsWithoutAutoRetry", () => {
  it("the copy keeps every other setting and the project-trust state", async () => {
    const settings = {
      retry: {
        enabled: true,
        maxRetries: 5,
        baseDelayMs: 250,
        provider: { maxRetryDelayMs: 60_000 },
      },
      defaultTools: ["read"],
      compaction: { enabled: false, keepRecentTokens: 1000 },
    } as const;
    settingsState.settings = settings;
    settingsState.projectTrusted = false;
    const manager = await makeManager();

    const copy = settingsWithoutAutoRetry(manager.settingsManager);

    // Built in memory, from the shared manager's effective settings: only the retry's switch moved.
    expect(settingsInMemory).toHaveBeenCalledOnce();
    const expected = { ...settings, retry: { ...settings.retry, enabled: false } };
    expect(settingsInMemory.mock.calls[0]).toStrictEqual([expected, { projectTrusted: false }]);
    expect(copy.getSettings()).toStrictEqual(expected);
    expect(copy.isProjectTrusted()).toBe(false);
    expect(manager.settingsManager.getSettings()).toStrictEqual(settings);
  });

  it("the copy turns the retry off alone when the shared settings have no retry block", async () => {
    settingsState.settings = { defaultTools: ["read"] };
    const manager = await makeManager();

    settingsWithoutAutoRetry(manager.settingsManager);

    expect(settingsInMemory.mock.calls[0]).toStrictEqual([
      { defaultTools: ["read"], retry: { enabled: false } },
      { projectTrusted: true },
    ]);
  });
});

describe("AgentManager.open", () => {
  it("applies the core main base prompt for a non-bare session (AC4)", async () => {
    const manager = await AgentManager.create(
      makeWorkspace(),
      makeConfig(),
      makeSources(),
      makeLog(),
    );

    await manager.open();

    const loaderOptions = capturedLoaderOptions[0];
    expect(loaderOptions.systemPromptOverride).toBeTypeOf("function");
    const prompt = (loaderOptions.systemPromptOverride as () => string)();
    expect(prompt).toContain("personal assistant");
    expect(prompt).toContain("Workspace root: /ws/root");
    expect(loaderReload).toHaveBeenCalledOnce();
  });

  it("omits the system prompt override when bare with no explicit prompt (AC4)", async () => {
    const manager = await AgentManager.create(
      makeWorkspace(),
      makeConfig(),
      makeSources(),
      makeLog(),
    );

    await manager.open({ bare: true });

    expect(capturedLoaderOptions[0]).not.toHaveProperty("systemPromptOverride");
  });

  it("uses an explicit system prompt over the core base prompt (AC4)", async () => {
    const manager = await AgentManager.create(
      makeWorkspace(),
      makeConfig(),
      makeSources(),
      makeLog(),
    );

    await manager.open({ systemPrompt: "explicit" });

    expect((capturedLoaderOptions[0].systemPromptOverride as () => string)()).toBe("explicit");
  });

  it("applies isolated loader options when isolatePrompt is set", async () => {
    const manager = await AgentManager.create(
      makeWorkspace(),
      makeConfig(),
      makeSources(),
      makeLog(),
    );

    await manager.open({ isolatePrompt: true });

    expect(capturedLoaderOptions[0].noContextFiles).toBe(true);
    expect(capturedLoaderOptions[0].noSkills).toBe(true);
  });

  it("forwards skillPaths to the loader as additionalSkillPaths", async () => {
    const manager = await AgentManager.create(
      makeWorkspace(),
      makeConfig(),
      makeSources(),
      makeLog(),
    );

    await manager.open({ skillPaths: ["/guides"] });

    expect(capturedLoaderOptions[0].additionalSkillPaths).toEqual(["/guides"]);
  });

  it("composes skillPaths with isolation (noSkills still admits the added paths)", async () => {
    const manager = await AgentManager.create(
      makeWorkspace(),
      makeConfig(),
      makeSources(),
      makeLog(),
    );

    await manager.open({ isolatePrompt: true, skillPaths: ["/guides"] });

    expect(capturedLoaderOptions[0].noSkills).toBe(true);
    expect(capturedLoaderOptions[0].additionalSkillPaths).toEqual(["/guides"]);
  });

  it("binds the force-load injection factory alongside the bare-path selection", async () => {
    const manager = await AgentManager.create(
      makeWorkspace(),
      makeConfig(),
      makeSources(),
      makeLog(),
    );

    await manager.open({ bare: true, forceLoadSkills: ["skill-authoring"] });

    // Bare binds nothing; the injection factory is the run's grounding, so exactly one factory.
    const factories = capturedLoaderOptions[0].extensionFactories as ExtensionFactory[];
    expect(factories).toHaveLength(1);

    // Registration shape only (this file namespace-mocks the SDK, so the handler's body must not
    // run here — behavior lives in tests/agent/force-load-skills.test.ts): one before_agent_start
    // handler, no session_compact re-evaluation (the single-prompt contract).
    const registered: string[] = [];
    const fakePi = {
      on: (event: string) => {
        registered.push(event);
      },
    };
    factories[0]?.(fakePi as never);
    expect(registered).toEqual(["before_agent_start"]);
  });

  it("adds no skill loading when neither option is set (negative path)", async () => {
    const manager = await AgentManager.create(
      makeWorkspace(),
      makeConfig(),
      makeSources(),
      makeLog(),
    );

    await manager.open({ bare: true });

    expect(capturedLoaderOptions[0]).not.toHaveProperty("additionalSkillPaths");
    expect(capturedLoaderOptions[0].extensionFactories).toHaveLength(0);
  });

  it("does not isolate the loader by default", async () => {
    const manager = await AgentManager.create(
      makeWorkspace(),
      makeConfig(),
      makeSources(),
      makeLog(),
    );

    await manager.open();

    expect(capturedLoaderOptions[0]).not.toHaveProperty("noContextFiles");
  });

  it("creates a fresh session manager by default", async () => {
    const manager = await AgentManager.create(
      makeWorkspace(),
      makeConfig(),
      makeSources(),
      makeLog(),
    );

    await manager.open();

    expect(sessionManagerCalls.at(-1)?.kind).toBe("create");
  });

  it("opens an in-memory session manager when inMemory is set", async () => {
    const manager = await AgentManager.create(
      makeWorkspace(),
      makeConfig(),
      makeSources(),
      makeLog(),
    );

    await manager.open({ inMemory: true });

    expect(sessionManagerCalls.at(-1)?.kind).toBe("inMemory");
  });

  it("forks from a source file when forkFromFile is set", async () => {
    const manager = await AgentManager.create(
      makeWorkspace(),
      makeConfig(),
      makeSources(),
      makeLog(),
    );

    await manager.open({ forkFromFile: "/sessions/source.json" });

    const call = sessionManagerCalls.at(-1);
    expect(call?.kind).toBe("forkFrom");
    expect(call?.args[0]).toBe("/sessions/source.json");
  });

  it("opens an existing session file when sessionFile is set", async () => {
    const manager = await AgentManager.create(
      makeWorkspace(),
      makeConfig(),
      makeSources(),
      makeLog(),
    );

    await manager.open({ sessionFile: "/sessions/existing.json" });

    const call = sessionManagerCalls.at(-1);
    expect(call?.kind).toBe("open");
    expect(call?.args[0]).toBe("/sessions/existing.json");
  });

  it("pins the model from an explicit model reference", async () => {
    const manager = await AgentManager.create(
      makeWorkspace(),
      makeConfig(),
      makeSources(),
      makeLog(),
    );
    const tiers = currentTiers();
    tiers.resolveRef.mockReturnValue({ model: { id: "m1" }, thinkingLevel: "high" });

    await manager.open({ model: "anthropic/claude:high" });

    expect(tiers.resolveRef).toHaveBeenCalledWith("anthropic/claude:high");
    const sessionArgs = createAgentSessionMock.mock.calls[0][0];
    expect(sessionArgs.model).toEqual({ id: "m1" });
    expect(sessionArgs.thinkingLevel).toBe("high");
  });

  it("resolves the configured tier when no explicit model and a tier is configured", async () => {
    const manager = await AgentManager.create(
      makeWorkspace(),
      makeConfig(),
      makeSources(),
      makeLog(),
    );
    const tiers = currentTiers();
    tiers.configuredRef.mockReturnValue({ provider: "anthropic", id: "claude" });
    tiers.resolve.mockReturnValue({ model: { id: "m2" } });

    await manager.open({ tier: "searcher" });

    expect(tiers.configuredRef).toHaveBeenCalledWith("searcher");
    expect(tiers.resolve).toHaveBeenCalledWith("searcher");
    const sessionArgs = createAgentSessionMock.mock.calls[0][0];
    expect(sessionArgs.model).toEqual({ id: "m2" });
    expect(sessionArgs).not.toHaveProperty("thinkingLevel");
  });

  it("omits the model entirely when nothing is configured", async () => {
    const manager = await AgentManager.create(
      makeWorkspace(),
      makeConfig(),
      makeSources(),
      makeLog(),
    );
    currentTiers().configuredRef.mockReturnValue(null);

    await manager.open();

    const sessionArgs = createAgentSessionMock.mock.calls[0][0];
    expect(sessionArgs).not.toHaveProperty("model");
    expect(sessionArgs).not.toHaveProperty("thinkingLevel");
  });

  it("defaults the tier to main when unspecified", async () => {
    const manager = await AgentManager.create(
      makeWorkspace(),
      makeConfig(),
      makeSources(),
      makeLog(),
    );

    await manager.open();

    expect(currentTiers().configuredRef).toHaveBeenCalledWith("main");
  });

  it("forwards tools and customTools when provided", async () => {
    const manager = await AgentManager.create(
      makeWorkspace(),
      makeConfig(),
      makeSources(),
      makeLog(),
    );
    const customTools = [{ name: "t" }] as never;

    await manager.open({ tools: ["read"], customTools });

    const sessionArgs = createAgentSessionMock.mock.calls[0][0];
    expect(sessionArgs.tools).toEqual(["read"]);
    expect(sessionArgs.customTools).toBe(customTools);
  });

  it("activates codemode and tool_search via default modifiers when tools are omitted on non-bare sessions, and omits tools on bare sessions", async () => {
    const manager = await AgentManager.create(
      makeWorkspace(),
      makeConfig(),
      makeSources(),
      makeLog(),
    );

    await manager.open();
    const mainArgs = createAgentSessionMock.mock.calls[0][0];
    expect(mainArgs.tools).toEqual(["+codemode", "+tool_search"]);
    expect(mainArgs).not.toHaveProperty("customTools");

    await manager.open({ bare: true });
    const bareArgs = createAgentSessionMock.mock.calls[1][0];
    expect(bareArgs).not.toHaveProperty("tools");
    expect(bareArgs).not.toHaveProperty("customTools");
  });

  it("loads pi built-in extensions ahead of Tachikoma factories on non-bare sessions and skips them on bare or built-in-only sessions", async () => {
    const manager = await AgentManager.create(
      makeWorkspace(),
      makeConfig(),
      makeSources(),
      makeLog(),
    );

    /** The pi built-ins lead an `open()`'s factory list whenever they were selected. */
    const piBuiltinNames = (open: number) => {
      const factories = capturedLoaderOptions[open]?.extensionFactories as Array<{
        name: string;
      }>;
      return factories.slice(0, 3).map((entry) => entry.name);
    };
    const expected = ["codemode", "tool-search", "mcp"];

    await manager.open();
    expect(piBuiltinNames(0)).toEqual(expected);
    expect(capturedLoaderOptions[0]?.settingsManager).toBe(manager.settingsManager);

    await manager.open({ tools: ["read", "edit", "write"] });
    expect(capturedLoaderOptions[1]?.extensionFactories).toHaveLength(1);

    await manager.open({ bare: true });
    expect(capturedLoaderOptions[2]?.extensionFactories).toEqual([]);

    await manager.open({ bare: true, bindBackgroundFactories: true });
    expect(piBuiltinNames(3)).toEqual(expected);
  });

  it("logs extension runtime errors via bindExtensions onError", async () => {
    const log = makeLog();
    const session = makeSession();
    createAgentSessionMock.mockResolvedValue({ session, modelFallbackMessage: null });
    const manager = await AgentManager.create(makeWorkspace(), makeConfig(), makeSources(), log);

    await manager.open();

    const bindings = session.bindExtensions.mock.calls[0]?.[0] as {
      onError?: (err: { extensionPath: string; event: string; error: string }) => void;
    };
    expect(bindings.onError).toBeTypeOf("function");
    bindings.onError?.({ extensionPath: "builtin:mcp", event: "session_start", error: "boom" });
    expect(log.warn).toHaveBeenCalledWith(
      { extensionPath: "builtin:mcp", event: "session_start", err: "boom" },
      "pi extension error",
    );
  });

  it("leaves OAuth credentials on pi's default store: createMcpExtension gets no credentials", async () => {
    // With `credentials` unset, `builtin:mcp` keeps `mcp-auth.json` in pi's agent dir, where
    // `pi mcp login` writes it. Only the config and the log are Tachikoma's.
    const manager = await AgentManager.create(
      makeWorkspace(),
      makeConfig(),
      makeSources(),
      makeLog(),
    );

    await manager.open();

    const mcpOptions = createMcpExtensionMock.mock.calls[0]?.[0];
    expect(mcpOptions).not.toHaveProperty("credentials");
    expect(mcpOptions?.logPath).toBe("/ws/root/.tachikoma/pi/mcp.log");
    expect(mcpOptions?.loadConfig).toBeTypeOf("function");
  });

  it("routes builtin:mcp's notifications to the logger, with a sign-in line for a server that needs one", async () => {
    const NEEDS_SIGN_IN = "MCP servers need attention:\n  saifu: needs sign-in\nRun /mcp to fix.";
    createMcpExtensionMock.mockReturnValueOnce((pi) => {
      pi.on("session_start", (_event, ctx) => ctx.ui.notify(NEEDS_SIGN_IN, "warning"));
      pi.on("turn_start", (_event, ctx) =>
        ctx.ui.notify(
          "MCP servers are still connecting; their tools become available once connected.",
        ),
      );
      pi.on("mcp_servers_change", (_event, ctx) =>
        ctx.ui.notify("MCP failed to load: boom", "error"),
      );
    });
    const log = makeLog();
    const manager = await AgentManager.create(makeWorkspace(), makeConfig(), makeSources(), log);

    await manager.open();

    // Run the selected `mcp` built-in's factory the way pi's loader does.
    const builtins = capturedLoaderOptions[0]?.extensionFactories as Array<{
      name: string;
      factory: ExtensionFactory;
    }>;
    const handlers = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
    builtins
      .find((ext) => ext.name === "mcp")
      ?.factory({
        on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => {
          handlers.set(event, handler);
          return () => {};
        },
      } as unknown as ExtensionAPI);
    const ctx = { hasUI: false, ui: { notify: () => {} } } as unknown as ExtensionContext;

    handlers.get("session_start")?.({ type: "session_start" }, ctx);
    handlers.get("turn_start")?.({ type: "turn_start" }, ctx);
    handlers.get("mcp_servers_change")?.({ type: "mcp_servers_change" }, ctx);

    // pi's severities map to logger levels, each line carrying pi's text.
    expect(log.warn).toHaveBeenCalledWith(
      { extension: "builtin:mcp", type: "warning", text: NEEDS_SIGN_IN },
      "pi extension notification",
    );
    expect(log.info).toHaveBeenCalledWith(
      {
        extension: "builtin:mcp",
        type: "info",
        text: "MCP servers are still connecting; their tools become available once connected.",
      },
      "pi extension notification",
    );
    expect(log.error).toHaveBeenCalledWith(
      { extension: "builtin:mcp", type: "error", text: "MCP failed to load: boom" },
      "pi extension notification",
    );
    // A server that needs a sign-in gets a line saying where Tachikoma reads credentials and what to run.
    expect(log.warn).toHaveBeenCalledWith(
      {
        server: "saifu",
        credentials: `${mainPiDir}/mcp-auth.json`,
        signIn: "pi mcp login saifu",
      },
      "MCP server needs a sign-in Tachikoma cannot run — sign in with pi's CLI using its own agent dir, for a server that CLI can see",
    );
  });

  it("logs a warning when pi reports a model fallback", async () => {
    const log = makeLog();
    createAgentSessionMock.mockResolvedValue({
      session: makeSession(),
      modelFallbackMessage: "fell back to default",
    });
    const manager = await AgentManager.create(makeWorkspace(), makeConfig(), makeSources(), log);

    await manager.open();

    expect(log.warn).toHaveBeenCalledWith(
      { modelFallbackMessage: "fell back to default" },
      "model fallback on session open",
    );
  });

  it("does not warn when there is no model fallback", async () => {
    const log = makeLog();
    const manager = await AgentManager.create(makeWorkspace(), makeConfig(), makeSources(), log);

    await manager.open();

    expect(log.warn).not.toHaveBeenCalled();
  });

  it("returns the created session", async () => {
    const session = makeSession();
    createAgentSessionMock.mockResolvedValue({ session, modelFallbackMessage: null });
    const manager = await AgentManager.create(
      makeWorkspace(),
      makeConfig(),
      makeSources(),
      makeLog(),
    );

    await expect(manager.open()).resolves.toBe(session);
  });

  it("open builds a private settings copy with auto-retry off and hands it to the loader and the session", async () => {
    const log = makeLog();
    const manager = await makeManager(log);

    await manager.open({ autoRetry: false });

    // One private copy of the shared settings …
    expect(settingsInMemory).toHaveBeenCalledOnce();
    const copy = settingsInMemory.mock.results[0]?.value;
    if (copy == null) throw new Error("open built no settings copy");
    // … is what the loader and the session were given, and where the tool defaults were read. The
    // shared manager was read once: for the settings the copy is built from.
    expect(capturedLoaderOptions[0]?.settingsManager).toBe(copy);
    expect(createAgentSessionMock.mock.calls[0]?.[0].settingsManager).toBe(copy);
    expect(copy.getSettings).toHaveBeenCalledOnce();
    expect(manager.settingsManager.getSettings).toHaveBeenCalledOnce();
    expect(log.debug).toHaveBeenCalledWith(
      expect.objectContaining({ autoRetry: false }),
      "opening session",
    );
  });

  it("open shares the settings manager unless auto-retry is off", async () => {
    const log = makeLog();
    const manager = await makeManager(log);

    await manager.open();
    await manager.open({ autoRetry: true });

    // No copy, and the one manager everywhere: a session that does not turn the retry off opens as
    // it always did.
    expect(settingsInMemory).not.toHaveBeenCalled();
    expect(capturedLoaderOptions).toHaveLength(2);
    expect(createAgentSessionMock).toHaveBeenCalledTimes(2);
    for (const loaderOptions of capturedLoaderOptions) {
      expect(loaderOptions.settingsManager).toBe(manager.settingsManager);
    }
    for (const call of createAgentSessionMock.mock.calls) {
      expect(call[0]?.settingsManager).toBe(manager.settingsManager);
    }
    const opening = vi
      .mocked(log.debug)
      .mock.calls.filter(([, message]) => message === "opening session");
    expect(opening).toHaveLength(2);
    for (const [bindings] of opening) expect(bindings).not.toHaveProperty("autoRetry");
  });
});

describe("AgentManager.forkAndContinue", () => {
  it("forks, prompts, and disposes the session", async () => {
    const session = makeSession();
    createAgentSessionMock.mockResolvedValue({ session, modelFallbackMessage: null });
    const manager = await AgentManager.create(
      makeWorkspace(),
      makeConfig(),
      makeSources(),
      makeLog(),
    );

    await manager.forkAndContinue("/sessions/src.json", "continue", "processor", ["read"]);

    const call = sessionManagerCalls.at(-1);
    expect(call?.kind).toBe("forkFrom");
    expect(session.prompt).toHaveBeenCalledWith("continue");
    expect(session.dispose).toHaveBeenCalledOnce();
  });

  it("disposes the session even when the prompt throws", async () => {
    const session = makeSession({
      prompt: vi.fn().mockRejectedValue(new Error("boom")),
    });
    createAgentSessionMock.mockResolvedValue({ session, modelFallbackMessage: null });
    const manager = await AgentManager.create(
      makeWorkspace(),
      makeConfig(),
      makeSources(),
      makeLog(),
    );

    await expect(
      manager.forkAndContinue("/sessions/src.json", "continue", "processor"),
    ).rejects.toThrow("boom");
    expect(session.dispose).toHaveBeenCalledOnce();
  });
});

describe("AgentManager.shadowFork", () => {
  const makeForkSession = (text: string) =>
    makeSession({ messages: [{ role: "assistant", content: [{ type: "text", text }] }] });

  /** A fork whose one turn ended with `stopReason`; a failed one carries pi's error message. */
  const makeTurnSession = (turn: { stopReason: string; errorMessage?: string; text?: string }) =>
    makeSession({
      messages: [
        { role: "user", content: [{ type: "text", text: "classify" }] },
        {
          role: "assistant",
          content: turn.text == null ? [] : [{ type: "text", text: turn.text }],
          stopReason: turn.stopReason,
          ...(turn.errorMessage != null ? { errorMessage: turn.errorMessage } : {}),
        },
      ],
    });

  /** A fork over `session`, with the logger its manager warns on. */
  const openForkOver = async (session: ReturnType<typeof makeSession>) => {
    createAgentSessionMock.mockResolvedValue({ session, modelFallbackMessage: null });
    const log = makeLog();
    const fork = await (await makeManager(log)).shadowFork("/sessions/live.jsonl");

    return { fork, log };
  };

  it("forks the source branch into a bare, tool-free headless session (R6, S2)", async () => {
    const session = makeForkSession('{"decision":"shift"}');
    createAgentSessionMock.mockResolvedValue({ session, modelFallbackMessage: null });
    const manager = await AgentManager.create(
      makeWorkspace(),
      makeConfig(),
      makeSources(),
      makeLog(),
    );

    const fork = await manager.shadowFork("/sessions/live.jsonl", { systemPrompt: "live-prompt" });

    // opened the source file, then branched its current leaf into a new file
    expect(
      sessionManagerCalls.some((c) => c.kind === "open" && c.args[0] === "/sessions/live.jsonl"),
    ).toBe(true);
    expect(createBranchedSessionMock).toHaveBeenCalledWith("leaf-1");
    // the headless session opened the forked file, bare, with no tools and the live prompt
    expect(sessionManagerCalls.at(-1)?.args[0]).toBe(
      "/ws/root/.tachikoma/pi/sessions/forked.jsonl",
    );
    const sessionArgs = createAgentSessionMock.mock.calls.at(-1)?.[0];
    expect(sessionArgs.tools).toEqual([]);
    const systemPromptOverride = capturedLoaderOptions.at(-1)?.systemPromptOverride as () => string;
    expect(systemPromptOverride()).toBe("live-prompt");

    const reply = await fork.prompt("classify");
    expect(session.prompt).toHaveBeenCalledWith("classify");
    expect(reply).toBe('{"decision":"shift"}');
  });

  it("deletes the forked file and disposes the session on dispose", async () => {
    const session = makeForkSession("ok");
    createAgentSessionMock.mockResolvedValue({ session, modelFallbackMessage: null });
    const manager = await AgentManager.create(
      makeWorkspace(),
      makeConfig(),
      makeSources(),
      makeLog(),
    );

    const fork = await manager.shadowFork("/sessions/live.jsonl");
    await fork.dispose();

    expect(session.dispose).toHaveBeenCalledOnce();
    expect(rmMock).toHaveBeenCalledWith("/ws/root/.tachikoma/pi/sessions/forked.jsonl", {
      force: true,
    });
  });

  it("throws when the source session has no entries to fork", async () => {
    shadowState.leafId = null;
    const manager = await AgentManager.create(
      makeWorkspace(),
      makeConfig(),
      makeSources(),
      makeLog(),
    );

    await expect(manager.shadowFork("/sessions/empty.jsonl")).rejects.toThrow(/no entries/);
    expect(createAgentSessionMock).not.toHaveBeenCalled();
  });

  it("shadowFork passes a pinned model through to open", async () => {
    const manager = await makeManager();
    const open = vi.spyOn(manager, "open");
    // A configured classifier tier is what the fork would run on without a pin.
    recorded(tiersInstances, "configuredRef").mockReturnValue({
      provider: "anthropic",
      id: "claude",
    });
    recorded(tiersInstances, "resolve").mockReturnValue({ model: { id: "tier-model" } });
    recorded(tiersInstances, "resolveRef").mockReturnValue({
      model: { id: "pinned" },
      thinkingLevel: "low",
    });

    const fork = await manager.shadowFork("/sessions/live.jsonl", { model: "zai/glm-5.4:low" });
    await fork.dispose();

    expect(open).toHaveBeenCalledWith(expect.objectContaining({ model: "zai/glm-5.4:low" }));
    // The pin decides the session's model and thinking level; the tier is not resolved.
    expect(recorded(tiersInstances, "resolveRef")).toHaveBeenCalledWith("zai/glm-5.4:low");
    expect(recorded(tiersInstances, "resolve")).not.toHaveBeenCalled();
    expect(createAgentSessionMock.mock.calls.at(-1)?.[0]).toMatchObject({
      model: { id: "pinned" },
      thinkingLevel: "low",
    });
  });

  it("shadowFork asks for no auto-retry switch unless it is turned off", async () => {
    const manager = await makeManager();
    const open = vi.spyOn(manager, "open");

    const plain = await manager.shadowFork("/sessions/live.jsonl");
    await plain.dispose();
    const asBefore = await manager.shadowFork("/sessions/live.jsonl", { autoRetry: true });
    await asBefore.dispose();

    // A fork that asks for nothing, or for the default, opens exactly as before.
    expect(open).toHaveBeenCalledTimes(2);
    for (const [options] of open.mock.calls) expect(options).not.toHaveProperty("autoRetry");
    expect(settingsInMemory).not.toHaveBeenCalled();

    const single = await manager.shadowFork("/sessions/live.jsonl", { autoRetry: false });
    await single.dispose();

    expect(open).toHaveBeenLastCalledWith(expect.objectContaining({ autoRetry: false }));
    // … and that fork is the one seated on the private copy.
    expect(settingsInMemory).toHaveBeenCalledOnce();
    expect(createAgentSessionMock.mock.calls.at(-1)?.[0].settingsManager).toBe(
      settingsInMemory.mock.results[0]?.value,
    );
  });

  it("ask returns the text of a turn that stopped", async () => {
    const session = makeTurnSession({ stopReason: "stop", text: '{"decision":"shift"}' });
    const { fork } = await openForkOver(session);

    await expect(fork.ask("classify")).resolves.toBe('{"decision":"shift"}');
    expect(session.prompt).toHaveBeenCalledWith("classify");
  });

  it("ask throws, naming the reason, for an errored turn", async () => {
    const session = makeTurnSession({
      stopReason: "error",
      errorMessage: "500 Internal Server Error",
    });
    const { fork } = await openForkOver(session);

    await expect(fork.ask("classify")).rejects.toThrow(
      /^shadow fork turn ended with stopReason "error": 500 Internal Server Error$/,
    );
  });

  it("ask throws, naming the reason alone, for a turn with no provider message", async () => {
    // A reply cut at the output limit ends with `length` and carries no error message.
    const session = makeTurnSession({ stopReason: "length", text: '{"decision":"con' });
    const { fork } = await openForkOver(session);

    await expect(fork.ask("classify")).rejects.toThrow(
      /^shadow fork turn ended with stopReason "length"$/,
    );
  });

  it("ask throws when the turn left no assistant message", async () => {
    const session = makeSession({
      messages: [{ role: "user", content: [{ type: "text", text: "classify" }] }],
    });
    const { fork } = await openForkOver(session);

    await expect(fork.ask("classify")).rejects.toThrow(
      /^shadow fork turn ended without an assistant message$/,
    );
  });

  it("prompt still returns an empty string for an errored turn", async () => {
    // The contract `ask_branch` reads: a failed lookup is an empty answer, not a failed tool call.
    const session = makeTurnSession({
      stopReason: "error",
      errorMessage: "500 Internal Server Error",
    });
    const { fork } = await openForkOver(session);

    await expect(fork.prompt("classify")).resolves.toBe("");
  });

  it("prompt returns the text a failed turn wrote before it failed", async () => {
    // A connection that drops mid-reply leaves what was written on the errored message. `prompt`
    // hands it back unchecked; `ask` refuses it, which is the difference between the two.
    const session = makeTurnSession({
      stopReason: "error",
      errorMessage: "terminated",
      text: '{"decision":"shift"} (and',
    });
    const { fork } = await openForkOver(session);

    await expect(fork.prompt("classify")).resolves.toBe('{"decision":"shift"} (and');
    await expect(fork.ask("classify")).rejects.toThrow(
      /^shadow fork turn ended with stopReason "error": terminated$/,
    );
  });

  it("ask passes on a turn pi rejects, as prompt does", async () => {
    // No stored credential for the model's provider: pi refuses the turn before it starts.
    const rejected = new Error("No API key found for zai.");
    const session = makeSession({ prompt: vi.fn().mockRejectedValue(rejected) });
    const { fork, log } = await openForkOver(session);

    await expect(fork.prompt("classify")).rejects.toBe(rejected);
    await expect(fork.ask("classify")).rejects.toBe(rejected);
    expect(log.warn).toHaveBeenCalledWith(
      {
        err: "No API key found for zai.",
        forkedFile: "/ws/root/.tachikoma/pi/sessions/forked.jsonl",
      },
      "shadow fork prompt failed",
    );
  });
});

describe("AgentManager.branchFile", () => {
  it("cuts the branch from a manager loaded fresh off disk, never a live session", async () => {
    const manager = await AgentManager.create(
      makeWorkspace(),
      makeConfig(),
      makeSources(),
      makeLog(),
    );

    const file = manager.branchFile("/sessions/trunk.jsonl", "leaf-7");

    // The source file was opened in its OWN SessionManager (the destructive createBranchedSession
    // must not run on a live session's manager), and that detached manager produced the branch file.
    expect(
      sessionManagerCalls.some((c) => c.kind === "open" && c.args[0] === "/sessions/trunk.jsonl"),
    ).toBe(true);
    expect(createBranchedSessionMock).toHaveBeenCalledWith("leaf-7");
    expect(file).toBe("/ws/root/.tachikoma/pi/sessions/forked.jsonl");
  });
});

describe("AgentManager.isForking", () => {
  it("is true only while a fork run is in flight (AC15)", async () => {
    const manager = await AgentManager.create(
      makeWorkspace(),
      makeConfig(),
      makeSources(),
      makeLog(),
    );
    let duringPrompt: boolean | undefined;
    const session = makeSession({
      prompt: vi.fn(async () => {
        duringPrompt = manager.isForking();
      }),
    });
    createAgentSessionMock.mockResolvedValue({ session, modelFallbackMessage: null });

    expect(manager.isForking()).toBe(false);
    await manager.forkAndContinue("/sessions/src.json", "go", "processor");

    expect(duringPrompt).toBe(true);
    expect(manager.isForking()).toBe(false);
  });

  it("stays true across a nested fork and nets back to false (AC15)", async () => {
    const manager = await AgentManager.create(
      makeWorkspace(),
      makeConfig(),
      makeSources(),
      makeLog(),
    );
    const observed: boolean[] = [];
    let depth = 0;
    createAgentSessionMock.mockImplementation(async () => ({
      session: makeSession({
        prompt: vi.fn(async () => {
          if (depth++ === 0) await manager.forkAndContinue("/inner.json", "go", "processor");
          observed.push(manager.isForking());
        }),
      }),
      modelFallbackMessage: null,
    }));

    await manager.forkAndContinue("/outer.json", "go", "processor");

    expect(observed).toEqual([true, true]);
    expect(manager.isForking()).toBe(false);
  });

  it("nets back to false after two parallel forks resolve (AC15)", async () => {
    const manager = await AgentManager.create(
      makeWorkspace(),
      makeConfig(),
      makeSources(),
      makeLog(),
    );
    const gates: Array<() => void> = [];
    createAgentSessionMock.mockImplementation(async () => ({
      session: makeSession({
        prompt: vi.fn(() => new Promise<void>((resolve) => gates.push(resolve))),
      }),
      modelFallbackMessage: null,
    }));

    const first = manager.forkAndContinue("/a.json", "go", "processor");
    const second = manager.forkAndContinue("/b.json", "go", "processor");

    expect(manager.isForking()).toBe(true);

    // Let both opens + prompts reach the gate, then release them.
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    for (const release of gates) release();
    await Promise.all([first, second]);

    expect(manager.isForking()).toBe(false);
  });
});
