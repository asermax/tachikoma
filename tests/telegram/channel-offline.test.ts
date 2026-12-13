import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Api,
  type AssistantMessage,
  createAssistantMessageEventStream,
  type Model,
  type Usage,
} from "@earendil-works/pi-ai";
import {
  type AgentSession,
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionFactory,
  type SessionBeforeCompactEvent,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { Bot } from "grammy";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { AgentManager } from "../../src/agent/manager.ts";
import { Coordinator } from "../../src/coordinator.ts";
import { type AppDatabase, createDatabase, runMigrations } from "../../src/db/index.ts";
import { KeyValueState } from "../../src/db/state.ts";
import { textMessage } from "../../src/domain/message.ts";
import { EventBus } from "../../src/events.ts";
import { createRegistrations } from "../../src/extensions/registrations.ts";
import { TelegramChannel } from "../../src/extensions/telegram/channel.ts";
import { MultiSelectRegistry } from "../../src/extensions/telegram/multiselect.ts";
import { TrunkState } from "../../src/sessions/trunk.ts";
import { type OfflineRuntime, offlineRuntime } from "../agent/helpers.ts";
import { fakeLogger } from "../git/helpers.ts";

/**
 * End-to-end preparation → generation status → response handoff on pi's real session machinery,
 * driving real `AgentSession`, `streamPrompt`, `Coordinator`, and `TelegramChannel` over a
 * recording Bot API with no network and no `~/.pi/agent` access (DES-003 §4).
 *
 * Each session uses a persisting `SessionManager.create` in the case's temp directory so
 * `Coordinator.ensureTrunk()` (`openOrCreateTrunk`) observes a real `sessionFile`, paired with a
 * real SQLite `TrunkState`. Gates (`Promise.withResolvers`) pause the model's `streamFunction`
 * before its first token so assertions inspect the exact on-screen Telegram message during
 * generation without wall-clock sleeps.
 */

const MODEL = { provider: "anthropic", id: "claude-sonnet-5-5" } as const;

const ZERO_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, total: 0 },
};

interface RecordedCall {
  type: "send" | "edit" | "delete";
  messageId: number;
  text?: string;
  other?: unknown;
}

interface ScriptedReply {
  text: string;
  stopReason?: "stop" | "aborted";
  usage?: Partial<Usage>;
  onEnter?: () => void;
  holdUntil?: Promise<void>;
}

const scriptedProvider = (
  replies: readonly ScriptedReply[],
): AgentSession["agent"]["streamFunction"] => {
  let turn = 0;

  return async (model) => {
    const reply = replies[turn];
    turn += 1;
    if (reply == null) throw new Error(`no scripted reply for request ${turn}`);

    reply.onEnter?.();

    const usage: Usage = { ...ZERO_USAGE, ...reply.usage };
    const stopReason = reply.stopReason ?? "stop";
    const base: AssistantMessage = {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage,
      stopReason,
      timestamp: Date.now(),
    };
    const finalMessage: AssistantMessage = {
      ...base,
      content: [{ type: "text", text: reply.text }],
    };

    const stream = createAssistantMessageEventStream();
    stream.push({ type: "start", partial: base });

    const emitBody = () => {
      stream.push({ type: "text_start", contentIndex: 0, partial: base });
      stream.push({
        type: "text_delta",
        contentIndex: 0,
        delta: reply.text,
        partial: finalMessage,
      });
      stream.push({
        type: "text_end",
        contentIndex: 0,
        content: reply.text,
        partial: finalMessage,
      });
      if (stopReason === "aborted") {
        stream.push({ type: "error", reason: "aborted", error: finalMessage });
      } else {
        stream.push({ type: "done", reason: "stop", message: finalMessage });
      }
    };

    if (reply.holdUntil != null) {
      void reply.holdUntil.then(emitBody);
    } else {
      emitBody();
    }

    return stream;
  };
};

const makeRecordingTelegram = (pushNotifications: boolean) => {
  const calls: RecordedCall[] = [];
  let nextId = 0;

  const api = {
    sendMessage: vi.fn(async (_chat: number, text: string, other?: unknown) => {
      nextId += 1;
      calls.push({ type: "send", messageId: nextId, text, other });
      return { message_id: nextId };
    }),
    editMessageText: vi.fn(
      async (_chat: number, messageId: number, text: string, other?: unknown) => {
        calls.push({ type: "edit", messageId, text, other });
        return true;
      },
    ),
    deleteMessage: vi.fn(async (_chat: number, messageId: number) => {
      calls.push({ type: "delete", messageId });
      return true;
    }),
    sendChatAction: vi.fn(async () => true),
    setMyCommands: vi.fn(async () => true),
    copyMessage: vi.fn(async () => ({ message_id: ++nextId })),
    getFile: vi.fn(async () => ({ file_path: "" })),
    editMessageReplyMarkup: vi.fn(async () => true),
    pinChatMessage: vi.fn(async () => true),
    unpinChatMessage: vi.fn(async () => true),
    setMessageReaction: vi.fn(async () => true),
  };

  const bot = {
    api,
    token: "test-token",
    on: () => {},
    catch: () => {},
    init: async () => {},
    start: async () => {},
    isRunning: () => false,
    stop: async () => {},
  } as unknown as Bot;

  const channel = new TelegramChannel(bot, {
    chatId: 42,
    allowMedia: false,
    pushNotifications,
    pushNotificationMinSeconds: 60,
    collapseIntensiveWork: false,
    intensiveWorkThreshold: 4,
    mediaDir: "/tmp/unused",
    stop: async () => {},
    store: { record: () => {}, resolve: () => null, isConversationBottom: () => false },
    multiSelects: new MultiSelectRegistry(),
    currentRouting: () => null,
  });

  return { channel, calls, api };
};

let runtime: OfflineRuntime;
let model: Model<Api>;
const openSessions: AgentSession[] = [];
const openDbs: AppDatabase[] = [];
const tempDirs: string[] = [];

const openPersistedSession = async (options: {
  caseDir: string;
  replies: readonly ScriptedReply[];
  extensionFactories?: ExtensionFactory[];
  compaction?: { enabled: boolean; reserveTokens: number; keepRecentTokens: number };
}): Promise<AgentSession> => {
  const settings = SettingsManager.inMemory({
    retry: { enabled: false },
    ...(options.compaction != null ? { compaction: options.compaction } : {}),
  });
  const loader = new DefaultResourceLoader({
    cwd: options.caseDir,
    agentDir: runtime.dir,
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
    cwd: options.caseDir,
    agentDir: runtime.dir,
    model,
    tools: [],
    resourceLoader: loader,
    sessionManager: SessionManager.create(options.caseDir, options.caseDir),
    settingsManager: settings,
    modelRuntime: runtime.runtime,
  });
  await session.bindExtensions({});

  session.agent.streamFunction = scriptedProvider(options.replies);
  openSessions.push(session);
  return session;
};

const setupCoordinator = async (
  session: AgentSession,
  generatingStatuses: readonly string[],
  pushNotifications = true,
) => {
  const caseDir = await mkdtemp(join(tmpdir(), "tachi-tg-offline-"));
  tempDirs.push(caseDir);

  const log = fakeLogger();
  const db = createDatabase(join(caseDir, "test.db"), log);
  runMigrations(db, log);
  openDbs.push(db);

  const trunkState = new TrunkState(new KeyValueState(db, "trunk", log));
  const regs = createRegistrations();
  const events = new EventBus(log);
  const agent = { open: vi.fn().mockResolvedValue(session) } as unknown as AgentManager;
  const coordinator = new Coordinator(
    trunkState,
    agent,
    regs,
    events,
    log,
    "UTC",
    () => new Date("2026-12-13T12:00:00Z"),
    undefined,
    undefined,
    { generatingStatuses, random: () => 0 },
  );

  const { channel, calls } = makeRecordingTelegram(pushNotifications);
  coordinator.attachChannel(channel);
  await channel.start({ log, submit: (msg) => coordinator.submit(msg) });

  return { coordinator, regs, events, channel, calls, caseDir };
};

describe("Coordinator + TelegramChannel offline handoff on real pi session", () => {
  beforeAll(async () => {
    runtime = await offlineRuntime({ anthropic: { type: "api_key", key: "test" } });
    const resolved = runtime.runtime.getModel(MODEL.provider, MODEL.id);
    if (resolved == null) {
      throw new Error(`pi's built-in catalog has no ${MODEL.provider}/${MODEL.id}`);
    }
    model = resolved;
  });

  afterAll(() => runtime.dispose());

  afterEach(async () => {
    for (const session of openSessions.splice(0)) session.dispose();
    for (const db of openDbs.splice(0)) db.$client.close();
    for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  it("replaces preparation statuses (topic + skills) in place with the generation status while the model generates (AC3)", async () => {
    const caseDir = await mkdtemp(join(tmpdir(), "tachi-tg-offline-session-"));
    tempDirs.push(caseDir);

    const modelEntered = Promise.withResolvers<void>();
    const releaseModel = Promise.withResolvers<void>();
    let coordinatorRef: Coordinator | null = null;

    const skillFactory: ExtensionFactory = (pi) => {
      pi.on("before_agent_start", async () => {
        coordinatorRef?.status("Checking for relevant skills…");
      });
    };

    const session = await openPersistedSession({
      caseDir,
      extensionFactories: [skillFactory],
      replies: [
        {
          text: "Hello from the model.",
          onEnter: () => modelEntered.resolve(),
          holdUntil: releaseModel.promise,
        },
      ],
    });

    const { coordinator, regs, calls } = await setupCoordinator(session, ["Generating response…"]);
    coordinatorRef = coordinator;

    regs.inboundMiddleware.push(async (_msg, _ctx, next) => {
      coordinator.status("Checking conversation topic…");
      await next();
    });

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    coordinator.submit(textMessage("telegram", "hello"));
    await modelEntered.promise;

    // Wait for the FIFO mutex to finish all three status updates while the model is still thinking.
    await vi.waitFor(
      () =>
        expect(calls).toEqual([
          expect.objectContaining({
            type: "send",
            messageId: 1,
            text: "Checking conversation topic…",
          }),
          expect.objectContaining({
            type: "edit",
            messageId: 1,
            text: "Checking for relevant skills…",
          }),
          expect.objectContaining({
            type: "edit",
            messageId: 1,
            text: "Generating response…",
          }),
        ]),
      { interval: 1 },
    );

    releaseModel.resolve();
    await vi.waitFor(
      () =>
        expect(calls.at(-1)).toEqual(
          expect.objectContaining({
            type: "edit",
            messageId: 1,
            text: "Hello from the model.",
          }),
        ),
      { interval: 1 },
    );

    expect(calls.filter((call) => call.type === "send")).toHaveLength(1);

    controller.abort();
    await loop;
  });

  it("sends a fresh silent generation status when no prior preparation status ran and edits it in place at finalize (AC4)", async () => {
    const caseDir = await mkdtemp(join(tmpdir(), "tachi-tg-offline-session-"));
    tempDirs.push(caseDir);

    const modelEntered = Promise.withResolvers<void>();
    const releaseModel = Promise.withResolvers<void>();

    const session = await openPersistedSession({
      caseDir,
      replies: [
        {
          text: "Quick answer.",
          onEnter: () => modelEntered.resolve(),
          holdUntil: releaseModel.promise,
        },
      ],
    });

    const { coordinator, calls } = await setupCoordinator(session, ["Thinking…"], true);

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    coordinator.submit(textMessage("telegram", "hi"));
    await modelEntered.promise;

    await vi.waitFor(
      () =>
        expect(calls).toEqual([
          {
            type: "send",
            messageId: 1,
            text: "Thinking…",
            other: {
              entities: [{ type: "italic", offset: 0, length: "Thinking…".length }],
              disable_notification: true,
            },
          },
        ]),
      { interval: 1 },
    );

    releaseModel.resolve();
    await vi.waitFor(
      () =>
        expect(calls.at(-1)).toEqual(
          expect.objectContaining({
            type: "edit",
            messageId: 1,
            text: "Quick answer.",
          }),
        ),
      { interval: 1 },
    );

    expect(calls.filter((call) => call.type === "send")).toHaveLength(1);

    controller.abort();
    await loop;
  });

  it("keeps pre-run compaction, skill selection, generation status, and the final reply on one message with no orphan (AC12)", async () => {
    const caseDir = await mkdtemp(join(tmpdir(), "tachi-tg-offline-session-"));
    tempDirs.push(caseDir);

    let emitSkillStatus = false;
    let coordinatorRef: Coordinator | null = null;

    const factory: ExtensionFactory = (pi) => {
      pi.on("session_before_compact", (event: SessionBeforeCompactEvent) => ({
        compaction: {
          summary: "Earlier turn summary.",
          firstKeptEntryId: event.preparation.firstKeptEntryId,
          tokensBefore: event.preparation.tokensBefore,
        },
      }));
      pi.on("before_agent_start", async () => {
        if (emitSkillStatus) coordinatorRef?.status("Checking for relevant skills…");
      });
    };

    const session = await openPersistedSession({
      caseDir,
      extensionFactories: [factory],
      compaction: { enabled: true, reserveTokens: 1, keepRecentTokens: 1 },
      replies: [
        // Turn 1: aborted with high input tokens so turn 2's _prepareRun triggers _checkCompaction
        // ahead of before_agent_start.
        {
          text: "Seed turn.",
          stopReason: "aborted",
          usage: { input: 1_000_000, totalTokens: 1_000_000 },
        },
        // Turn 2: small usage so post-run compaction does not fire a second time.
        { text: "Compacted reply.", usage: { input: 100, totalTokens: 100 } },
      ],
    });

    // Seed turn 1 before attaching the coordinator/channel so turn 2 starts with no prior lead-in.
    await session.prompt("seed turn");
    emitSkillStatus = true;

    const { coordinator, regs, calls } = await setupCoordinator(session, ["Generating response…"]);
    coordinatorRef = coordinator;

    regs.inboundMiddleware.push(async (_msg, _ctx, next) => {
      coordinator.status("Checking conversation topic…");
      await next();
    });

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    coordinator.submit(textMessage("telegram", "turn 2"));
    await vi.waitFor(
      () =>
        expect(calls.at(-1)).toEqual(
          expect.objectContaining({
            type: "edit",
            messageId: 1,
            text: "Compacted reply.",
          }),
        ),
      { interval: 1 },
    );

    // Every single status and the final response landed on message 1 — zero orphaned message 2.
    expect(calls.map(({ type, messageId, text }) => ({ type, messageId, text }))).toEqual([
      { type: "send", messageId: 1, text: "Checking conversation topic…" },
      { type: "edit", messageId: 1, text: "Compacting conversation…" },
      { type: "edit", messageId: 1, text: "Checking for relevant skills…" },
      { type: "edit", messageId: 1, text: "Generating response…" },
      { type: "edit", messageId: 1, text: "Compacted reply." },
    ]);

    controller.abort();
    await loop;
  });
});
