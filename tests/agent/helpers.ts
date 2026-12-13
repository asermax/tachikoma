import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Api, ClassifierApi, ClassifierModel, Model, Usage } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  type CreateAgentSessionOptions,
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionFactory,
  ModelRegistry,
  ModelRuntime,
  type SessionBeforeCompactEvent,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { type Mock, type MockInstance, vi } from "vitest";

import {
  type ChatJobEntry,
  type ClassificationJob,
  type ClassifierJobEntry,
  type JobAttemptContext,
  type JobEntry,
  type JobShapes,
  runClassificationJob,
  type UnusableJobEntry,
} from "../../src/agent/classifier-jobs.ts";
import { parseModelRef } from "../../src/agent/models.ts";
import type { ChoiceAnswer, ChoiceRequest } from "../../src/agent/side-run.ts";
import type { Logger } from "../../src/log.ts";

// ---- Reading a mock ----------------------------------------------------------

/** vitest's `Procedure`, the type a bare `vi.fn()` mocks. The package root does not export it by name. */
export type Procedure = NonNullable<ReturnType<MockInstance["getMockImplementation"]>>;

/** The n-th call a mock received, as the case reads it; the case fails when there is no such call. */
export const callAt = <Call>(mock: { mock: { calls: unknown[][] } }, call = 0): Call => {
  const args = mock.mock.calls[call];
  if (args == null)
    throw new Error(`expected a call ${call + 1}; the mock has ${mock.mock.calls.length}`);
  return args as Call;
};

/** The error `promise` rejects with; the case fails when it resolves instead. */
export const rejectionOf = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to reject");
};

/** A log line as a case reads it: its bindings, then its message. */
export type LogLine = [bindings: Record<string, unknown>, message: string];

// ---- A pi extension API stand-in ----------------------------------------------

/** A handler as a factory registers it through `on`: the event, then its `ctx`. */
type Handler = (event: unknown, ctx: ExtensionContext) => unknown;

/** A pi stand-in recording the handler a factory registers through `on`, per event. */
export const recordingPi = (): {
  /** The stand-in a factory registers its handlers on. */
  pi: ExtensionAPI;
  /** The last handler registered per event name. */
  handlers: Map<string, Handler>;
  /** What the stand-in's `on` returns. */
  unsubscribe: Mock<Procedure>;
  sendMessage: Mock<Procedure>;
} => {
  const handlers = new Map<string, Handler>();
  const unsubscribe = vi.fn();
  const sendMessage = vi.fn();
  const pi = {
    on(event: string, handler: Handler) {
      handlers.set(event, handler);
      return unsubscribe;
    },
    sendMessage,
  } as unknown as ExtensionAPI;
  return { pi, handlers, unsubscribe, sendMessage };
};

// ---- A classification job's fake side runner (a structural fake: no provider, no network) ----

/**
 * A chat entry for `ref`, as `ClassifierJobs` resolves one whose model pi lists: its model and its
 * level are its reference's.
 */
const chat = (source: "list" | "role", ref: string): ChatJobEntry => {
  const { provider, id, thinkingLevel } = parseModelRef(ref);

  return {
    kind: "chat",
    source,
    ref,
    model: { provider, id } as unknown as Model<Api>,
    ...(thinkingLevel != null ? { thinkingLevel } : {}),
  };
};

/** The classifier role's own chat entry — a job's whole list when no list is written for it. */
export const roleEntry: ChatJobEntry = chat("role", "zai/glm-5.4:low");

/** A chat entry written under `[classification]`. */
export const chatEntry = (ref: string): ChatJobEntry => chat("list", ref);

/** A classifier-type entry: TypeSafe's Jev, a pi classifier model. */
export const jevEntry: ClassifierJobEntry = {
  kind: "classifier",
  source: "list",
  ref: "typesafe/jev-latest",
  model: {
    provider: "typesafe",
    id: "jev-latest",
    type: "classifier",
  } as unknown as ClassifierModel<ClassifierApi>,
};

/** A reference that cannot resolve; it keeps its position and fails every call without making one. */
export const unusableEntry = (ref: string, reason: string): UnusableJobEntry => ({
  kind: "unusable",
  source: "list",
  ref,
  reason,
});

/**
 * Why a `:level` on a classifier-type reference makes its entry unusable, as the resolver words it
 * for `typesafe/jev-latest:low`.
 */
export const TAKES_NO_LEVEL_REASON =
  'classifier-type model "typesafe/jev-latest" takes no thinking level — remove the ":low" suffix';

/** What a case reads of a fake side runner's `choose`: the entry, the request and the attempt. */
export type ChooseCall = [
  entry: ClassifierJobEntry,
  request: ChoiceRequest,
  context: JobAttemptContext,
];

/** A classifier entry's answer: `choice` is its top pick, chosen with `probability`. */
export const choiceAnswer = (choice: string, probability = 0.9): ChoiceAnswer => ({
  choice,
  probabilities: { [choice]: probability },
  confidence: probability,
});

/**
 * A fake `runJob` over a job's entries: the real fallback runner, on `log`, which a suite passes as
 * its own fake logger — the side runner hands the runner the extension's — so a case reads the
 * runner's lines and the call site's from one place. `entries` is the list every job runs on, or
 * the list of one job by name.
 *
 * The implementation is generic and the mock stays loosely typed on purpose: a `vi.fn()` around a
 * generic function loses the type parameter in its call signature, and would no longer stand in for
 * the side runner's own `runJob`.
 */
export const runnerOver = (
  log: Pick<Logger, "debug" | "warn">,
  entries: readonly JobEntry[] | ((job: ClassificationJob) => readonly JobEntry[]),
): Mock<Procedure> =>
  vi.fn().mockImplementation(
    <T>(
      job: ClassificationJob,
      shapes: JobShapes<T>,
      options: { signal?: AbortSignal } = {},
    ): Promise<T> =>
      runClassificationJob(job, typeof entries === "function" ? entries(job) : entries, shapes, {
        log,
        signal: options.signal,
      }),
  );

// ---- A pi model runtime that reads nothing of the operator's -------------------

/** A pi `ModelRuntime` with its registry, in a directory of the test's own. */
export interface OfflineRuntime {
  runtime: ModelRuntime;
  registry: ModelRegistry;
  /** The directory the runtime reads: `auth.json` lives here when credentials were given. */
  dir: string;
  /** Removes the directory. */
  dispose(): Promise<void>;
}

/**
 * A pi `ModelRuntime` that reads no file of the operator's own and reaches no network: it lives in
 * a temporary directory, off `~/.pi/agent`, reads no model overrides and refreshes no model list.
 * `credentials` is written to its `auth.json` in pi's format, `{ provider: { type: "api_key", key } }`;
 * with none, no credential file exists there, as on a fresh install.
 */
export const offlineRuntime = async (
  credentials?: Record<string, unknown>,
): Promise<OfflineRuntime> => {
  const dir = await mkdtemp(join(tmpdir(), "tachi-offline-runtime-"));
  const authPath = join(dir, "auth.json");
  if (credentials != null) await writeFile(authPath, JSON.stringify(credentials));
  const runtime = await ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false });

  return {
    runtime,
    registry: new ModelRegistry(runtime),
    dir,
    dispose: () => rm(dir, { recursive: true, force: true }),
  };
};

/** Zeroed pi-ai token/cost usage for scripted offline provider streams. */
export const ZERO_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, total: 0 },
};

/** Pinned model from pi's built-in catalog used by offline session suites. */
const DEFAULT_OFFLINE_MODEL = { provider: "anthropic", id: "claude-sonnet-5-5" } as const;

/** Resolve a pinned catalog model from an offline runtime, failing fast if absent. */
export const offlineCatalogModel = (
  runtime: OfflineRuntime,
  ref: { provider: string; id: string } = DEFAULT_OFFLINE_MODEL,
): Model<Api> => {
  const resolved = runtime.runtime.getModel(ref.provider, ref.id);
  if (resolved == null) {
    throw new Error(`pi's built-in catalog has no ${ref.provider}/${ref.id}`);
  }
  return resolved;
};

/**
 * Answers pi's compaction hook with a ready-made summary so no summary request reaches the
 * scripted provider stand-in.
 */
export const cannedCompaction =
  (summary = "Earlier conversation."): ExtensionFactory =>
  (pi) => {
    pi.on("session_before_compact", (event: SessionBeforeCompactEvent) => ({
      compaction: {
        summary,
        firstKeptEntryId: event.preparation.firstKeptEntryId,
        tokensBefore: event.preparation.tokensBefore,
      },
    }));
  };

export type OfflineSessionSettings = NonNullable<Parameters<typeof SettingsManager.inMemory>[0]>;

export interface OfflineSessionOptions {
  runtime: OfflineRuntime;
  model: Model<Api>;
  streamFunction: AgentSession["agent"]["streamFunction"];
  cwd?: string;
  sessionManager?: SessionManager;
  settings?: OfflineSessionSettings;
  extensionFactories?: ExtensionFactory[];
  tools?: CreateAgentSessionOptions["tools"];
  customTools?: CreateAgentSessionOptions["customTools"];
}

/**
 * Open a real pi `AgentSession` isolated from disk discovery (no user extensions, skills,
 * context files, prompt templates, or themes), bind its extensions, and install `streamFunction`.
 */
export const openOfflineSession = async (options: OfflineSessionOptions): Promise<AgentSession> => {
  const cwd = options.cwd ?? options.runtime.dir;
  const settings = SettingsManager.inMemory(options.settings ?? {});
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: options.runtime.dir,
    settingsManager: settings,
    extensionFactories: options.extensionFactories ?? [],
    noExtensions: true,
    noSkills: true,
    noContextFiles: true,
    noPromptTemplates: true,
    noThemes: true,
    systemPromptOverride: () => "You are a test assistant.",
  });
  await loader.reload();

  const { session } = await createAgentSession({
    cwd,
    agentDir: options.runtime.dir,
    model: options.model,
    tools: options.tools ?? [],
    ...(options.customTools != null ? { customTools: options.customTools } : {}),
    resourceLoader: loader,
    sessionManager: options.sessionManager ?? SessionManager.inMemory(cwd),
    settingsManager: settings,
    modelRuntime: options.runtime.runtime,
  });
  await session.bindExtensions({});

  session.agent.streamFunction = options.streamFunction;
  return session;
};
