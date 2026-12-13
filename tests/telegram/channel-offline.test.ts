import { mkdir, mkdtemp, rm } from "node:fs/promises";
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
  type ExtensionFactory,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentManager } from "../../src/agent/manager.ts";
import { Coordinator } from "../../src/coordinator.ts";
import { appState } from "../../src/db/core-schema.ts";
import { type AppDatabase, createDatabase, runMigrations } from "../../src/db/index.ts";
import { KeyValueState } from "../../src/db/state.ts";
import { textMessage } from "../../src/domain/message.ts";
import { EventBus } from "../../src/events.ts";
import { createRegistrations } from "../../src/extensions/registrations.ts";
import { TrunkState } from "../../src/sessions/trunk.ts";
import {
  cannedCompaction,
  type OfflineRuntime,
  offlineCatalogModel,
  offlineRuntime,
  openOfflineSession,
  ZERO_USAGE,
} from "../agent/helpers.ts";
import { fakeLogger } from "../git/helpers.ts";
import { createTestChannel, messageCalls } from "./helpers.ts";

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

let runtime: OfflineRuntime;
let model: Model<Api>;
let suiteDir: string;
let db: AppDatabase;
let caseDir: string;
let caseIndex = 0;
const openSessions: AgentSession[] = [];
const stopLoops: Array<() => Promise<void>> = [];

const openPersistedSession = async (options: {
  replies: readonly ScriptedReply[];
  extensionFactories?: ExtensionFactory[];
  compaction?: { enabled: boolean; reserveTokens: number; keepRecentTokens: number };
}): Promise<AgentSession> => {
  const session = await openOfflineSession({
    runtime,
    model,
    cwd: caseDir,
    streamFunction: scriptedProvider(options.replies),
    sessionManager: SessionManager.create(caseDir, caseDir),
    settings: {
      retry: { enabled: false },
      ...(options.compaction != null ? { compaction: options.compaction } : {}),
    },
    extensionFactories: options.extensionFactories,
  });
  openSessions.push(session);
  return session;
};

const startCoordinator = async (
  session: AgentSession,
  generatingStatuses: readonly string[],
  pushNotifications = true,
) => {
  const log = fakeLogger();
  const trunkState = new TrunkState(new KeyValueState(db, "trunk", log));
  const regs = createRegistrations();
  const events = new EventBus(log);
  const agent = { open: vi.fn().mockResolvedValue(session) } as unknown as AgentManager;
  const coordinator = new Coordinator(trunkState, agent, regs, events, log, "UTC", {
    now: () => new Date("2026-12-13T12:00:00Z"),
    generatingStatuses,
    random: () => 0,
  });

  const { channel, calls, api } = createTestChannel(
    {
      pushNotifications,
      pushNotificationMinSeconds: 60,
      collapseIntensiveWork: false,
      intensiveWorkThreshold: 4,
      currentRouting: () => null,
    },
    log,
  );
  coordinator.attachChannel(channel);
  await channel.start({ log, submit: (msg) => coordinator.submit(msg) });

  const controller = new AbortController();
  const loop = coordinator.run(controller.signal);
  stopLoops.push(async () => {
    controller.abort();
    await loop;
  });

  return { coordinator, regs, calls, api };
};

describe("Coordinator + TelegramChannel offline handoff on real pi session", () => {
  beforeAll(async () => {
    runtime = await offlineRuntime({ anthropic: { type: "api_key", key: "test" } });
    model = offlineCatalogModel(runtime);
    suiteDir = await mkdtemp(join(tmpdir(), "tachi-tg-offline-"));
    const log = fakeLogger();
    db = createDatabase(join(suiteDir, "test.db"), log);
    runMigrations(db, log);
  });

  beforeEach(async () => {
    caseIndex += 1;
    caseDir = join(suiteDir, `case-${caseIndex}`);
    await mkdir(caseDir, { recursive: true });
  });

  afterEach(async () => {
    for (const stop of stopLoops.splice(0)) await stop();
    for (const session of openSessions.splice(0)) session.dispose();
    db.delete(appState).run();
  });

  afterAll(async () => {
    db.$client.close();
    await rm(suiteDir, { recursive: true, force: true });
    await runtime.dispose();
  });

  it("replaces preparation statuses (topic + skills) in place with the generation status while the model generates (AC3)", async () => {
    const modelEntered = Promise.withResolvers<void>();
    const releaseModel = Promise.withResolvers<void>();
    let coordinatorRef: Coordinator | null = null;

    const skillFactory: ExtensionFactory = (pi) => {
      pi.on("before_agent_start", async () => {
        coordinatorRef?.status("Checking for relevant skills…");
      });
    };

    const session = await openPersistedSession({
      extensionFactories: [skillFactory],
      replies: [
        {
          text: "Hello from the model.",
          onEnter: () => modelEntered.resolve(),
          holdUntil: releaseModel.promise,
        },
      ],
    });

    const { coordinator, regs, calls } = await startCoordinator(session, ["Generating response…"]);
    coordinatorRef = coordinator;

    regs.inboundMiddleware.push(async (_msg, _ctx, next) => {
      coordinator.status("Checking conversation topic…");
      await next();
    });

    coordinator.submit(textMessage("telegram", "hello"));
    await modelEntered.promise;

    // Wait for the FIFO mutex to finish all three status updates while the model is still thinking.
    await vi.waitFor(
      () =>
        expect(messageCalls(calls)).toEqual([
          { type: "send", text: "Checking conversation topic…" },
          { type: "edit", messageId: 1, text: "Checking for relevant skills…" },
          { type: "edit", messageId: 1, text: "Generating response…" },
        ]),
      { interval: 1 },
    );

    releaseModel.resolve();
    await vi.waitFor(
      () =>
        expect(messageCalls(calls).at(-1)).toEqual({
          type: "edit",
          messageId: 1,
          text: "Hello from the model.",
        }),
      { interval: 1 },
    );

    expect(calls.filter((call) => call.type === "send")).toHaveLength(1);
  });

  it("sends a fresh silent generation status when no prior preparation status ran and edits it in place at finalize (AC4)", async () => {
    const modelEntered = Promise.withResolvers<void>();
    const releaseModel = Promise.withResolvers<void>();

    const session = await openPersistedSession({
      replies: [
        {
          text: "Quick answer.",
          onEnter: () => modelEntered.resolve(),
          holdUntil: releaseModel.promise,
        },
      ],
    });

    const { coordinator, calls, api } = await startCoordinator(session, ["Thinking…"], true);

    coordinator.submit(textMessage("telegram", "hi"));
    await modelEntered.promise;

    await vi.waitFor(
      () => {
        expect(messageCalls(calls)).toEqual([{ type: "send", text: "Thinking…" }]);
        expect(api.sendMessage).toHaveBeenCalledWith(42, "Thinking…", {
          entities: [{ type: "italic", offset: 0, length: "Thinking…".length }],
          disable_notification: true,
        });
      },
      { interval: 1 },
    );

    releaseModel.resolve();
    await vi.waitFor(
      () =>
        expect(messageCalls(calls).at(-1)).toEqual({
          type: "edit",
          messageId: 1,
          text: "Quick answer.",
        }),
      { interval: 1 },
    );

    expect(calls.filter((call) => call.type === "send")).toHaveLength(1);
  });

  it("keeps pre-run compaction, skill selection, generation status, and the final reply on one message with no orphan (AC12)", async () => {
    let coordinatorRef: Coordinator | null = null;

    const skillFactory: ExtensionFactory = (pi) => {
      pi.on("before_agent_start", async () => {
        coordinatorRef?.status("Checking for relevant skills…");
      });
    };

    const session = await openPersistedSession({
      extensionFactories: [cannedCompaction("Earlier turn summary."), skillFactory],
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

    const { coordinator, regs, calls } = await startCoordinator(session, ["Generating response…"]);
    coordinatorRef = coordinator;

    regs.inboundMiddleware.push(async (_msg, _ctx, next) => {
      coordinator.status("Checking conversation topic…");
      await next();
    });

    coordinator.submit(textMessage("telegram", "turn 2"));
    await vi.waitFor(
      () =>
        expect(messageCalls(calls).at(-1)).toEqual({
          type: "edit",
          messageId: 1,
          text: "Compacted reply.",
        }),
      { interval: 1 },
    );

    // Every single status and the final response landed on message 1 — zero orphaned message 2.
    expect(messageCalls(calls)).toEqual([
      { type: "send", text: "Checking conversation topic…" },
      { type: "edit", messageId: 1, text: "Compacting conversation…" },
      { type: "edit", messageId: 1, text: "Checking for relevant skills…" },
      { type: "edit", messageId: 1, text: "Generating response…" },
      { type: "edit", messageId: 1, text: "Compacted reply." },
    ]);
  });
});
