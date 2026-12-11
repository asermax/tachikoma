import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentSession, SessionEntry } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentManager } from "../src/agent/manager.ts";
import { HANDOFF_SYSTEM } from "../src/agent/trunk-handoff.ts";
import type { Channel, Exchange } from "../src/channels/types.ts";
import type { ThinkingLevel } from "../src/config/schema.ts";
import { Coordinator } from "../src/coordinator.ts";
import { type AppDatabase, createDatabase, runMigrations } from "../src/db/index.ts";
import { KeyValueState } from "../src/db/state.ts";
import type { InboundMessage } from "../src/domain/message.ts";
import { EventBus } from "../src/events.ts";
import type { PostProcessorContext } from "../src/extensions/api.ts";
import { createRegistrations, type Registrations } from "../src/extensions/registrations.ts";
import type { Logger } from "../src/log.ts";
import {
  BRANCH_SUMMARY,
  type BranchRecord,
  getBranchRecords,
  TRUNK_HANDOFF,
  TrunkState,
} from "../src/sessions/trunk.ts";

// The coordinator builds a real SideRunner, whose `complete` bottoms out in pi-ai's `completeSimple`.
// Mock it at the module boundary (the pattern `tests/agent/side-run.test.ts` uses) so the live-branch
// summary is deterministic without a real provider call.
const completeSimpleMock = vi.fn();
vi.mock("@earendil-works/pi-ai/compat", () => ({
  completeSimple: (...args: unknown[]) => completeSimpleMock(...args),
}));

const assistantResult = (text: string): AssistantMessage =>
  ({
    role: "assistant",
    content: [{ type: "text", text }],
    api: "anthropic",
    provider: "anthropic",
    model: "model",
    usage: {},
    stopReason: "stop",
    timestamp: 0,
  }) as AssistantMessage;

const createFakeLog = () => {
  const log = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() };
  return Object.assign(log, { child: () => log }) as unknown as Logger;
};

const message = (id: string, role: "user" | "assistant", text: string): SessionEntry =>
  ({
    type: "message",
    id,
    parentId: null,
    timestamp: "2026-06-14T10:00:00.000Z",
    message: { role, content: [{ type: "text", text }] },
  }) as unknown as SessionEntry;

interface CollapseSession {
  session: AgentSession;
  branchCalls: Array<{ branchFromId: string | null; summary: string; details: unknown }>;
  /** Every hidden entry appended to the trunk, in order. */
  handoffs: { customType: string; content: string; display: boolean }[];
  /** Every prompt the trunk was asked. */
  prompts: string[];
}

/**
 * A collapse-aware fake session: an append-only entries list (for `getEntries`/`getEntry`) plus a
 * separate leaf path (for `getBranch`). `branchWithSummary` appends a `branch_summary` entry shaped so
 * `getBranchRecords` recognizes it, and re-seats the leaf path off the abandoned branch — modeling the
 * real tree semantics that make the empty-branch guard idempotent after a collapse. It also carries
 * what a LIVE trunk needs (`prompt`, `subscribe`, the hidden-entry append, pi's re-sync), so the same
 * agent can open the trunk that follows a close.
 */
const makeCollapseSession = (sessionFile: string, initial: SessionEntry[]): CollapseSession => {
  const allEntries: SessionEntry[] = [...initial];
  let leafPath: SessionEntry[] = [...initial];
  let leafId = initial.length > 0 ? (initial[initial.length - 1]?.id ?? null) : null;
  let counter = 100;
  const branchCalls: CollapseSession["branchCalls"] = [];
  const handoffs: CollapseSession["handoffs"] = [];
  const prompts: string[] = [];

  const sessionManager = {
    getEntries: () => [...allEntries],
    getEntry: (id: string) => allEntries.find((entry) => entry.id === id),
    getLeafId: () => leafId,
    getBranch: () => [...leafPath],
    getHeader: () => ({ timestamp: "2026-06-14T10:00:00.000Z" }),
    branchWithSummary: vi.fn((branchFromId: string | null, summary: string, details: unknown) => {
      branchCalls.push({ branchFromId, summary, details });
      counter += 1;
      const id = `s-${counter}`;
      const entry = {
        type: "branch_summary",
        id,
        parentId: branchFromId,
        timestamp: "2026-06-14T10:00:00.000Z",
        details,
      } as unknown as SessionEntry;
      allEntries.push(entry);
      const baseIndex =
        branchFromId == null ? -1 : leafPath.findIndex((entry) => entry.id === branchFromId);
      leafPath = [...leafPath.slice(0, baseIndex + 1), entry];
      leafId = id;
      return id;
    }),
    appendCustomEntry: vi.fn((customType: string, data: unknown) => {
      counter += 1;
      const id = `c-${counter}`;
      allEntries.push({
        type: "custom",
        id,
        parentId: leafId,
        timestamp: "2026-06-14T10:00:00.000Z",
        customType,
        data,
      } as unknown as SessionEntry);
      leafId = id;
      return id;
    }),
    appendCustomMessageEntry: vi.fn((customType: string, content: string, display: boolean) => {
      counter += 1;
      const id = `m-${counter}`;
      const entry = {
        type: "custom_message",
        id,
        parentId: leafId,
        timestamp: "2026-06-14T10:00:00.000Z",
        customType,
        content,
        display,
      } as unknown as SessionEntry;
      allEntries.push(entry);
      // A hidden entry lands at the leaf, which then advances onto it.
      leafPath = [...leafPath, entry];
      leafId = id;
      handoffs.push({ customType, content, display });
      return id;
    }),
    branch: (id: string) => {
      leafId = id;
    },
  };

  return {
    session: {
      sessionFile,
      dispose: vi.fn(),
      messages: [],
      // What a live trunk needs as well as a closing one: `streamPrompt`, the steer rescue, and the
      // handoff's attach with pi's re-sync.
      subscribe: vi.fn(() => () => {}),
      prompt: vi.fn(async (text: string) => {
        prompts.push(text);
      }),
      steer: vi.fn().mockResolvedValue(undefined),
      abort: vi.fn().mockResolvedValue(undefined),
      getSteeringMessages: vi.fn(() => []),
      agent: { clearSteeringQueue: vi.fn() },
      systemPrompt: "you are a helpful assistant",
      refreshContext: vi.fn(),
      sessionManager,
    } as unknown as AgentSession,
    branchCalls,
    handoffs,
    prompts,
  };
};

/** A structural agent over the given entries; a `thinkingLevel` is the suffix of every role it resolves. */
const createAgent = (initial: SessionEntry[], thinkingLevel?: ThinkingLevel) => {
  const cache = new Map<string, CollapseSession>();
  return {
    agent: {
      open: vi.fn(async (options?: { sessionFile?: string }) => {
        const file = options?.sessionFile ?? "/tmp/new.jsonl";
        if (!cache.has(file)) cache.set(file, makeCollapseSession(file, initial));
        return cache.get(file)?.session as AgentSession;
      }),
      tiers: {
        resolve: () => ({
          model: { provider: "anthropic", id: "claude" },
          fromPiDefaults: false,
          ...(thinkingLevel != null ? { thinkingLevel } : {}),
        }),
      },
      apiKeyFor: vi.fn(async () => undefined),
      // The side runner asks pi's settings for a default thinking level; this agent has none.
      settingsManager: { getDefaultThinkingLevel: () => undefined },
    } as unknown as AgentManager,
    getSession: (file: string) => cache.get(file),
  };
};

const makeCoordinator = (
  db: AppDatabase,
  agent: AgentManager,
  regs: Registrations = createRegistrations(),
  now: () => Date = () => new Date("2026-06-15T10:00:00Z"),
) => {
  const log = createFakeLog();
  const trunkState = new TrunkState(new KeyValueState(db, "trunk"));
  const events = new EventBus(log);
  const coordinator = new Coordinator(trunkState, agent, regs, events, log, "UTC", now);
  return { coordinator, trunkState, log };
};

/** The brief the handoff call answers with. */
const BRIEF = "OPEN THREADS: the MCP server config is written; one read-only check remains.";
/** When the restart that closed the trunk was requested. */
const REQUESTED_AT = "2026-06-15T01:53:40.000Z";
/** A trunk's live topic as the collapse and the handoff both render it. */
const LIVE_TOPIC = "User: one last thing\n\nAssistant: sure thing";

/**
 * Answer the collapse with a summary and the handoff with `brief` — or make the handoff throw when
 * given an `Error`. Both calls go through the one mocked `completeSimple`; the system prompt tells
 * them apart.
 */
const answerCompletions = (brief: string | Error = BRIEF): void => {
  completeSimpleMock.mockImplementation(
    async (_model: unknown, context: { systemPrompt?: string }) => {
      if (context.systemPrompt === HANDOFF_SYSTEM) {
        if (brief instanceof Error) throw brief;
        return assistantResult(brief);
      }

      return assistantResult("summary");
    },
  );
};

/** The user turn each completion was handed (`side.complete` wraps its prompt in one message). */
const turnsOf = (call: unknown[]): unknown =>
  (call[1] as { messages: { content: { text: string }[] }[] }).messages[0]?.content[0]?.text;

/** The handoff call among the completions so far, if any. */
const handoffCall = (): unknown[] | undefined =>
  completeSimpleMock.mock.calls.find(
    (call) => (call[1] as { systemPrompt?: string }).systemPrompt === HANDOFF_SYSTEM,
  );

/** Whether an exchange is in flight (the coordinator's private flag, read for a wait). */
const exchanging = (coordinator: Coordinator): boolean =>
  (coordinator as unknown as { exchanging: boolean }).exchanging;

/**
 * Run one message through the loop — the first turn after a boot — with `afterExchange` run once it
 * has completed and before the loop stops. The trunk's session is read through a getter: the loop
 * creates it while the turn runs.
 */
const firstTurn = async (
  coordinator: Coordinator,
  session: () => AgentSession,
  afterExchange?: () => Promise<void>,
): Promise<void> => {
  coordinator.attachChannel({
    name: "test",
    start: vi.fn(),
    respond: vi.fn(async (exchange: Exchange) => {
      for await (const _ of exchange.events) {
        // drain the exchange, as a channel renderer does
      }
    }),
    deliver: vi.fn(async () => {}),
    stop: vi.fn(),
  } as unknown as Channel);

  const controller = new AbortController();
  const loop = coordinator.run(controller.signal);
  const message: InboundMessage = {
    text: "did the check pass?",
    channel: "test",
    receivedAt: new Date(),
    media: [],
    metadata: {},
  };
  coordinator.submit(message);

  await vi.waitFor(() => expect(session().prompt).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(exchanging(coordinator)).toBe(false));
  await afterExchange?.();

  controller.abort();
  await loop;
};

let db: AppDatabase;
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "tachi-coordinator-close-collapse-"));
  db = createDatabase(join(dir, "test.db"));
  runMigrations(db);
  completeSimpleMock.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Coordinator trunk close — live-branch collapse", () => {
  it("collapses the live branch before extraction so the pipeline sees it", async () => {
    completeSimpleMock.mockResolvedValue(assistantResult("the day's final topic summarized"));

    // A capturing processor records the branch-records snapshot the extraction phase receives.
    let captured: BranchRecord[] = [];
    const regs = createRegistrations();
    regs.postProcessors.push({
      name: "capture",
      phase: "main",
      process: async (ctx: PostProcessorContext) => {
        captured = ctx.trunk?.branchRecords ?? [];
      },
    });

    const initial = [
      message("u1", "user", "one last thing"),
      message("a1", "assistant", "sure thing"),
    ];
    const { agent, getSession } = createAgent(initial);
    const { coordinator, trunkState } = makeCoordinator(db, agent, regs);

    const file = join(dir, "yesterday.jsonl");
    await writeFile(file, "");
    trunkState.addUnclosed(file);

    await coordinator.recoverStaleTrunks();

    // The live branch was collapsed once as a topic branch, via the LLM summary path.
    const session = getSession(file);
    expect(session?.branchCalls).toHaveLength(1);
    expect(session?.branchCalls[0]?.details).toMatchObject({
      customType: BRANCH_SUMMARY,
      branchId: "topic-1",
      kind: "topic",
      originalLeafId: "a1",
      baseId: null,
      reason: "trunk close",
    });

    // ...and the just-collapsed branch is visible to the extraction phase and to getBranchRecords.
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({ branchId: "topic-1", originalLeafId: "a1" });
    expect(getBranchRecords(session?.session as AgentSession)).toHaveLength(1);

    // A clean close retires the trunk and records when it ran — the coordinator clock at the close.
    expect(trunkState.listUnclosed()).toEqual([]);
    expect(trunkState.getLastCloseAt()).toBe("2026-06-15T10:00:00.000Z");
  });

  it("runs the trunk-close summary at its tier's thinking level", async () => {
    completeSimpleMock.mockResolvedValue(assistantResult("summary"));

    const initial = [
      message("u1", "user", "one last thing"),
      message("a1", "assistant", "sure thing"),
    ];
    // The processor role carrying a level, as `[agent].processor = "provider/model:low"` writes it.
    // The summarizer hands `complete` its tier and nothing else, so the level sent is the tier's.
    const { agent, getSession } = createAgent(initial, "low");
    const { coordinator, trunkState } = makeCoordinator(db, agent);

    const file = join(dir, "yesterday.jsonl");
    await writeFile(file, "");
    trunkState.addUnclosed(file);

    await coordinator.recoverStaleTrunks();

    expect(getSession(file)?.branchCalls).toHaveLength(1);
    expect(completeSimpleMock).toHaveBeenCalledTimes(1);
    expect(completeSimpleMock.mock.calls[0]?.[2]).toMatchObject({ reasoning: "low" });
  });

  it("skips the collapse when the live branch has no assistant turn", async () => {
    completeSimpleMock.mockResolvedValue(assistantResult("summary"));

    let ran = false;
    const regs = createRegistrations();
    regs.postProcessors.push({
      name: "capture",
      phase: "main",
      process: async () => {
        ran = true;
      },
    });

    // Only a user turn — no assistant reply to collapse.
    const initial = [message("u1", "user", "hello?")];
    const { agent, getSession } = createAgent(initial);
    const { coordinator, trunkState } = makeCoordinator(db, agent, regs);

    const file = join(dir, "yesterday.jsonl");
    await writeFile(file, "");
    trunkState.addUnclosed(file);

    await coordinator.recoverStaleTrunks();

    expect(getSession(file)?.branchCalls).toHaveLength(0);
    expect(completeSimpleMock).not.toHaveBeenCalled();
    // Post-processing still runs (the empty-branch guard is a success, not a failure).
    expect(ran).toBe(true);
    expect(trunkState.listUnclosed()).toEqual([]);
  });

  it("aborts the close (trunk not retired) when the collapse fails", async () => {
    completeSimpleMock.mockRejectedValue(new Error("model down"));

    const initial = [
      message("u1", "user", "one last thing"),
      message("a1", "assistant", "sure thing"),
    ];
    const { agent, getSession } = createAgent(initial);
    const { coordinator, trunkState } = makeCoordinator(db, agent);

    const file = join(dir, "yesterday.jsonl");
    await writeFile(file, "");
    trunkState.addUnclosed(file);

    await coordinator.recoverStaleTrunks();

    // The summary threw before any branch_summary was written…
    expect(getSession(file)?.branchCalls).toHaveLength(0);
    // …so the trunk stays unclosed for the next recovery to retry rather than retiring with content lost…
    expect(trunkState.listUnclosed()).toEqual([file]);
    // …and no close is recorded: the trunk was not closed, so this must not count as the day's close
    // (the nightly trigger yields only to a close that ran).
    expect(trunkState.getLastCloseAt()).toBeNull();
  });

  it("is idempotent — a second close does not re-collapse", async () => {
    completeSimpleMock.mockResolvedValue(assistantResult("summary"));

    const initial = [
      message("u1", "user", "one last thing"),
      message("a1", "assistant", "sure thing"),
    ];
    const { agent, getSession } = createAgent(initial);
    const { coordinator, trunkState } = makeCoordinator(db, agent);

    const file = join(dir, "yesterday.jsonl");
    await writeFile(file, "");
    trunkState.addUnclosed(file);

    await coordinator.recoverStaleTrunks();
    expect(getSession(file)?.branchCalls).toHaveLength(1);

    // Re-close the SAME session (recovery re-running after a partial failure): the leaf was re-seated
    // onto the summary, so the empty-branch guard skips a second collapse.
    trunkState.addUnclosed(file);
    await coordinator.recoverStaleTrunks();

    expect(getSession(file)?.branchCalls).toHaveLength(1);
  });
});

describe("Coordinator trunk close — handoff after a restart", () => {
  const LIVE = [message("u1", "user", "one last thing"), message("a1", "assistant", "sure thing")];
  /** Where `createAgent` opens a trunk created without a file: the trunk that follows a close. */
  const NEXT_FILE = "/tmp/new.jsonl";

  /** An earlier-day trunk left live by a self-initiated restart (`record` defaults to that trunk). */
  const restartedTrunk = (trunkState: TrunkState, file: string, record = file): void => {
    trunkState.promoteToActive({
      sessionFile: file,
      day: "2026-06-14",
      openedAt: "2026-06-14T22:10:00Z",
    });
    trunkState.recordRestart({ sessionFile: record, requestedAt: REQUESTED_AT });
  };

  it("records a handoff when the trunk a restart left live closes at startup", async () => {
    answerCompletions();
    const { agent, getSession } = createAgent(LIVE);
    const { coordinator, trunkState, log } = makeCoordinator(db, agent);

    const file = join(dir, "yesterday.jsonl");
    await writeFile(file, "");
    restartedTrunk(trunkState, file);

    await coordinator.recoverStaleTrunks();

    // Closed exactly as any earlier-day trunk: collapsed, post-processed, retired under its own day,
    // with the pointer and the restart record cleared.
    expect(getSession(file)?.branchCalls).toHaveLength(1);
    expect(trunkState.listUnclosed()).toEqual([]);
    expect(trunkState.getActive()).toBeNull();
    expect(trunkState.getLastCloseAt()).toBe("2026-06-15T10:00:00.000Z");
    expect(trunkState.getRestart()).toBeNull();

    // The brief is on record for the trunk opened next, dated by the trunk and by the restart.
    expect(trunkState.takeHandoff()).toEqual({
      day: "2026-06-14",
      restartRequestedAt: REQUESTED_AT,
      text: BRIEF,
    });
    expect(log.info).toHaveBeenCalledWith(
      { sessionFile: file, day: "2026-06-14" },
      "closing the trunk a restart left live — handing its live topic to the next trunk",
    );
  });

  it("records no handoff when the restart record names another trunk", async () => {
    answerCompletions();
    const { agent, getSession } = createAgent(LIVE);
    const { coordinator, trunkState } = makeCoordinator(db, agent);

    const file = join(dir, "yesterday.jsonl");
    await writeFile(file, "");
    restartedTrunk(trunkState, file, join(dir, "elsewhere.jsonl"));

    await coordinator.recoverStaleTrunks();

    // A live topic, but no restart on record for THIS trunk: the collapse alone runs.
    expect(getSession(file)?.branchCalls).toHaveLength(1);
    expect(completeSimpleMock).toHaveBeenCalledTimes(1);
    expect(handoffCall()).toBeUndefined();
    expect(trunkState.takeHandoff()).toBeNull();
    expect(trunkState.getRestart()).toBeNull();
  });

  it("records no handoff for another stale trunk closed beside the restarted one", async () => {
    answerCompletions();
    // Two trunks for this boot to close: an older one left unclosed with a live topic, and the restarted
    // trunk — whose own live topic is empty, so a brief from the OTHER trunk would be the one on record.
    const other = join(dir, "other.jsonl");
    const restarted = join(dir, "restarted.jsonl");
    await writeFile(other, "");
    await writeFile(restarted, "");
    const withTopic = createAgent(LIVE);
    const empty = createAgent([message("u1", "user", "hello?")]);
    const agent = {
      ...withTopic.agent,
      open: vi.fn(async (options?: { sessionFile?: string }) =>
        (options?.sessionFile === restarted ? empty.agent : withTopic.agent).open(options),
      ),
    } as unknown as AgentManager;
    const { coordinator, trunkState } = makeCoordinator(db, agent);
    trunkState.addUnclosed(other);
    restartedTrunk(trunkState, restarted);

    await coordinator.recoverStaleTrunks();

    // Both closed as earlier-day trunks; only the restarted one was ever a candidate to hand on, and
    // it had nothing under way.
    expect(withTopic.getSession(other)?.branchCalls).toHaveLength(1);
    expect(trunkState.listUnclosed()).toEqual([]);
    expect(completeSimpleMock).toHaveBeenCalledTimes(1);
    expect(handoffCall()).toBeUndefined();
    expect(trunkState.takeHandoff()).toBeNull();
  });

  it("records no handoff at a recovery that follows no restart", async () => {
    answerCompletions();
    const { agent, getSession } = createAgent(LIVE);
    const { coordinator, trunkState } = makeCoordinator(db, agent);

    const file = join(dir, "yesterday.jsonl");
    await writeFile(file, "");
    trunkState.addUnclosed(file);

    await coordinator.recoverStaleTrunks();

    expect(getSession(file)?.branchCalls).toHaveLength(1);
    expect(completeSimpleMock).toHaveBeenCalledTimes(1);
    expect(handoffCall()).toBeUndefined();
    expect(trunkState.takeHandoff()).toBeNull();
  });

  it("records no handoff at the nightly close", async () => {
    answerCompletions();
    const { agent, getSession } = createAgent(LIVE);
    const { coordinator, trunkState } = makeCoordinator(db, agent);

    await firstTurn(
      coordinator,
      () => getSession(NEXT_FILE)?.session as AgentSession,
      () => coordinator.closeTrunkIfDue(),
    );

    // The live topic collapsed for extraction; nothing was handed on.
    expect(completeSimpleMock).toHaveBeenCalledTimes(1);
    expect(handoffCall()).toBeUndefined();
    expect(trunkState.takeHandoff()).toBeNull();
    expect(trunkState.getActive()).toBeNull();
  });

  it("records no handoff at the lazy backstop", async () => {
    answerCompletions();
    const { agent, getSession } = createAgent(LIVE);
    const { coordinator, trunkState } = makeCoordinator(db, agent);

    const file = join(dir, "yesterday.jsonl");
    await writeFile(file, "");
    trunkState.promoteToActive({
      sessionFile: file,
      day: "2026-06-14",
      openedAt: "2026-06-14T22:10:00Z",
    });

    // The first message of a later day: the backstop closes yesterday's trunk, then today's opens.
    await firstTurn(coordinator, () => getSession(NEXT_FILE)?.session as AgentSession);

    expect(getSession(file)?.branchCalls).toHaveLength(1);
    expect(completeSimpleMock).toHaveBeenCalledTimes(1);
    expect(handoffCall()).toBeUndefined();
    expect(trunkState.getActive()?.sessionFile).toBe(NEXT_FILE);
    expect(trunkState.takeHandoff()).toBeNull();
    expect(getSession(NEXT_FILE)?.handoffs).toEqual([]);
  });

  it("records no handoff when the restarted trunk's live topic is empty", async () => {
    answerCompletions();
    let ran = false;
    const regs = createRegistrations();
    regs.postProcessors.push({
      name: "capture",
      phase: "main",
      process: async () => {
        ran = true;
      },
    });
    // Only a user turn: nothing was under way to hand on.
    const { agent, getSession } = createAgent([message("u1", "user", "hello?")]);
    const { coordinator, trunkState } = makeCoordinator(db, agent, regs);

    const file = join(dir, "yesterday.jsonl");
    await writeFile(file, "");
    restartedTrunk(trunkState, file);

    await coordinator.recoverStaleTrunks();

    expect(getSession(file)?.branchCalls).toHaveLength(0);
    expect(completeSimpleMock).not.toHaveBeenCalled();
    expect(trunkState.takeHandoff()).toBeNull();
    // Post-processing still runs: an empty live topic is a clean close.
    expect(ran).toBe(true);
    expect(trunkState.listUnclosed()).toEqual([]);
  });

  it("a failed handoff call leaves the close clean and records nothing", async () => {
    answerCompletions(new Error("model down"));
    const { agent, getSession } = createAgent(LIVE);
    const { coordinator, trunkState, log } = makeCoordinator(db, agent);

    const file = join(dir, "yesterday.jsonl");
    await writeFile(file, "");
    restartedTrunk(trunkState, file);

    await coordinator.recoverStaleTrunks();

    // The close is the collapse's alone: clean, retired, recorded as the day's close.
    expect(getSession(file)?.branchCalls).toHaveLength(1);
    expect(trunkState.listUnclosed()).toEqual([]);
    expect(trunkState.getLastCloseAt()).toBe("2026-06-15T10:00:00.000Z");
    expect(trunkState.takeHandoff()).toBeNull();
    expect(log.warn).toHaveBeenCalledWith(
      { err: expect.any(Error), sessionFile: file, day: "2026-06-14" },
      "trunk handoff failed — the next trunk starts without one",
    );
  });

  it("a blank handoff records nothing", async () => {
    answerCompletions("   ");
    const { agent, getSession } = createAgent(LIVE);
    const { coordinator, trunkState, log } = makeCoordinator(db, agent);

    const file = join(dir, "yesterday.jsonl");
    await writeFile(file, "");
    restartedTrunk(trunkState, file);

    await coordinator.recoverStaleTrunks();

    expect(getSession(file)?.branchCalls).toHaveLength(1);
    expect(trunkState.listUnclosed()).toEqual([]);
    expect(trunkState.takeHandoff()).toBeNull();
    expect(log.warn).toHaveBeenCalledWith(
      { sessionFile: file, day: "2026-06-14" },
      "trunk handoff came back blank — the next trunk starts without one",
    );
  });

  it("a failed collapse at a restart close leaves the trunk unclosed and a recorded brief is still delivered", async () => {
    // The collapse's summary call fails; the handoff's succeeds.
    completeSimpleMock.mockImplementation(
      async (_model: unknown, context: { systemPrompt?: string }) => {
        if (context.systemPrompt === HANDOFF_SYSTEM) return assistantResult(BRIEF);
        throw new Error("model down");
      },
    );
    const { agent, getSession } = createAgent(LIVE);
    const { coordinator, trunkState } = makeCoordinator(db, agent);

    const file = join(dir, "yesterday.jsonl");
    await writeFile(file, "");
    restartedTrunk(trunkState, file);

    await coordinator.recoverStaleTrunks();

    // The close is abandoned as for any failed collapse: the trunk stays unclosed for a retry, no
    // close is recorded, and the pointer and the restart record are consumed all the same.
    expect(getSession(file)?.branchCalls).toHaveLength(0);
    expect(trunkState.listUnclosed()).toEqual([file]);
    expect(trunkState.getLastCloseAt()).toBeNull();
    expect(trunkState.getActive()).toBeNull();
    expect(trunkState.getRestart()).toBeNull();

    // The brief was recorded before the outcome was known, and the trunk opened next carries it.
    await firstTurn(coordinator, () => getSession(NEXT_FILE)?.session as AgentSession);
    expect(getSession(NEXT_FILE)?.handoffs).toEqual([
      { customType: TRUNK_HANDOFF, content: expect.stringContaining(BRIEF), display: false },
    ]);
  });

  it("hands the collapse and the handoff the same live-branch turns", async () => {
    answerCompletions();
    const { agent } = createAgent(LIVE);
    const { coordinator, trunkState } = makeCoordinator(db, agent);

    const file = join(dir, "yesterday.jsonl");
    await writeFile(file, "");
    restartedTrunk(trunkState, file);

    await coordinator.recoverStaleTrunks();

    const turns = completeSimpleMock.mock.calls.map((call) => ({
      prompt: (call[1] as { systemPrompt?: string }).systemPrompt,
      turns: turnsOf(call),
    }));
    expect(turns).toHaveLength(2);
    // Which call is which is read by system prompt; both were handed the live topic, not the summary
    // the collapse writes over it.
    expect(turns.find((call) => call.prompt === HANDOFF_SYSTEM)?.turns).toBe(LIVE_TOPIC);
    expect(turns.find((call) => call.prompt !== HANDOFF_SYSTEM)?.turns).toBe(LIVE_TOPIC);
  });

  it("the first trunk after a restart carries the brief", async () => {
    answerCompletions();
    const { agent, getSession } = createAgent(LIVE);
    const { coordinator, trunkState, log } = makeCoordinator(db, agent);

    const file = join(dir, "yesterday.jsonl");
    await writeFile(file, "");
    restartedTrunk(trunkState, file);
    await coordinator.recoverStaleTrunks();

    await firstTurn(coordinator, () => getSession(NEXT_FILE)?.session as AgentSession);
    const next = getSession(NEXT_FILE);

    // The trunk opened first after the restart opens with the brief as one hidden entry, and the
    // first turn's message follows it.
    expect(trunkState.getActive()?.sessionFile).toBe(NEXT_FILE);
    expect(next?.handoffs).toHaveLength(1);
    expect(next?.handoffs[0]?.customType).toBe(TRUNK_HANDOFF);
    expect(next?.handoffs[0]?.display).toBe(false);
    expect(next?.handoffs[0]?.content).toMatch(
      new RegExp(
        `^<trunk-handoff day="2026-06-14" restarted-at="2026-06-15 01:53 UTC">\nTachikoma restarted in the middle of the work below[^\n]*\n\n${BRIEF.replaceAll(".", "\\.")}\n</trunk-handoff>$`,
      ),
    );
    expect(next?.session.refreshContext).toHaveBeenCalledTimes(1);
    expect(log.info).toHaveBeenCalledWith(
      { day: "2026-06-14", chars: BRIEF.length },
      "trunk handoff attached",
    );
    expect(next?.prompts).toEqual(["did the check pass?"]);
    // Delivered once.
    expect(trunkState.takeHandoff()).toBeNull();
  });
});
