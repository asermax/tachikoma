import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { settingsWithoutAutoRetry } from "../../src/agent/manager.ts";
import { resolveSessionTools } from "../../src/agent/pi-builtins.ts";
import { lastAssistantMessage } from "../../src/agent/side-run.ts";

/**
 * A shadow fork's turn against pi's real session machinery.
 *
 * pi retries a failing turn from the settings of the session's own settings manager — three
 * retries, 2 s, 4 s and 8 s apart by default — and reads them again at every prompt. A fork that
 * is not the last entry of its job's list is therefore opened on a private copy of the settings
 * with the retry off (`OpenSessionOptions.autoRetry: false`): one failed request, then the next
 * entry. These cases show both halves on a real session: the retry as pi runs it, and the copy as
 * `settingsWithoutAutoRetry` builds it.
 *
 * The session is opened the way `AgentManager.open` opens a shadow fork's. The settings manager
 * under test is the one given to the resource loader, to the tool resolution and to pi's
 * `createAgentSession`; `shadowFork` itself returns a handle that hides its session, so a provider
 * stand-in could not be installed through it. That `open` hands the copy over is what the mocked
 * suite in `manager.test.ts` covers.
 *
 * Nothing reaches a model or the network: the session's stream function is a stand-in that fails
 * every request, and the credential on disk only satisfies `prompt()`'s auth preflight. Every path
 * is under a temporary directory, so nothing touches the operator's own pi directory.
 */

/** A model from pi's built-in catalog. The version is pinned, so the entry is stable. */
const MODEL = { provider: "anthropic", id: "claude-sonnet-5-5" } as const;

const PROMPT = "Decide whether the topic shifted.";

interface OpenedFork {
  session: AgentSession;
  /** The model id of each request the stand-in answered. */
  requests: string[];
}

let runtimeDir: string;
let modelRuntime: ModelRuntime;
let model: Model<Api>;
/** The case's own directories: a workspace and the pi agent dir Tachikoma keeps inside it. */
let caseDir: string;
let workDir: string;
let agentDir: string;
let sessionsDir: string;
const openSessions: AgentSession[] = [];

/**
 * Stand in for the provider: every request fails the way a dropped connection does. pi retries a
 * turn only for an error whose message it reads as transient; `fetch failed` is one.
 */
const failingStream =
  (requests: string[]): AgentSession["agent"]["streamFunction"] =>
  (streamModel) => {
    requests.push(streamModel.id);
    const message: AssistantMessage = {
      role: "assistant",
      content: [],
      api: streamModel.api,
      provider: streamModel.provider,
      model: streamModel.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "error",
      errorMessage: "fetch failed",
      timestamp: Date.now(),
    };
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "error", reason: "error", error: message });

    return stream;
  };

/**
 * Open the session a shadow fork gets, the way `AgentManager.open` opens it: bare, tool-free, on
 * the settings manager under test. The provider stand-in is installed before the session is used.
 */
const openForkSession = async (settingsManager: SettingsManager): Promise<OpenedFork> => {
  const loader = new DefaultResourceLoader({
    cwd: workDir,
    agentDir,
    settingsManager,
    extensionFactories: [],
    systemPromptOverride: () => "You are a test assistant.",
  });
  await loader.reload();

  const { session } = await createAgentSession({
    cwd: workDir,
    agentDir,
    model,
    tools: resolveSessionTools(
      { bare: true, tools: [] },
      settingsManager.getSettings().defaultTools,
    ),
    resourceLoader: loader,
    sessionManager: SessionManager.create(workDir, sessionsDir),
    settingsManager,
    modelRuntime,
  });
  await session.bindExtensions({});

  const requests: string[] = [];
  session.agent.streamFunction = failingStream(requests);
  openSessions.push(session);

  return { session, requests };
};

/**
 * The settings manager Tachikoma shares between its sessions, over a settings file of its own.
 * The backoff is set to one millisecond so pi's three retries stay short; its default is two
 * seconds and doubles.
 */
const makeSharedManager = async (): Promise<SettingsManager> => {
  await writeFile(join(agentDir, "settings.json"), JSON.stringify({ retry: { baseDelayMs: 1 } }));

  return SettingsManager.create(workDir, agentDir);
};

/**
 * Every file under the case's directories except the sessions, as path, modification time and
 * content: what a write to the settings would change.
 */
const settingsSnapshot = async (): Promise<Array<[string, number, string]>> => {
  const files: Array<[string, number, string]> = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const path = join(dir, entry.name);
      const relative = `${prefix}${entry.name}`;
      if (entry.isDirectory()) {
        if (path !== sessionsDir) await walk(path, `${relative}/`);
      } else {
        files.push([relative, (await stat(path)).mtimeMs, await readFile(path, "utf8")]);
      }
    }
  };
  await walk(caseDir, "");

  return files;
};

describe("a shadow fork's turn on pi's session retry", () => {
  beforeAll(async () => {
    runtimeDir = await mkdtemp(join(tmpdir(), "tachi-shadow-fork-offline-"));
    const authPath = join(runtimeDir, "auth.json");
    await writeFile(authPath, JSON.stringify({ anthropic: { type: "api_key", key: "test" } }));
    modelRuntime = await ModelRuntime.create({
      authPath,
      // A null models path keeps the runtime off the operator's own model overrides too.
      modelsPath: null,
      refreshOnCreate: false,
    });
    const resolved = modelRuntime.getModel(MODEL.provider, MODEL.id);
    if (resolved == null) {
      throw new Error(`pi's built-in catalog has no ${MODEL.provider}/${MODEL.id}`);
    }
    model = resolved;
  });

  beforeEach(async () => {
    caseDir = await mkdtemp(join(runtimeDir, "case-"));
    workDir = join(caseDir, "ws");
    agentDir = join(caseDir, "agent");
    sessionsDir = join(workDir, "sessions");
    await mkdir(agentDir);
    await mkdir(sessionsDir, { recursive: true });
  });

  afterEach(async () => {
    for (const session of openSessions.splice(0)) session.dispose();
    await rm(caseDir, { recursive: true, force: true });
  });

  afterAll(async () => {
    await rm(runtimeDir, { recursive: true, force: true });
  });

  it("a failing turn makes four requests with pi's auto-retry on", async () => {
    const shared = await makeSharedManager();
    const { session, requests } = await openForkSession(shared);

    await session.prompt(PROMPT);

    // One request and pi's three retries: the backoff a hand-over to the next entry would wait for.
    expect(requests).toHaveLength(4);
    expect(lastAssistantMessage(session.messages)?.stopReason).toBe("error");
  });

  it("the same turn makes one request on the settings copy", async () => {
    const shared = await makeSharedManager();
    const { session, requests } = await openForkSession(settingsWithoutAutoRetry(shared));

    await session.prompt(PROMPT);

    expect(requests).toHaveLength(1);
    // Failed all the same: the errored turn a fork's `ask` reads and hands over.
    expect(lastAssistantMessage(session.messages)?.stopReason).toBe("error");
  });

  it("the copy writes nothing and leaves the shared manager unchanged", async () => {
    const shared = await makeSharedManager();
    const settingsBefore = shared.getSettings();
    const filesBefore = await settingsSnapshot();

    const copy = settingsWithoutAutoRetry(shared);
    const { session, requests } = await openForkSession(copy);
    await session.prompt(PROMPT);

    // The copy is the shared settings with the one switch turned over …
    const copySettings = copy.getSettings();
    const retry = settingsBefore.retry;
    expect(copySettings).toStrictEqual({ ...settingsBefore, retry: { ...retry, enabled: false } });
    expect(copy.getRetrySettings().enabled).toBe(false);
    expect(copy.isProjectTrusted()).toBe(shared.isProjectTrusted());
    // … and no file changed while it was built and run: the session wrote its own file, and
    // nothing else was written.
    expect(await settingsSnapshot()).toStrictEqual(filesBefore);
    expect(await readdir(sessionsDir)).toHaveLength(1);
    // The shared manager, which a fork opened without the copy runs on, still retries.
    expect(shared.getSettings()).toStrictEqual(settingsBefore);
    expect(shared.getRetrySettings().enabled).toBe(true);
    expect(requests).toHaveLength(1);
  });
});
