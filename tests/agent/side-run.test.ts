import type {
  AssistantMessage,
  ClassifierChoiceAnswer,
  ClassifierContext,
  ClassifierOptions,
  ClassifierResult,
} from "@earendil-works/pi-ai";
import type { AgentSession, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ClassifierJobEntry,
  ClassifierJobs,
  JobReplyError,
  type JobShapes,
} from "../../src/agent/classifier-jobs.ts";
import type { AgentManager } from "../../src/agent/manager.ts";
import type { ModelTiers } from "../../src/agent/models.ts";
import {
  type ChoiceRequest,
  extractJson,
  lastAssistantText,
  SideRunner,
} from "../../src/agent/side-run.ts";
import { ConfigError } from "../../src/config/parse.ts";
import type { ThinkingLevel } from "../../src/config/schema.ts";
import type { Logger } from "../../src/log.ts";
import { callAt, chatEntry, jevEntry, rejectionOf } from "./helpers.ts";

const completeSimpleMock = vi.fn();

vi.mock("@earendil-works/pi-ai/compat", () => ({
  completeSimple: (...args: unknown[]) => completeSimpleMock(...args),
}));

const assistantMessage = (
  text: string,
  overrides: Partial<AssistantMessage> = {},
): AssistantMessage =>
  ({
    role: "assistant",
    content: [{ type: "text", text }],
    api: "anthropic",
    provider: "anthropic",
    model: "model",
    usage: {},
    stopReason: "stop",
    timestamp: 0,
    ...overrides,
  }) as AssistantMessage;

const makeLogger = (): Logger => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return Object.assign(logger, { child: () => logger }) as unknown as Logger;
};

/** The provider options of the n-th call the mocked `completeSimple` received. */
const providerOptions = (call = 0): unknown => completeSimpleMock.mock.calls[call]?.[2];

/** A completion's context, as far as the cases read it: the messages it was given. */
interface CompletionContext {
  messages: { content: { text: string }[] }[];
}

/** A call the mocked `completeSimple` received: its model, context and options. */
type CompleteCall = [unknown, CompletionContext, unknown];

/** The n-th call the mocked `completeSimple` received. */
const completeCall = (call = 0): CompleteCall => callAt<CompleteCall>(completeSimpleMock, call);

/** The text of the only user message in the n-th call. */
const userTextOf = (call = 0): string => {
  const text = completeCall(call)[1].messages[0]?.content[0]?.text;
  if (text == null) throw new Error(`completion call ${call} carries no user text`);
  return text;
};

interface ManagerStub {
  manager: AgentManager;
  resolve: ReturnType<typeof vi.fn>;
  apiKeyFor: ReturnType<typeof vi.fn>;
  open: ReturnType<typeof vi.fn>;
  getDefaultThinkingLevel: ReturnType<typeof vi.fn>;
  /** pi's `ModelRegistry.classify`, as `choose` reaches it through the manager. */
  classify: ReturnType<typeof vi.fn>;
  /** The manager's job resolver, as `runJob` reaches it. */
  jobResolver: Pick<ClassifierJobs, "resolve">;
}

const makeManager = (
  overrides: {
    resolve?: {
      model: { provider: string; id: string };
      thinkingLevel?: ThinkingLevel;
      fromPiDefaults: boolean;
    };
    apiKey?: string | undefined;
    /** pi's default thinking level; omitted when the settings hold none. */
    defaultThinkingLevel?: ThinkingLevel;
    open?: ReturnType<typeof vi.fn>;
    /** A job resolver of the case's own, a real `ClassifierJobs` included; else a stub. */
    classifierJobs?: Pick<ClassifierJobs, "resolve">;
  } = {},
): ManagerStub => {
  const resolve = vi.fn(
    () =>
      overrides.resolve ?? {
        model: { provider: "anthropic", id: "model-x" },
        fromPiDefaults: false,
      },
  );

  const apiKeyFor = vi.fn(async () => overrides.apiKey);

  const open = overrides.open ?? vi.fn();

  const getDefaultThinkingLevel = vi.fn(() => overrides.defaultThinkingLevel);

  const classify = vi.fn();

  const jobResolver = overrides.classifierJobs ?? { resolve: vi.fn() };

  const manager = {
    tiers: { resolve },
    apiKeyFor,
    open,
    settingsManager: { getDefaultThinkingLevel },
    modelRegistry: { classify },
    classifierJobs: jobResolver,
  } as unknown as AgentManager;

  return { manager, resolve, apiKeyFor, open, getDefaultThinkingLevel, classify, jobResolver };
};

const GRANT_SESSION_TOOLS = [
  { name: "read" },
  { name: "grep" },
  { name: "find" },
  { name: "ls" },
  { name: "web_search" },
];

// --- Fixtures of the job primitives: entries as `ClassifierJobs` resolves them ---

const glm = { provider: "zai", id: "glm-5.4" };
const claude = { provider: "anthropic", id: "claude-opus-4-5" };

const CHOICE_ANSWER: ClassifierChoiceAnswer = {
  type: "choice",
  choice: "research",
  probabilities: { none: 0.12, research: 0.88 },
  confidence: 0.88,
};

/** A `registry.classify` result: the choice answer, unless `overrides` say otherwise. */
const classifyResult = (overrides: Partial<ClassifierResult> = {}): ClassifierResult => ({
  api: "typesafe-system-one",
  provider: "typesafe",
  model: "jev-latest",
  answers: { decision: CHOICE_ANSWER },
  stopReason: "stop",
  timestamp: 0,
  ...overrides,
});

const CHOICE_REQUEST: ChoiceRequest = {
  state: { conversation: "[User]: anything planned?", latest_user_message: "Book a flight" },
  question: {
    instructions: "Decide which skill is worth loading for the latest message.",
    criteria: { none: "No skill is clearly relevant", travel: "Books flights and stays" },
  },
};

/** What a call reached pi's `classify` as: the model, the context and the options. */
type ClassifyCall = [ClassifierJobEntry["model"], ClassifierContext, ClassifierOptions];

/** The n-th call that reached pi's `classify`. */
const classifyCall = (classify: ReturnType<typeof vi.fn>, call = 0): ClassifyCall =>
  callAt<ClassifyCall>(classify, call);

/** A fake in-memory session exposing the source-agnostic primitives the grant path leans on. */
const makeGrantSession = (messages: AssistantMessage[] = []) => {
  const getAllTools = vi.fn(() => GRANT_SESSION_TOOLS);
  const setActiveToolsByName = vi.fn();
  const prompt = vi.fn(async () => undefined);
  const dispose = vi.fn();
  const session = { prompt, dispose, getAllTools, setActiveToolsByName, messages };
  return {
    session: session as unknown as AgentSession,
    getAllTools,
    setActiveToolsByName,
    prompt,
    dispose,
  };
};

describe("lastAssistantText", () => {
  it("returns the joined text of the last assistant message", () => {
    const messages = [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      assistantMessage("first"),
      {
        role: "assistant",
        content: [
          { type: "text", text: "a" },
          { type: "thinking", text: "ignored" },
          { type: "text", text: "b" },
        ],
      },
    ];

    expect(lastAssistantText(messages as never)).toBe("ab");
  });

  it("skips trailing non-assistant messages", () => {
    const messages = [assistantMessage("kept"), { role: "toolResult" }];

    expect(lastAssistantText(messages as never)).toBe("kept");
  });

  it("skips null entries in the log", () => {
    const messages = [null, assistantMessage("after-null")];

    expect(lastAssistantText(messages as never)).toBe("after-null");
  });

  it("returns empty string when there is no assistant message", () => {
    expect(lastAssistantText([{ role: "user" }] as never)).toBe("");
    expect(lastAssistantText([])).toBe("");
  });
});

describe("SideRunner.complete", () => {
  beforeEach(() => {
    completeSimpleMock.mockReset();
  });

  it("passes system prompt and api key, and returns the assistant text", async () => {
    completeSimpleMock.mockResolvedValue(assistantMessage("done"));

    const { manager, apiKeyFor } = makeManager({ apiKey: "secret-key" });
    const runner = new SideRunner(manager, makeLogger());

    const result = await runner.complete({ system: "be brief", user: "question" });

    expect(result).toBe("done");
    expect(apiKeyFor).toHaveBeenCalledWith("anthropic");

    const [model, context, options] = completeSimpleMock.mock.calls[0];
    expect(model).toEqual({ provider: "anthropic", id: "model-x" });
    expect(context.systemPrompt).toBe("be brief");
    expect(context.messages[0]).toMatchObject({
      role: "user",
      content: [{ type: "text", text: "question" }],
    });
    expect(options).toEqual({ apiKey: "secret-key" });
  });

  it("omits the system prompt and api-key options when neither is provided", async () => {
    completeSimpleMock.mockResolvedValue(assistantMessage("ok"));

    const { manager } = makeManager({ apiKey: undefined });
    const runner = new SideRunner(manager, makeLogger());

    await runner.complete({ user: "just user" });

    const [, context, options] = completeSimpleMock.mock.calls[0];
    expect(context.systemPrompt).toBeUndefined();
    expect(options).toBeUndefined();
  });

  it("forwards maxTokens, temperature, and an abort signal to the provider", async () => {
    completeSimpleMock.mockResolvedValue(assistantMessage("ok"));

    const { manager } = makeManager({ apiKey: "secret-key" });
    const runner = new SideRunner(manager, makeLogger());
    const controller = new AbortController();

    await runner.complete({
      user: "u",
      maxTokens: 128,
      temperature: 0.2,
      signal: controller.signal,
    });

    expect(completeSimpleMock.mock.calls[0][2]).toEqual({
      apiKey: "secret-key",
      maxTokens: 128,
      temperature: 0.2,
      signal: controller.signal,
    });
  });

  it("passes the tier's suffix as the reasoning level", async () => {
    completeSimpleMock.mockResolvedValue(assistantMessage("ok"));

    // A default is set too: the suffix wins over it.
    const { manager } = makeManager({
      resolve: {
        model: { provider: "zai", id: "glm-5.4" },
        thinkingLevel: "low",
        fromPiDefaults: false,
      },
      defaultThinkingLevel: "high",
    });
    const runner = new SideRunner(manager, makeLogger());

    await runner.complete({ user: "u", tier: "classifier" });

    expect(providerOptions()).toEqual({ reasoning: "low" });
  });

  it("passes pi's default thinking level when the tier has no suffix", async () => {
    completeSimpleMock.mockResolvedValue(assistantMessage("ok"));

    const { manager } = makeManager({ defaultThinkingLevel: "high" });
    const runner = new SideRunner(manager, makeLogger());

    await runner.complete({ user: "u" });

    expect(providerOptions()).toEqual({ reasoning: "high" });
  });

  it("sets no reasoning option when there is no suffix and no default", async () => {
    completeSimpleMock.mockResolvedValue(assistantMessage("ok"));

    const { manager } = makeManager({ apiKey: "secret-key" });
    const runner = new SideRunner(manager, makeLogger());

    await runner.complete({ user: "u" });

    const options = providerOptions();
    expect(options).toEqual({ apiKey: "secret-key" });
    expect(options).not.toHaveProperty("reasoning");
  });

  it("logs a debug line when the tier falls back to a pi default", async () => {
    completeSimpleMock.mockResolvedValue(assistantMessage("ok"));

    const log = makeLogger();
    const { manager } = makeManager({
      resolve: { model: { provider: "openai", id: "gpt" }, fromPiDefaults: true },
    });
    const runner = new SideRunner(manager, log);

    await runner.complete({ user: "u", tier: "processor" });

    expect(log.debug).toHaveBeenCalledWith(
      { tier: "processor", model: "openai/gpt" },
      "tier unset — using pi default model",
    );
  });

  it("throws when the completion stops with an error reason", async () => {
    completeSimpleMock.mockResolvedValue(
      assistantMessage("", { stopReason: "error", errorMessage: "boom" }),
    );

    const { manager } = makeManager();
    const runner = new SideRunner(manager, makeLogger());

    await expect(runner.complete({ user: "u" })).rejects.toThrow("side completion failed: boom");
  });

  it("falls back to the stop reason when no error message is present on abort", async () => {
    completeSimpleMock.mockResolvedValue(assistantMessage("", { stopReason: "aborted" }));

    const { manager } = makeManager();
    const runner = new SideRunner(manager, makeLogger());

    await expect(runner.complete({ user: "u" })).rejects.toThrow("side completion failed: aborted");
  });
});

describe("SideRunner.run", () => {
  it("opens an isolated bare in-memory session with an explicit tool allowlist", async () => {
    const dispose = vi.fn();
    const prompt = vi.fn(async () => undefined);
    const session = { prompt, dispose, messages: [assistantMessage("result text")] };
    const open = vi.fn(async () => session as unknown as AgentSession);

    const { manager } = makeManager({ open });
    const runner = new SideRunner(manager, makeLogger());

    const custom = [{ name: "myTool" }] as never;
    const result = await runner.run({
      prompt: "go",
      system: "sys",
      tools: ["read"],
      customTools: custom,
      model: "anthropic/claude",
      isolatePrompt: true,
    });

    expect(result).toEqual({ text: "result text" });
    expect(prompt).toHaveBeenCalledWith("go");
    expect(dispose).toHaveBeenCalledOnce();

    const opts = open.mock.calls[0][0];
    expect(opts).toMatchObject({
      inMemory: true,
      bare: true,
      tier: "processor",
      model: "anthropic/claude",
      isolatePrompt: true,
      systemPrompt: "sys",
    });
    expect(opts.tools).toEqual(["read", "myTool"]);
    expect(opts.customTools).toBe(custom);
    expect(opts.bindBackgroundFactories).toBeUndefined();
    // Neither skill-loading option leaks into the default call (an always-set key fails here).
    expect(opts).not.toHaveProperty("skillPaths");
    expect(opts).not.toHaveProperty("forceLoadSkills");
  });

  it("forwards skillPaths and forceLoadSkills to the session when set", async () => {
    const dispose = vi.fn();
    const prompt = vi.fn(async () => undefined);
    const session = { prompt, dispose, messages: [assistantMessage("ok")] };
    const open = vi.fn(async () => session as unknown as AgentSession);

    const { manager } = makeManager({ open });
    const runner = new SideRunner(manager, makeLogger());

    await runner.run({
      prompt: "go",
      skillPaths: ["/guides"],
      forceLoadSkills: ["skill-authoring"],
    });

    const opts = open.mock.calls[0][0];
    expect(opts.skillPaths).toEqual(["/guides"]);
    expect(opts.forceLoadSkills).toEqual(["skill-authoring"]);
  });

  it("binds background factories without a tool allowlist and uses defaults", async () => {
    const session = { prompt: vi.fn(async () => undefined), dispose: vi.fn(), messages: [] };
    const open = vi.fn(async () => session as unknown as AgentSession);

    const { manager } = makeManager({ open });
    const runner = new SideRunner(manager, makeLogger());

    const result = await runner.run({ prompt: "go", backgroundExtensions: true });

    expect(result).toEqual({ text: "" });

    const opts = open.mock.calls[0][0];
    expect(opts.bindBackgroundFactories).toBe(true);
    expect(opts.tools).toBeUndefined();
    expect(opts.customTools).toBeUndefined();
    expect(opts.systemPrompt).toBeUndefined();
    expect(opts.isolatePrompt).toBeUndefined();
    expect(opts.model).toBeUndefined();
  });

  it("disposes the session even when the prompt throws", async () => {
    const dispose = vi.fn();
    const session = {
      prompt: vi.fn(async () => {
        throw new Error("prompt blew up");
      }),
      dispose,
      messages: [],
    };
    const open = vi.fn(async () => session as unknown as AgentSession);

    const { manager } = makeManager({ open });
    const runner = new SideRunner(manager, makeLogger());

    await expect(runner.run({ prompt: "go" })).rejects.toThrow("prompt blew up");
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("grants a resolved extension tool alongside the built-ins", async () => {
    const { session, getAllTools, setActiveToolsByName, prompt, dispose } = makeGrantSession([
      assistantMessage("researched"),
    ]);
    const open = vi.fn(async () => session);

    const { manager } = makeManager({ open });
    const runner = new SideRunner(manager, makeLogger());

    const result = await runner.run({
      prompt: "go",
      tools: ["read"],
      extensionTools: ["web_search"],
    });

    expect(result).toEqual({ text: "researched" });

    const opts = open.mock.calls[0][0];
    expect(opts).toMatchObject({
      inMemory: true,
      bare: true,
      bindSubagentFactories: true,
    });
    // NO `tools` allowlist — bound factory tools must register and enumerate.
    expect(opts.tools).toBeUndefined();
    expect(opts.bindBackgroundFactories).toBeUndefined();

    expect(getAllTools).toHaveBeenCalledOnce();
    expect(setActiveToolsByName).toHaveBeenCalledWith(["read", "web_search"]);
    expect(prompt).toHaveBeenCalledWith("go");
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("throws before the prompt when an extension tool does not resolve, listing grantables", async () => {
    const { session, getAllTools, setActiveToolsByName, prompt, dispose } = makeGrantSession();
    const open = vi.fn(async () => session);

    const { manager } = makeManager({ open });
    const runner = new SideRunner(manager, makeLogger());

    let caught: unknown;
    try {
      await runner.run({ prompt: "go", extensionTools: ["web_srch"] });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toMatch(/web_srch/);
    // Lists the grantable (non-builtin) names, not the built-ins.
    expect(message).toContain("web_search");
    expect(message).not.toContain("grep");

    expect(getAllTools).toHaveBeenCalledOnce();
    expect(prompt).not.toHaveBeenCalled();
    expect(setActiveToolsByName).not.toHaveBeenCalled();
    // Disposes the session even when validation throws.
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("fails the whole request when only some extension tools resolve", async () => {
    const { session, setActiveToolsByName, prompt, dispose } = makeGrantSession();
    const open = vi.fn(async () => session);

    const { manager } = makeManager({ open });
    const runner = new SideRunner(manager, makeLogger());

    await expect(
      runner.run({ prompt: "go", extensionTools: ["web_search", "web_srch"] }),
    ).rejects.toThrow(/web_srch/);

    expect(prompt).not.toHaveBeenCalled();
    expect(setActiveToolsByName).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("treats an empty extensionTools array like omitting it (built-in allowlist path)", async () => {
    const { session, getAllTools, setActiveToolsByName, prompt, dispose } = makeGrantSession();
    const open = vi.fn(async () => session);

    const { manager } = makeManager({ open });
    const runner = new SideRunner(manager, makeLogger());

    await runner.run({ prompt: "go", tools: ["read"], extensionTools: [] });

    const opts = open.mock.calls[0][0];
    expect(opts.tools).toEqual(["read"]);
    expect(opts.bindSubagentFactories).toBeUndefined();
    expect(opts.bindBackgroundFactories).toBeUndefined();
    // Never the grant path — and never "no tools".
    expect(getAllTools).not.toHaveBeenCalled();
    expect(setActiveToolsByName).not.toHaveBeenCalled();
    expect(prompt).toHaveBeenCalledWith("go");
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("omitting extensionTools keeps the built-in allowlist path (regression)", async () => {
    const { session, getAllTools, setActiveToolsByName } = makeGrantSession();
    const open = vi.fn(async () => session);

    const { manager } = makeManager({ open });
    const runner = new SideRunner(manager, makeLogger());

    const custom = [{ name: "myTool" }] as never;
    await runner.run({ prompt: "go", tools: ["read"], customTools: custom });

    const opts = open.mock.calls[0][0];
    expect(opts.tools).toEqual(["read", "myTool"]);
    expect(opts.bindSubagentFactories).toBeUndefined();
    expect(getAllTools).not.toHaveBeenCalled();
    expect(setActiveToolsByName).not.toHaveBeenCalled();
  });
});

describe("SideRunner.openBackgroundSession", () => {
  it("opens a persistent session binding background factories", async () => {
    const session = {} as AgentSession;
    const open = vi.fn(async () => session);

    const { manager } = makeManager({ open });
    const runner = new SideRunner(manager, makeLogger());

    const custom = [{ name: "t" }] as never;
    const out = await runner.openBackgroundSession({
      system: "sys",
      customTools: custom,
      sessionFile: "/path/session.json",
      tier: "processor",
    });

    expect(out).toBe(session);
    expect(open).toHaveBeenCalledWith({
      tier: "processor",
      bindBackgroundFactories: true,
      systemPrompt: "sys",
      customTools: custom,
      sessionFile: "/path/session.json",
    });
  });

  it("omits the session file when none is given", async () => {
    const open = vi.fn(async () => ({}) as AgentSession);

    const { manager } = makeManager({ open });
    const runner = new SideRunner(manager, makeLogger());

    await runner.openBackgroundSession({ system: "sys", customTools: [] });

    expect(open.mock.calls[0][0]).not.toHaveProperty("sessionFile");
  });
});

describe("SideRunner.classify", () => {
  beforeEach(() => {
    completeSimpleMock.mockReset();
  });

  const schema = Type.Object({ label: Type.String() });

  it("parses fenced JSON on the first attempt", async () => {
    completeSimpleMock.mockResolvedValue(assistantMessage('```json\n{"label":"a"}\n```'));

    const { manager } = makeManager();
    const runner = new SideRunner(manager, makeLogger());

    expect(await runner.classify({ system: "s", user: "u", schema })).toEqual({ label: "a" });
    expect(completeSimpleMock).toHaveBeenCalledOnce();
  });

  it("extracts a bare JSON object when not fenced", async () => {
    completeSimpleMock.mockResolvedValue(assistantMessage('prefix {"label":"b"} suffix'));

    const { manager } = makeManager();
    const runner = new SideRunner(manager, makeLogger());

    expect(await runner.classify({ system: "s", user: "u", schema })).toEqual({ label: "b" });
  });

  it("retries once with a reminder when the first parse fails, then succeeds", async () => {
    completeSimpleMock
      .mockResolvedValueOnce(assistantMessage("not json at all"))
      .mockResolvedValueOnce(assistantMessage('{"label":"c"}'));

    const log = makeLogger();
    const { manager } = makeManager();
    const runner = new SideRunner(manager, log);

    expect(await runner.classify({ system: "s", user: "u", schema })).toEqual({ label: "c" });
    expect(completeSimpleMock).toHaveBeenCalledTimes(2);
    expect(log.debug).toHaveBeenCalledWith(
      { err: expect.any(SyntaxError) },
      "classification parse failed — retrying once",
    );

    const retryContext = completeSimpleMock.mock.calls[1][1];
    expect(retryContext.messages[0].content[0].text).toContain("output ONLY the JSON object");
  });

  it("propagates the error when the retry also fails", async () => {
    completeSimpleMock.mockResolvedValue(assistantMessage("never valid json"));

    const { manager } = makeManager();
    const runner = new SideRunner(manager, makeLogger());

    await expect(runner.classify({ system: "s", user: "u", schema })).rejects.toBeInstanceOf(Error);
    expect(completeSimpleMock).toHaveBeenCalledTimes(2);
  });

  // Parsing the JSON is not enough: the reply is then checked against the schema by Tachikoma's
  // own `parseWithSchema`, so a well-formed reply with the wrong shape takes the same retry path.
  it("retries once when the reply is valid JSON that fails the schema, then succeeds", async () => {
    completeSimpleMock
      .mockResolvedValueOnce(assistantMessage("{}"))
      .mockResolvedValueOnce(assistantMessage('{"label":"d"}'));

    const log = makeLogger();
    const { manager } = makeManager();
    const runner = new SideRunner(manager, log);

    expect(await runner.classify({ system: "s", user: "u", schema })).toEqual({ label: "d" });
    expect(completeSimpleMock).toHaveBeenCalledTimes(2);
    expect(log.debug).toHaveBeenCalledWith(
      { err: expect.any(ConfigError) },
      "classification parse failed — retrying once",
    );
  });

  it("rejects with ConfigError when both replies fail the schema", async () => {
    completeSimpleMock.mockResolvedValue(assistantMessage("{}"));

    const { manager } = makeManager();
    const runner = new SideRunner(manager, makeLogger());

    const rejection = runner.classify({ system: "s", user: "u", schema });

    await expect(rejection).rejects.toBeInstanceOf(ConfigError);
    await expect(rejection).rejects.toThrow(
      new Error("Invalid classification output:\n  /: must have required properties label"),
    );
    expect(completeSimpleMock).toHaveBeenCalledTimes(2);
  });

  it("applies classification defaults (maxTokens 256, temperature 0) to the provider call", async () => {
    completeSimpleMock.mockResolvedValue(assistantMessage('{"label":"a"}'));

    const { manager } = makeManager();
    const runner = new SideRunner(manager, makeLogger());

    await runner.classify({ system: "s", user: "u", schema });

    expect(completeSimpleMock.mock.calls[0][2]).toMatchObject({ maxTokens: 256, temperature: 0 });
  });

  it("classify forwards the level of its tier", async () => {
    completeSimpleMock.mockResolvedValue(assistantMessage('{"label":"a"}'));

    const { manager } = makeManager({
      resolve: {
        model: { provider: "anthropic", id: "model-x" },
        thinkingLevel: "low",
        fromPiDefaults: false,
      },
    });
    const runner = new SideRunner(manager, makeLogger());

    await runner.classify({ system: "s", user: "u", schema });

    expect(providerOptions()).toEqual({
      maxTokens: 256,
      temperature: 0,
      reasoning: "low",
    });
  });

  // A job's chat entry runs this call on its own model. `retry` is the job runner's switch: an
  // entry that is not the last makes one attempt, because the next entry is its retry.
  it("makes one request for an entry that is not the last", async () => {
    completeSimpleMock.mockResolvedValue(assistantMessage("not json at all"));

    const { manager } = makeManager();
    const runner = new SideRunner(manager, makeLogger());

    const rejection = runner.classify({
      system: "s",
      user: "u",
      schema,
      entry: chatEntry("zai/glm-5.4"),
      retry: false,
    });

    await expect(rejection).rejects.toBeInstanceOf(SyntaxError);
    // One request, carrying neither a second attempt nor the reminder one would add.
    expect(completeSimpleMock).toHaveBeenCalledOnce();
    expect(userTextOf()).toBe("u");
  });

  it("retries once for the last entry, as today", async () => {
    completeSimpleMock
      .mockResolvedValueOnce(assistantMessage("not json at all"))
      .mockResolvedValueOnce(assistantMessage('{"label":"last"}'));

    const { manager } = makeManager();
    const runner = new SideRunner(manager, makeLogger());

    expect(
      await runner.classify({
        system: "s",
        user: "u",
        schema,
        entry: chatEntry("zai/glm-5.4"),
        retry: true,
      }),
    ).toEqual({ label: "last" });
    expect(completeSimpleMock).toHaveBeenCalledTimes(2);
    expect(userTextOf(1)).toContain("output ONLY the JSON object");

    // A caller that names no entry and no switch keeps the same call.
    completeSimpleMock
      .mockResolvedValueOnce(assistantMessage("not json at all"))
      .mockResolvedValueOnce(assistantMessage('{"label":"default"}'));

    expect(await runner.classify({ system: "s", user: "u", schema })).toEqual({ label: "default" });
    expect(completeSimpleMock).toHaveBeenCalledTimes(4);
  });

  it("reports a blank reply as an empty reply", async () => {
    completeSimpleMock.mockResolvedValue(assistantMessage("  \n"));

    const log = makeLogger();
    const { manager } = makeManager();
    const runner = new SideRunner(manager, log);

    const rejection = runner.classify({ system: "s", user: "u", schema });

    const error = await rejectionOf(rejection);
    expect(error).toBeInstanceOf(JobReplyError);
    expect(error).toMatchObject({ message: "empty reply" });
    // A blank reply is a failure like any other: still retried by default.
    expect(completeSimpleMock).toHaveBeenCalledTimes(2);
    expect(log.debug).toHaveBeenCalledWith(
      { err: expect.any(JobReplyError) },
      "classification parse failed — retrying once",
    );
    expect(log.warn).toHaveBeenCalledOnce();
  });

  it("runs on the entry's model without resolving a tier", async () => {
    completeSimpleMock.mockResolvedValue(assistantMessage('{"label":"a"}'));

    // The tier would answer with another model, and pi's default is another level.
    const { manager, resolve, apiKeyFor } = makeManager({
      resolve: { model: claude, fromPiDefaults: false },
      apiKey: "secret-key",
      defaultThinkingLevel: "high",
    });
    const runner = new SideRunner(manager, makeLogger());

    await runner.classify({ system: "s", user: "u", schema, entry: chatEntry("zai/glm-5.4:low") });

    const [model, , options] = completeCall();
    expect(model).toEqual(glm);
    // The entry's own level wins over pi's default, as a tier's suffix does.
    expect(options).toEqual({
      apiKey: "secret-key",
      maxTokens: 256,
      temperature: 0,
      reasoning: "low",
    });
    expect(resolve).not.toHaveBeenCalled();
    expect(apiKeyFor).toHaveBeenCalledWith("zai");
  });

  it("names the model on its lines, and a tier only when the call came through one", async () => {
    completeSimpleMock.mockResolvedValue(assistantMessage("ok"));
    const log = makeLogger();
    const runner = new SideRunner(makeManager().manager, log);

    await runner.complete({ user: "u", entry: chatEntry("zai/glm-5.4:low") });

    // Through an entry there is no tier to name: every line carries the model alone.
    expect(log.debug).toHaveBeenCalledTimes(2);
    expect(log.debug).toHaveBeenNthCalledWith(
      1,
      { model: "zai/glm-5.4" },
      "side completion starting",
    );
    expect(log.debug).toHaveBeenNthCalledWith(
      2,
      { model: "zai/glm-5.4", durationMs: expect.any(Number) },
      "side completion finished",
    );

    completeSimpleMock.mockResolvedValue(
      assistantMessage("", { stopReason: "error", errorMessage: "boom" }),
    );
    const failedLog = makeLogger();
    await rejectionOf(
      new SideRunner(makeManager().manager, failedLog).complete({
        user: "u",
        entry: chatEntry("zai/glm-5.4"),
      }),
    );
    expect(failedLog.warn).toHaveBeenCalledWith(
      { model: "zai/glm-5.4", stopReason: "error", errorMessage: "boom" },
      "side completion failed",
    );

    // A classification through an entry leaves the tier out of its own line as well.
    completeSimpleMock.mockResolvedValue(assistantMessage("not json"));
    const classifyLog = makeLogger();
    await rejectionOf(
      new SideRunner(makeManager().manager, classifyLog).classify({
        system: "s",
        user: "u",
        schema,
        entry: chatEntry("zai/glm-5.4"),
      }),
    );
    expect(classifyLog.warn).toHaveBeenCalledWith(
      { err: expect.any(String) },
      "classification failed after retry",
    );

    // Through a tier, each of the three lines names it beside what it names anyway.
    completeSimpleMock.mockResolvedValue(assistantMessage("ok"));
    const tierLog = makeLogger();
    const tierRunner = new SideRunner(makeManager().manager, tierLog);

    await tierRunner.complete({ user: "u" });

    expect(tierLog.debug).toHaveBeenNthCalledWith(
      1,
      { tier: "processor", model: "anthropic/model-x" },
      "side completion starting",
    );
    expect(tierLog.debug).toHaveBeenNthCalledWith(
      2,
      { tier: "processor", model: "anthropic/model-x", durationMs: expect.any(Number) },
      "side completion finished",
    );

    completeSimpleMock.mockResolvedValue(
      assistantMessage("", { stopReason: "error", errorMessage: "boom" }),
    );
    await rejectionOf(tierRunner.complete({ user: "u" }));

    expect(tierLog.warn).toHaveBeenCalledWith(
      { tier: "processor", model: "anthropic/model-x", stopReason: "error", errorMessage: "boom" },
      "side completion failed",
    );

    completeSimpleMock.mockResolvedValue(assistantMessage("not json"));
    await rejectionOf(tierRunner.classify({ system: "s", user: "u", schema }));

    expect(tierLog.warn).toHaveBeenCalledWith(
      { err: expect.any(String), tier: "classifier" },
      "classification failed after retry",
    );
  });

  it("forwards an abort signal and skips the retry once already aborted", async () => {
    completeSimpleMock.mockResolvedValue(assistantMessage("not json"));

    const { manager } = makeManager();
    const runner = new SideRunner(manager, makeLogger());
    const controller = new AbortController();
    controller.abort();

    await expect(
      runner.classify({ system: "s", user: "u", schema, signal: controller.signal }),
    ).rejects.toBeInstanceOf(Error);
    // Aborted → no second attempt.
    expect(completeSimpleMock).toHaveBeenCalledOnce();
  });
});

describe("extractJson", () => {
  it("returns the contents of a fenced json block", () => {
    expect(extractJson('```json\n{"a":1}\n```')).toBe('{"a":1}');
  });

  it("extracts the first balanced object, ignoring trailing prose", () => {
    expect(extractJson('{"skills":[]} no skills needed here')).toBe('{"skills":[]}');
  });

  it("extracts only the first of two concatenated objects", () => {
    expect(extractJson('{"a":1}{"b":2}')).toBe('{"a":1}');
  });

  it("ignores braces that appear inside string values", () => {
    expect(extractJson('{"a":"}{"}')).toBe('{"a":"}{"}');
  });

  it("handles nested objects with surrounding prose", () => {
    expect(extractJson('prefix {"a":{"b":1}} suffix')).toBe('{"a":{"b":1}}');
  });

  it("falls back to the remainder when braces are unbalanced", () => {
    expect(extractJson('{"a":1')).toBe('{"a":1');
  });

  it("returns trimmed text when there is no object at all", () => {
    expect(extractJson("  no json here  ")).toBe("no json here");
  });
});

describe("SideRunner.choose", () => {
  const build = () => {
    const { manager, classify } = makeManager();
    const log = makeLogger();
    return { runner: new SideRunner(manager, log), classify, log };
  };

  it("passes maxRetries 0 unless the entry is last", async () => {
    const { runner, classify } = build();
    classify.mockResolvedValue(classifyResult());

    await runner.choose(jevEntry, CHOICE_REQUEST, { isLast: false });
    await runner.choose(jevEntry, CHOICE_REQUEST, { isLast: true });

    // An entry that is not the last makes one request; pi-ai's default is up to three.
    expect(classifyCall(classify, 0)[2]).toEqual({ maxRetries: 0 });
    expect(classifyCall(classify, 1)[2]).toEqual({});
  });

  it("passes the signal", async () => {
    const { runner, classify } = build();
    classify.mockResolvedValue(classifyResult());
    const controller = new AbortController();

    await runner.choose(jevEntry, CHOICE_REQUEST, { isLast: false, signal: controller.signal });
    await runner.choose(jevEntry, CHOICE_REQUEST, { isLast: true, signal: controller.signal });
    await runner.choose(jevEntry, CHOICE_REQUEST, { isLast: true });

    expect(classifyCall(classify, 0)[2]).toEqual({ maxRetries: 0, signal: controller.signal });
    expect(classifyCall(classify, 1)[2]).toEqual({ signal: controller.signal });
    // A call with no signal passes none.
    expect(classifyCall(classify, 2)[2]).toEqual({});
  });

  it("returns the chosen key with its probabilities", async () => {
    const { runner, classify } = build();
    classify.mockResolvedValue(classifyResult());

    const answer = await runner.choose(jevEntry, CHOICE_REQUEST, { isLast: false });

    expect(answer).toEqual({
      choice: "research",
      probabilities: { none: 0.12, research: 0.88 },
      confidence: 0.88,
    });
    // The entry's model, the request's state, and one choice question keyed "decision".
    const [model, context, options] = classifyCall(classify);
    expect(model).toBe(jevEntry.model);
    expect(context).toEqual({
      state: CHOICE_REQUEST.state,
      questions: { decision: { type: "choice", ...CHOICE_REQUEST.question } },
    });
    expect(options).toEqual({ maxRetries: 0 });
  });

  it("throws on an error stop reason with the provider's message", async () => {
    const providerMessage = 'System One API error (401): {"error":"unauthorized"}';
    const { runner, classify, log } = build();
    classify.mockResolvedValue(
      classifyResult({ answers: {}, stopReason: "error", errorMessage: providerMessage }),
    );

    const error = await rejectionOf(runner.choose(jevEntry, CHOICE_REQUEST, { isLast: false }));

    // pi's message as pi words it: the runner's log line adds the vocabulary around it.
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ message: providerMessage });
    // A failed call is one debug line: the runner owns the warn line of a hand-over.
    expect(log.debug).toHaveBeenCalledOnce();
    expect(log.debug).toHaveBeenCalledWith(
      { model: "typesafe/jev-latest", stopReason: "error", errorMessage: providerMessage },
      "classifier call failed",
    );
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("throws when the answer is missing", async () => {
    const { runner, classify, log } = build();
    classify.mockResolvedValue(classifyResult({ answers: {} }));

    const error = await rejectionOf(runner.choose(jevEntry, CHOICE_REQUEST, { isLast: true }));

    const missing = 'no answer to the question "decision"';
    expect(error).toMatchObject({ message: missing });
    expect(log.debug).toHaveBeenCalledWith(
      { model: "typesafe/jev-latest", stopReason: "stop", errorMessage: missing },
      "classifier call failed",
    );
    expect(log.warn).not.toHaveBeenCalled();

    // An answer of another type is no answer to a choice question.
    const scored = classifyResult({
      answers: { decision: { type: "score", score: 1, confidence: 1 } },
    });
    classify.mockResolvedValue(scored);

    expect(
      await rejectionOf(runner.choose(jevEntry, CHOICE_REQUEST, { isLast: true })),
    ).toMatchObject({
      message: missing,
    });
  });
});

describe("SideRunner.runJob", () => {
  beforeEach(() => {
    completeSimpleMock.mockReset();
  });

  it("resolves the job and runs its entries with the runner's log", async () => {
    const first = chatEntry("zai/glm-5.4:low");
    const second = chatEntry("anthropic/claude-opus-4-5");
    const resolve = vi.fn<ClassifierJobs["resolve"]>(() => [first, second]);
    const { manager } = makeManager({ classifierJobs: { resolve } });
    const log = makeLogger();
    const runner = new SideRunner(manager, log);
    const shapes = {
      chat: vi
        .fn<JobShapes<string>["chat"]>()
        .mockRejectedValueOnce(new Error("side completion failed: 503"))
        .mockResolvedValueOnce("shift"),
      classifier: vi.fn<JobShapes<string>["classifier"]>(),
    };

    const result = await runner.runJob("topicShift", shapes);

    expect(result).toBe("shift");
    // The list is resolved for this job, at the call.
    expect(resolve).toHaveBeenCalledOnce();
    expect(resolve).toHaveBeenCalledWith("topicShift");
    expect(shapes.chat.mock.calls.map(([entry]) => entry.ref)).toEqual([
      "zai/glm-5.4:low",
      "anthropic/claude-opus-4-5",
    ]);
    // The hand-over is the runner's one warn line, on this side runner's own logger.
    expect(log.warn).toHaveBeenCalledOnce();
    expect(log.warn).toHaveBeenCalledWith(
      {
        job: "topicShift",
        failed: [{ ref: "zai/glm-5.4:low", reason: "provider error: side completion failed: 503" }],
        handledBy: "anthropic/claude-opus-4-5",
        attempts: 2,
        durationMs: expect.any(Number),
      },
      "classification job used a later entry",
    );
  });

  it("hands a signal to every attempt of the call", async () => {
    const entries = [chatEntry("zai/glm-5.4"), chatEntry("anthropic/claude-opus-4-5")];
    const { manager } = makeManager({ classifierJobs: { resolve: () => entries } });
    const runner = new SideRunner(manager, makeLogger());
    // The first entry fails on the first call, so that call runs both attempts.
    const shapes = {
      chat: vi
        .fn<JobShapes<string>["chat"]>()
        .mockRejectedValueOnce(new Error("down"))
        .mockResolvedValue("shift"),
      classifier: vi.fn<JobShapes<string>["classifier"]>(),
    };
    const controller = new AbortController();

    await runner.runJob("topicShift", shapes, { signal: controller.signal });
    await runner.runJob("topicShift", shapes);

    expect(shapes.chat.mock.calls.map(([, context]) => context)).toEqual([
      { isLast: false, signal: controller.signal },
      { isLast: true, signal: controller.signal },
      // A call with no signal gives its shapes none.
      { isLast: false, signal: undefined },
    ]);
  });

  it("an unusable first entry makes no call and the warn names the suffix", async () => {
    // The real resolver over a registry that knows both models: the first reference names a
    // classifier-type model with a thinking level, which no call can use.
    const registry = {
      find: vi.fn((provider: string, id: string) =>
        id === "glm-5.4" ? { provider, id } : undefined,
      ),
      findOfType: vi.fn((type: string, provider: string, id: string) =>
        type === "classifier" && id === "jev-latest"
          ? { provider, id, type: "classifier" }
          : undefined,
      ),
    };
    const jobs = new ClassifierJobs(
      { skillSelection: ["typesafe/jev-latest:low", "zai/glm-5.4:low"] },
      registry as unknown as Pick<ModelRegistry, "find" | "findOfType">,
      {
        resolve: () => {
          throw new Error("a written list never asks the tiers");
        },
      } as unknown as Pick<ModelTiers, "resolve">,
    );
    completeSimpleMock.mockResolvedValue(assistantMessage('{"skills":[]}'));
    const log = makeLogger();
    const { manager, resolve } = makeManager({ classifierJobs: jobs });
    const runner = new SideRunner(manager, log);
    const schema = Type.Object({ skills: Type.Array(Type.String()) });

    const result = await runner.runJob("skillSelection", {
      chat: (entry, context) =>
        runner.classify({ system: "s", user: "u", schema, entry, retry: context.isLast }),
      classifier: () => {
        throw new Error("an unusable entry runs no call");
      },
    });

    expect(result).toEqual({ skills: [] });
    // One completion, on the second entry: the only one a call can run.
    expect(completeSimpleMock).toHaveBeenCalledOnce();
    const [model, , options] = completeCall();
    expect(model).toEqual(glm);
    expect(options).toEqual({ maxTokens: 256, temperature: 0, reasoning: "low" });
    expect(resolve).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledOnce();
    expect(log.warn).toHaveBeenCalledWith(
      {
        job: "skillSelection",
        failed: [
          {
            ref: "typesafe/jev-latest:low",
            reason:
              'unusable entry: classifier-type model "typesafe/jev-latest" takes no thinking level — remove the ":low" suffix',
          },
        ],
        handledBy: "zai/glm-5.4:low",
        attempts: 2,
        durationMs: expect.any(Number),
      },
      "classification job used a later entry",
    );
  });

  // The chat shape of two jobs is `classify`, and a reply it cannot use fails the entry: the runner
  // then hands the call to the next entry, whatever the reply's failure was. The first entry is not
  // the last, so it gets one attempt and no reminder retry.
  it.each([
    { reply: "an empty reply", text: "  \n", reason: "empty reply" },
    {
      reply: "an unparseable reply",
      text: "not json at all",
      reason: expect.stringMatching(/^unparseable reply: /),
    },
    {
      reply: "a reply that fails the schema",
      text: "{}",
      reason:
        "schema mismatch: Invalid classification output: /: must have required properties label",
    },
  ])("$reply fails the entry and the next one handles the call", async ({ text, reason }) => {
    const first = chatEntry("zai/glm-5.4:low");
    const second = chatEntry("anthropic/claude-opus-4-5");
    const { manager } = makeManager({ classifierJobs: { resolve: () => [first, second] } });
    const log = makeLogger();
    const runner = new SideRunner(manager, log);
    const schema = Type.Object({ label: Type.String() });
    completeSimpleMock
      .mockResolvedValueOnce(assistantMessage(text))
      .mockResolvedValueOnce(assistantMessage('{"label":"second"}'));

    const result = await runner.runJob("skillSelection", {
      chat: (entry, context) =>
        runner.classify({ system: "s", user: "u", schema, entry, retry: context.isLast }),
      classifier: () => {
        throw new Error("a chat entry runs no classifier call");
      },
    });

    expect(result).toEqual({ label: "second" });
    // One request per entry: the first entry's one attempt, then the second entry's call.
    expect(completeSimpleMock).toHaveBeenCalledTimes(2);
    expect(completeCall()[0]).toEqual(glm);
    expect(completeCall(1)[0]).toEqual(claude);

    // The reply's failure, in the log's vocabulary, on the runner's one warn line.
    expect(log.warn).toHaveBeenCalledOnce();
    expect(log.warn).toHaveBeenCalledWith(
      {
        job: "skillSelection",
        failed: [{ ref: "zai/glm-5.4:low", reason }],
        handledBy: "anthropic/claude-opus-4-5",
        attempts: 2,
        durationMs: expect.any(Number),
      },
      "classification job used a later entry",
    );
  });

  // A classifier entry's call fails inside pi, which never rejects: `choose` reads the failure off
  // the result and throws, and the runner hands the call to the chat entry behind it. That entry
  // then makes the call a chat entry has always made.
  it.each([
    {
      outcome: "ends in an error stop reason",
      result: () =>
        classifyResult({
          answers: {},
          stopReason: "error",
          errorMessage: "System One API error (500): upstream exploded",
        }),
      reason: "provider error: System One API error (500): upstream exploded",
    },
    {
      outcome: "returns no answer",
      result: () => classifyResult({ answers: {} }),
      reason: 'provider error: no answer to the question "decision"',
    },
  ])(
    "a classifier call that $outcome fails the entry and the chat entry behind it handles the call",
    async ({ result, reason }) => {
      const { manager, classify } = makeManager({
        classifierJobs: { resolve: () => [jevEntry, chatEntry("zai/glm-5.4:low")] },
      });
      const log = makeLogger();
      const runner = new SideRunner(manager, log);
      const schema = Type.Object({ label: Type.String() });
      classify.mockResolvedValueOnce(result());
      completeSimpleMock.mockResolvedValueOnce(assistantMessage('{"label":"chat"}'));

      const handled = await runner.runJob("skillSelection", {
        chat: async (entry, context) => {
          await runner.classify({ system: "s", user: "u", schema, entry, retry: context.isLast });
          return "chat";
        },
        classifier: async (entry, context) => {
          await runner.choose(entry, CHOICE_REQUEST, context);
          return "classifier";
        },
      });

      expect(handled).toBe("chat");
      // The classifier entry made its one request, under the cap `choose` sets for an entry that is
      // not the last; the chat entry then made the chat call, once.
      expect(classify).toHaveBeenCalledOnce();
      expect(classifyCall(classify)[0]).toEqual(jevEntry.model);
      expect(classifyCall(classify)[2]).toEqual({ maxRetries: 0 });
      expect(completeSimpleMock).toHaveBeenCalledOnce();
      expect(completeCall()[0]).toEqual(glm);

      // The failure, in the log's vocabulary, on the runner's one warn line.
      expect(log.warn).toHaveBeenCalledOnce();
      expect(log.warn).toHaveBeenCalledWith(
        {
          job: "skillSelection",
          failed: [{ ref: "typesafe/jev-latest", reason }],
          handledBy: "zai/glm-5.4:low",
          attempts: 2,
          durationMs: expect.any(Number),
        },
        "classification job used a later entry",
      );
    },
  );
});
