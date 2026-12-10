import type { Api, ClassifierApi, ClassifierModel, Model } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import {
  type ChatJobEntry,
  type ClassificationJob,
  type ClassifierJobEntry,
  type JobAttemptContext,
  type JobEntry,
  type JobShapes,
  runClassificationJob,
} from "../../src/agent/classifier-jobs.ts";
import type { ChoiceRequest } from "../../src/agent/side-run.ts";
import { textMessage } from "../../src/domain/message.ts";
import { SESSION_TOPIC_CHANGED_EVENT } from "../../src/events.ts";
import type {
  AppContext,
  InboundContext,
  InboundMiddleware,
  TrunkInbound,
} from "../../src/extensions/api.ts";
import { TANGENT_FOCUS_CUSTOM_TYPE } from "../../src/extensions/boundary/focus.ts";
import boundary from "../../src/extensions/boundary/index.ts";
import { RELATED_BRANCH_CUSTOM_TYPE } from "../../src/extensions/boundary/related.ts";
import { BOOMERANG_STATE } from "../../src/sessions/trunk.ts";

const fakeLog = { info: vi.fn(), error: vi.fn(), debug: vi.fn(), warn: vi.fn() };

// --- The fake side runner's classification jobs (a structural fake: no provider, no network) ---

/** The classifier role's own chat entry — a job's whole list when no list is written for it. */
const roleEntry: ChatJobEntry = {
  kind: "chat",
  source: "role",
  ref: "zai/glm-5.4:low",
  model: { provider: "zai", id: "glm-5.4" } as unknown as Model<Api>,
  thinkingLevel: "low",
};

/** A classifier-type entry: TypeSafe's Jev, a pi classifier model. */
const jevEntry: ClassifierJobEntry = {
  kind: "classifier",
  source: "list",
  ref: "typesafe/jev-latest",
  model: {
    provider: "typesafe",
    id: "jev-latest",
    type: "classifier",
  } as unknown as ClassifierModel<ClassifierApi>,
};

interface SetupConfig {
  enabled?: boolean;
  autoSetCheckpoint?: boolean;
  autoSummarizeToCheckpoint?: boolean;
}

interface SetupResult {
  middleware: InboundMiddleware;
  shadowFork: ReturnType<typeof vi.fn>;
  complete: ReturnType<typeof vi.fn>;
  classify: ReturnType<typeof vi.fn>;
  /** The fake side runner's `choose`: what a classifier-type entry answers. */
  choose: ReturnType<typeof vi.fn>;
  /** The fake side runner's `runJob`: the real fallback runner over each job's entries. */
  runJob: ReturnType<typeof vi.fn>;
  deliver: ReturnType<typeof vi.fn>;
  status: ReturnType<typeof vi.fn>;
  emit: ReturnType<typeof vi.fn>;
  registeredFactory: boolean;
  /**
   * The entries the fake runner walks for one job. A job given none runs the chat shape over the
   * classifier role's own entry, as a job with no list does.
   */
  setJobEntries: (job: ClassificationJob, entries: readonly JobEntry[]) => void;
}

const setup = (config: SetupConfig = {}): SetupResult => {
  const { enabled = true, autoSetCheckpoint = true, autoSummarizeToCheckpoint = true } = config;
  let middleware: InboundMiddleware | null = null;
  let registeredFactory = false;

  const shadowFork = vi.fn();
  const complete = vi.fn().mockResolvedValue("a summary");
  // Default to a clean no-match so findRelatedBranch returns null without logging an error; tests that
  // want a related-branch match override this.
  const classify = vi.fn().mockResolvedValue({ branchId: null, reason: "none" });
  const choose = vi.fn();
  const entriesOf = new Map<ClassificationJob, readonly JobEntry[]>();
  const runJob = vi.fn().mockImplementation(
    <T>(
      job: ClassificationJob,
      shapes: JobShapes<T>,
      options: { signal?: AbortSignal } = {},
    ): Promise<T> =>
      runClassificationJob(job, entriesOf.get(job) ?? [roleEntry], shapes, {
        log: { debug: fakeLog.debug, warn: fakeLog.warn },
        signal: options.signal,
      }),
  );
  const deliver = vi.fn();
  const status = vi.fn();
  const emit = vi.fn();

  const app = {
    extensionConfig: { enabled, autoSetCheckpoint, autoSummarizeToCheckpoint },
    inbound: {
      use: (registered: InboundMiddleware) => {
        middleware = registered;
      },
    },
    agent: {
      use: () => {
        registeredFactory = true;
      },
      side: { complete, classify, choose, runJob },
      shadowFork,
      branchFile: vi.fn(),
    },
    channels: { deliver },
    sessions: { activeTrunkSession: () => null },
    events: { emit },
    status,
    log: fakeLog,
  } as unknown as AppContext<{
    enabled: boolean;
    autoSetCheckpoint: boolean;
    autoSummarizeToCheckpoint: boolean;
  }>;

  boundary.setup(app);

  return {
    middleware: middleware as unknown as InboundMiddleware,
    shadowFork,
    complete,
    classify,
    choose,
    runJob,
    deliver,
    status,
    emit,
    registeredFactory,
    setJobEntries: (job, entries) => {
      entriesOf.set(job, entries);
    },
  };
};

/**
 * A live trunk session whose sessionManager records the collapse (branchWithSummary). `liveBranch`
 * is what the session answers for the live branch's entries and leaf: what the middleware hands the
 * topic-shift decision for a classifier-type entry's conversation.
 */
const makeTrunk = (
  overrides: Partial<TrunkInbound> = {},
  liveBranch: { entries: unknown[]; leafId: string } = { entries: [], leafId: "leaf" },
): TrunkInbound => {
  const branchWithSummary = vi.fn().mockReturnValue("summary-id");
  const session = {
    systemPrompt: "you are helpful",
    refreshContext: vi.fn(),
    sessionManager: {
      branchWithSummary,
      getBranch: () => [
        {
          id: "leaf",
          type: "message",
          message: { role: "assistant", content: [{ type: "text", text: "done" }] },
        },
      ],
      getLeafId: () => liveBranch.leafId,
      getEntries: () => liveBranch.entries,
      appendCustomEntry: vi.fn().mockReturnValue("c-1"),
      appendCustomMessageEntry: vi.fn().mockReturnValue("c-2"),
      getEntry: (id: string) =>
        id === "summary-topic-1"
          ? { id, type: "branch_summary", summary: "earlier topic summary" }
          : undefined,
    },
  } as unknown as AgentSession;

  const branchRecords = overrides.branchRecords ?? [];

  return {
    session,
    sessionFile: "/tmp/trunk.jsonl",
    currentBaseId: null,
    branchRecords,
    liveBranchId: `topic-${branchRecords.length + 1}`,
    hasAssistantTurnSinceBase: true,
    checkpointId: null,
    lastAutoDecision: null,
    ...overrides,
  };
};

const context = (trunk: TrunkInbound | null): InboundContext => ({ trunk });

const messageEntry = (id: string, role: "user" | "assistant", text: string) => ({
  type: "message" as const,
  id,
  parentId: null,
  timestamp: "2026-06-15T00:00:00Z",
  message: { role, content: [{ type: "text", text }] },
});

/**
 * A trunk session whose `getBranch` returns a fixed leaf path, so `checkpointHasTangent` is
 * deterministic: pass a branch that starts at the checkpoint id and is followed (or not) by message
 * turns. Used for the auto summarize-to-checkpoint path, which runs the real `checkpointHasTangent` +
 * `summarizeCurrentTangent` against the session.
 */
const trunkWithBranch = (
  branch: Array<ReturnType<typeof messageEntry>>,
  overrides: Partial<TrunkInbound> = {},
): TrunkInbound => {
  const session = {
    systemPrompt: "you are helpful",
    refreshContext: vi.fn(),
    sessionManager: {
      branchWithSummary: vi.fn().mockReturnValue("tangent-summary-id"),
      appendCustomEntry: vi.fn().mockReturnValue("c-1"),
      appendCustomMessageEntry: vi.fn().mockReturnValue("c-2"),
      getBranch: () => branch,
      getEntries: () => [],
      getEntry: () => undefined,
      getLeafId: () => "leaf",
    },
  } as unknown as AgentSession;

  return makeTrunk({ session, ...overrides });
};

/**
 * Fork mock whose turn resolves with the given classifier JSON. `ask` is the read the decision's
 * chat shape makes; `prompt` sits beside it as on a real fork.
 */
const forkDeciding = (decision: string) => ({
  ask: vi.fn().mockResolvedValue(`{"decision":"${decision}","reason":"r"}`),
  prompt: vi.fn().mockResolvedValue(`{"decision":"${decision}","reason":"r"}`),
  dispose: vi.fn().mockResolvedValue(undefined),
});

describe("boundary middleware", () => {
  it("registers the ask_branch tool factory", () => {
    expect(setup().registeredFactory).toBe(true);
  });

  it("checkpoints a system-origin side task (boundary:skip, origin:system) when a main line is parkable", async () => {
    const { middleware, shadowFork } = setup();
    const trunk = makeTrunk({ checkpointId: null, hasAssistantTurnSinceBase: true });
    const next = vi.fn();
    const message = textMessage("test", "📋 Daily review digest");
    message.metadata.boundary = "skip";
    message.metadata.origin = "system";

    await middleware(message, context(trunk), next);

    // No classification — system-origin turns never reach the classifier.
    expect(shadowFork).not.toHaveBeenCalled();
    // The main line is parked: a checkpoint is set…
    expect(trunk.session.sessionManager.appendCustomEntry).toHaveBeenCalledWith(
      BOOMERANG_STATE,
      expect.objectContaining({ checkpointId: "leaf" }),
    );
    // …and the tangent-focus instruction is injected for the side task.
    expect(trunk.session.sessionManager.appendCustomMessageEntry).toHaveBeenCalledWith(
      TANGENT_FOCUS_CUSTOM_TYPE,
      expect.any(String),
      false,
      undefined,
    );
    // Informational header (not a /rollback target — system turns aren't user messages for the counter).
    expect(message.metadata.decisionHeader).toMatchObject({
      label: "📌 Checkpoint set",
      rollbackable: false,
      reaction: "💔",
    });
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("does not checkpoint a system-origin side task that is a replay (framing already applied)", async () => {
    const { middleware } = setup();
    const trunk = makeTrunk({ checkpointId: null, hasAssistantTurnSinceBase: true });
    const next = vi.fn();
    const message = textMessage("test", "replayed triggering message");
    message.metadata.boundary = "skip";
    message.metadata.origin = "system";
    message.metadata.replay = true;

    await middleware(message, context(trunk), next);

    expect(trunk.session.sessionManager.appendCustomEntry).not.toHaveBeenCalled();
    expect(trunk.session.sessionManager.appendCustomMessageEntry).not.toHaveBeenCalled();
    expect(message.metadata.decisionHeader).toBeUndefined();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("does not checkpoint a system-origin side task when autoSetCheckpoint is off (kill-switch)", async () => {
    const { middleware } = setup({ autoSetCheckpoint: false });
    const trunk = makeTrunk({ checkpointId: null, hasAssistantTurnSinceBase: true });
    const next = vi.fn();
    const message = textMessage("test", "digest");
    message.metadata.boundary = "skip";
    message.metadata.origin = "system";

    await middleware(message, context(trunk), next);

    expect(trunk.session.sessionManager.appendCustomEntry).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("does not checkpoint a system-origin side task when the main line is not parkable", async () => {
    const { middleware } = setup();
    const trunk = makeTrunk({ checkpointId: null, hasAssistantTurnSinceBase: false });
    const next = vi.fn();
    const message = textMessage("test", "digest");
    message.metadata.boundary = "skip";
    message.metadata.origin = "system";

    await middleware(message, context(trunk), next);

    expect(trunk.session.sessionManager.appendCustomEntry).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("does not checkpoint a system-origin side task when a checkpoint is already active", async () => {
    const { middleware } = setup();
    const trunk = makeTrunk({ checkpointId: "prior", hasAssistantTurnSinceBase: true });
    const next = vi.fn();
    const message = textMessage("test", "another tangent turn");
    message.metadata.boundary = "skip";
    message.metadata.origin = "system";

    await middleware(message, context(trunk), next);

    expect(trunk.session.sessionManager.appendCustomEntry).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("skips detection for a non-system skip message (appends with no checkpoint, no classify)", async () => {
    const { middleware, shadowFork } = setup();
    const trunk = makeTrunk();
    const next = vi.fn();
    const message = textMessage("test", "scheduled task");
    message.metadata.boundary = "skip";

    await middleware(message, context(trunk), next);

    expect(shadowFork).not.toHaveBeenCalled();
    expect(trunk.session.sessionManager.appendCustomEntry).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("skips detection when there is no trunk", async () => {
    const { middleware, shadowFork } = setup();
    const next = vi.fn();

    await middleware(textMessage("test", "hi"), context(null), next);

    expect(shadowFork).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("forces a collapse on /new when the branch has an assistant turn", async () => {
    const { middleware, shadowFork, emit } = setup();
    const trunk = makeTrunk({ hasAssistantTurnSinceBase: true });
    const next = vi.fn();
    const message = textMessage("test", "start over");
    message.metadata.forceNew = true;

    await middleware(message, context(trunk), next);

    // Forced shift: no classifier, but the branch collapsed.
    expect(shadowFork).not.toHaveBeenCalled();
    expect(trunk.session.sessionManager.branchWithSummary).toHaveBeenCalledTimes(1);
    // /new signals the topic change so downstream per-branch state (proactive skills) resets.
    expect(emit).toHaveBeenCalledWith(SESSION_TOPIC_CHANGED_EVENT, { reason: "/new" });
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("skips the forced collapse on /new for an empty branch", async () => {
    const { middleware } = setup();
    const trunk = makeTrunk({ hasAssistantTurnSinceBase: false });
    const next = vi.fn();
    const message = textMessage("test", "start over");
    message.metadata.forceNew = true;

    await middleware(message, context(trunk), next);

    expect(trunk.session.sessionManager.branchWithSummary).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("collapses the current branch on a classified shift", async () => {
    const { middleware, shadowFork, emit } = setup();
    shadowFork.mockResolvedValue(forkDeciding("shift"));

    const trunk = makeTrunk();
    const next = vi.fn();

    await middleware(textMessage("test", "let's talk about taxes"), context(trunk), next);

    expect(shadowFork).toHaveBeenCalledTimes(1);
    expect(trunk.session.sessionManager.branchWithSummary).toHaveBeenCalledTimes(1);
    // An auto-detected shift signals the topic change (auto-only rollback bookkeeping happens too).
    expect(emit).toHaveBeenCalledWith(SESSION_TOPIC_CHANGED_EVENT, { reason: "auto-shift" });
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("does not collapse on a classified continue", async () => {
    const { middleware, shadowFork, emit } = setup();
    shadowFork.mockResolvedValue(forkDeciding("continue"));

    const trunk = makeTrunk();
    const next = vi.fn();

    await middleware(textMessage("test", "and then?"), context(trunk), next);

    expect(shadowFork).toHaveBeenCalledTimes(1);
    expect(trunk.session.sessionManager.branchWithSummary).not.toHaveBeenCalled();
    // No topic change on a continue → no event.
    expect(emit).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  // The decision is the `topicShift` classification job: a classifier-type entry answers one choice
  // question over the live branch's conversation, and its decision is applied exactly as a fork's is.
  it("a classifier entry decides without a fork and the middleware applies the decision", async () => {
    const { middleware, choose, runJob, setJobEntries, shadowFork, emit } = setup();
    setJobEntries("topicShift", [jevEntry]);
    choose.mockResolvedValue({
      choice: "shift",
      probabilities: { continue: 0.05, shift: 0.9, "set-checkpoint": 0.05 },
      confidence: 0.9,
    });

    // A live trunk whose session holds three turns on its leaf's path. Each entry names its parent:
    // with no parent, the leaf's path is the leaf alone.
    const trunk = makeTrunk(
      {},
      {
        leafId: "e3",
        entries: [
          messageEntry("e1", "user", "how do the taxes work?"),
          { ...messageEntry("e2", "assistant", "you owe nothing yet"), parentId: "e1" },
          { ...messageEntry("e3", "user", "good"), parentId: "e2" },
        ],
      },
    );
    const next = vi.fn();
    const message = textMessage("test", "let's talk about taxes");

    await middleware(message, context(trunk), next);

    // No fork was opened. The job ran with two arguments — no signal and no deadline of Tachikoma's
    // — and the classifier entry answered one question, as the list's only entry.
    expect(shadowFork).not.toHaveBeenCalled();
    expect(runJob.mock.calls[0]).toHaveLength(2);
    expect(choose).toHaveBeenCalledTimes(1);

    const [entry, request, attempt] = choose.mock.calls[0] as [
      ClassifierJobEntry,
      ChoiceRequest,
      JobAttemptContext,
    ];
    expect(entry).toEqual(jevEntry);
    expect(attempt).toEqual({ isLast: true, signal: undefined });

    // The question is built from what the middleware hands over: the live branch's conversation,
    // rendered from the session's entries, and the candidate message.
    expect(request.state.conversation).toBe(
      ["[User]: how do the taxes work?", "[Assistant]: you owe nothing yet", "[User]: good"].join(
        "\n\n",
      ),
    );
    expect(request.state.instructions).toContain(
      "<candidate_user_message>\nlet's talk about taxes\n</candidate_user_message>",
    );
    // No checkpoint is active, so set-checkpoint is the checkpoint decision on offer.
    expect(Object.keys(request.question.criteria)).toEqual(["continue", "shift", "set-checkpoint"]);

    // The decision is applied as a fork's is: the branch collapsed, the topic change signalled, the
    // shifted response headed, and the message streamed as the new topic's first turn.
    expect(trunk.session.sessionManager.branchWithSummary).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith(SESSION_TOPIC_CHANGED_EVENT, { reason: "auto-shift" });
    expect(message.metadata.decisionHeader).toMatchObject({
      label: "🆕 New topic",
      rollbackable: true,
    });
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("skips classification entirely when detection is disabled", async () => {
    const { middleware, shadowFork } = setup({ enabled: false });
    const trunk = makeTrunk();
    const next = vi.fn();

    await middleware(textMessage("test", "anything"), context(trunk), next);

    expect(shadowFork).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("still honors /new when detection is disabled", async () => {
    const { middleware } = setup({ enabled: false });
    const trunk = makeTrunk();
    const next = vi.fn();
    const message = textMessage("test", "start over");
    message.metadata.forceNew = true;

    await middleware(message, context(trunk), next);

    expect(trunk.session.sessionManager.branchWithSummary).toHaveBeenCalledTimes(1);
  });

  it("sets a checkpoint and streams trailing text after /checkpoint <text> (skipping the classifier)", async () => {
    const { middleware, shadowFork, deliver } = setup();
    const trunk = makeTrunk();
    const next = vi.fn();
    const message = textMessage("test", "/checkpoint let me look into this quickly");
    message.metadata.command = "checkpoint";

    await middleware(message, context(trunk), next);

    // Checkpoint set (focus injected) and the trailing text is stripped onto the message to stream.
    expect(trunk.session.sessionManager.appendCustomMessageEntry).toHaveBeenCalledWith(
      TANGENT_FOCUS_CUSTOM_TYPE,
      expect.any(String),
      false,
      undefined,
    );
    expect(message.text).toBe("let me look into this quickly");
    expect(message.metadata.handled).toBeUndefined();
    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining("📌 Checkpoint set"),
        reaction: "💔",
      }),
    );
    // The trailing turn skips the classifier (the user explicitly parked the main line).
    expect(shadowFork).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("acks a bare /checkpoint without continuing (no turn)", async () => {
    const { middleware, shadowFork, deliver } = setup();
    const trunk = makeTrunk();
    const next = vi.fn();
    const message = textMessage("test", "/checkpoint");
    message.metadata.command = "checkpoint";

    await middleware(message, context(trunk), next);

    expect(message.metadata.handled).toBe(true);
    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining("📌 Checkpoint set"),
        reaction: "💔",
      }),
    );
    expect(shadowFork).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  // A collapsed earlier branch (topic-1); with one record the live branch is topic-2.
  const earlierBranchTrunk = (overrides: Partial<TrunkInbound> = {}): TrunkInbound =>
    makeTrunk({
      branchRecords: [
        {
          branchId: "topic-1",
          originalLeafId: "leaf-1",
          baseId: null,
          summaryEntryId: "summary-topic-1",
          lastExchange: "user: earlier\nassistant: earlier reply",
        },
      ],
      ...overrides,
    });

  it("forces a shift and injects context for a reply/reaction referencing an earlier branch", async () => {
    const { middleware, shadowFork, emit } = setup();
    const trunk = earlierBranchTrunk();
    const next = vi.fn();
    const message = textMessage("test", "back to the earlier thing");
    message.metadata.forcedBranchId = "topic-1";
    message.metadata.forcedTreeEntryId = "entry-x";

    await middleware(message, context(trunk), next);

    // Forced: no classifier, branch collapsed, and the referenced branch's context injected.
    expect(shadowFork).not.toHaveBeenCalled();
    expect(trunk.session.sessionManager.branchWithSummary).toHaveBeenCalledTimes(1);
    expect(trunk.session.sessionManager.appendCustomMessageEntry).toHaveBeenCalledTimes(1);
    // Jumping to an earlier branch is a topic change too.
    expect(emit).toHaveBeenCalledWith(SESSION_TOPIC_CHANGED_EVENT, { reason: "earlier-branch" });
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("/new pulls related-branch context like an auto-shift via the unified path", async () => {
    const { middleware, classify, emit } = setup();
    classify.mockResolvedValue({ branchId: "topic-1", reason: "same topic" });
    const trunk = earlierBranchTrunk();
    const next = vi.fn();
    const message = textMessage("test", "start over");
    message.metadata.forceNew = true;

    await middleware(message, context(trunk), next);

    // /new shares the auto-shift path: it collapses AND runs the related-branch matcher (classify
    // here is the matcher's side.classify, not the shift detector's shadowFork), injecting a pointer.
    expect(trunk.session.sessionManager.branchWithSummary).toHaveBeenCalledTimes(1);
    expect(classify).toHaveBeenCalledTimes(1);
    expect(trunk.session.sessionManager.appendCustomMessageEntry).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith(SESSION_TOPIC_CHANGED_EVENT, { reason: "/new" });
  });

  // The related-branch match is the `relatedBranch` classification job: a classifier-type entry
  // answers one choice question, and its pick is applied exactly as a chat match's is.
  it("a classifier entry's match injects the related-branch pointer like a chat match", async () => {
    const { middleware, choose, runJob, setJobEntries, classify, shadowFork } = setup();
    setJobEntries("relatedBranch", [jevEntry]);
    choose.mockResolvedValue({
      choice: "topic-1",
      probabilities: { "no-match": 0.05, "topic-1": 0.95 },
      confidence: 0.95,
    });
    const trunk = earlierBranchTrunk();
    const next = vi.fn();
    const message = textMessage("test", "back to that earlier thing");
    message.metadata.forceNew = true;

    await middleware(message, context(trunk), next);

    // The matcher ran on the job's list, and only the classifier entry answered.
    expect(runJob).toHaveBeenCalledWith("relatedBranch", expect.any(Object));
    expect(choose).toHaveBeenCalledTimes(1);
    expect(classify).not.toHaveBeenCalled();
    expect(shadowFork).not.toHaveBeenCalled();

    // The chosen branch's pointer is injected as it is for a chat match.
    expect(trunk.session.sessionManager.appendCustomMessageEntry).toHaveBeenCalledTimes(1);
    expect(trunk.session.sessionManager.appendCustomMessageEntry).toHaveBeenCalledWith(
      RELATED_BRANCH_CUSTOM_TYPE,
      expect.stringContaining("previous branch topic-1"),
      false,
      { branchId: "topic-1" },
    );
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("a classifier entry's no-match injects no related-branch pointer", async () => {
    const { middleware, choose, runJob, setJobEntries, classify } = setup();
    // A chat entry waits behind the classifier one: a failure would hand the call to it.
    setJobEntries("relatedBranch", [jevEntry, roleEntry]);
    choose.mockResolvedValue({
      choice: "no-match",
      probabilities: { "no-match": 0.96, "topic-1": 0.04 },
      confidence: 0.96,
    });
    const trunk = earlierBranchTrunk();
    const next = vi.fn();
    const message = textMessage("test", "start over");
    message.metadata.forceNew = true;

    await middleware(message, context(trunk), next);

    // "No match" is a result: nothing is injected, and no other entry is tried for it.
    expect(runJob).toHaveBeenCalledWith("relatedBranch", expect.any(Object));
    expect(choose).toHaveBeenCalledTimes(1);
    expect(classify).not.toHaveBeenCalled();
    expect(trunk.session.sessionManager.appendCustomMessageEntry).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  // The fail-open result of a match that fails on every entry is no pointer at all, and the
  // message is never held back for it.
  it("a match that fails on every entry injects no pointer, and the message goes on", async () => {
    const { middleware, classify, choose, runJob, setJobEntries } = setup();
    // A classifier entry with no credential, then the classifier role's chat entry answering with
    // something that is not JSON: each entry fails in its own way.
    setJobEntries("relatedBranch", [jevEntry, roleEntry]);
    choose.mockRejectedValue(new Error("Provider is not configured: typesafe"));
    const unparseable = new SyntaxError(
      "Unexpected token 'S', \"no branch here\" is not valid JSON",
    );
    classify.mockRejectedValue(unparseable);
    const trunk = earlierBranchTrunk();
    const next = vi.fn();
    const message = textMessage("test", "start over");
    message.metadata.forceNew = true;

    await middleware(message, context(trunk), next);

    // Each entry was asked once, and nothing is injected for the match.
    expect(runJob).toHaveBeenCalledWith("relatedBranch", expect.any(Object));
    expect(choose).toHaveBeenCalledTimes(1);
    expect(classify).toHaveBeenCalledTimes(1);
    expect(trunk.session.sessionManager.appendCustomMessageEntry).not.toHaveBeenCalled();

    // The fail-open line is the matcher's own, at error: it names every failed entry with its
    // reference and reason. The runner writes no line when every entry fails.
    const [bindings, line] = fakeLog.error.mock.calls[0] as [Record<string, unknown>, string];
    expect(fakeLog.error).toHaveBeenCalledTimes(1);
    expect(line).toBe("related-branch match failed — injecting no pointer");
    expect(bindings.failed).toEqual([
      {
        ref: "typesafe/jev-latest",
        reason: "provider error: Provider is not configured: typesafe",
      },
      { ref: "zai/glm-5.4:low", reason: `unparseable reply: ${unparseable.message}` },
    ]);

    // The message is never blocked: it goes on as the new topic's first turn.
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("records a /rollback target on an auto-shift but not on /new", async () => {
    // Auto-shift: the decision header (a /rollback target) is attached.
    const auto = setup();
    auto.shadowFork.mockResolvedValue(forkDeciding("shift"));
    const autoTrunk = makeTrunk();
    const autoMessage = textMessage("test", "new topic");
    await auto.middleware(autoMessage, context(autoTrunk), vi.fn());
    expect(autoMessage.metadata.decisionHeader).toMatchObject({
      label: "🆕 New topic",
      rollbackable: true,
      reaction: "🔥",
    });

    // /new: no decision header — manual /new is intentionally not a rollback target (R7).
    const manual = setup();
    const manualTrunk = makeTrunk();
    const manualMessage = textMessage("test", "start over");
    manualMessage.metadata.forceNew = true;
    await manual.middleware(manualMessage, context(manualTrunk), vi.fn());
    expect(manualMessage.metadata.decisionHeader).toBeUndefined();
  });

  it("appends without collapse when the forced reference is the live branch", async () => {
    const { middleware, shadowFork } = setup();
    // The live branch is topic-2 (one collapsed record). A reference to it just appends.
    const trunk = earlierBranchTrunk();
    const next = vi.fn();
    const message = textMessage("test", "more on this");
    message.metadata.forcedBranchId = "topic-2";

    await middleware(message, context(trunk), next);

    expect(shadowFork).not.toHaveBeenCalled();
    expect(trunk.session.sessionManager.branchWithSummary).not.toHaveBeenCalled();
    expect(trunk.session.sessionManager.appendCustomMessageEntry).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("falls through to the classifier for an unrecorded forced reference", async () => {
    const { middleware, shadowFork } = setup();
    shadowFork.mockResolvedValue(forkDeciding("continue"));
    const trunk = earlierBranchTrunk();
    const next = vi.fn();
    const message = textMessage("test", "huh");
    // A branch id that resolves to no record (e.g. a stale routing row) → normal detection.
    message.metadata.forcedBranchId = "topic-9";

    await middleware(message, context(trunk), next);

    expect(shadowFork).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("skips the empty-branch collapse on a forced shift but still injects context", async () => {
    const { middleware } = setup();
    const trunk = earlierBranchTrunk({ hasAssistantTurnSinceBase: false });
    const next = vi.fn();
    const message = textMessage("test", "earlier please");
    message.metadata.forcedBranchId = "topic-1";

    await middleware(message, context(trunk), next);

    // Empty current branch: no empty summary emitted, but the referenced branch's context is injected.
    expect(trunk.session.sessionManager.branchWithSummary).not.toHaveBeenCalled();
    expect(trunk.session.sessionManager.appendCustomMessageEntry).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("handles /checkpoint before the classifier: acks, marks handled, never classifies", async () => {
    const { middleware, shadowFork, deliver } = setup();
    const trunk = makeTrunk();
    const next = vi.fn();
    const message = textMessage("test", "/checkpoint");

    await middleware(message, context(trunk), next);

    expect(message.metadata.handled).toBe(true);
    expect(next).not.toHaveBeenCalled();
    expect(shadowFork).not.toHaveBeenCalled();
    // A checkpoint was written and the ack carries the label.
    expect(trunk.session.sessionManager.appendCustomEntry).toHaveBeenCalled();
    // The tangent-focus instruction is injected at checkpoint-set time (issue-411).
    expect(trunk.session.sessionManager.appendCustomMessageEntry).toHaveBeenCalledWith(
      TANGENT_FOCUS_CUSTOM_TYPE,
      expect.any(String),
      false,
      undefined,
    );
    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining("📌 Checkpoint set"),
        reaction: "💔",
        immediate: true,
      }),
    );
  });

  it("handles /back before the classifier even with no checkpoint (no-op notice)", async () => {
    const { middleware, shadowFork, deliver } = setup();
    const trunk = makeTrunk(); // no active checkpoint
    const next = vi.fn();
    const message = textMessage("test", "/back");

    await middleware(message, context(trunk), next);

    expect(message.metadata.handled).toBe(true);
    expect(next).not.toHaveBeenCalled();
    expect(shadowFork).not.toHaveBeenCalled();
    expect(trunk.session.sessionManager.branchWithSummary).not.toHaveBeenCalled();
    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringContaining("No checkpoint"), immediate: true }),
    );
  });

  it("handles a reply-quoted /checkpoint (command token stamped) before the classifier", async () => {
    const { middleware, shadowFork, deliver, status } = setup();
    const trunk = makeTrunk();
    const next = vi.fn();
    // The channel prepended a reply quote but stamped metadata.command from the raw text — so the
    // command is still recognized and never reaches the classifier (no "Checking conversation topic").
    const message = textMessage("test", "Replied to:\n> earlier\n\n/checkpoint");
    message.metadata.command = "checkpoint";

    await middleware(message, context(trunk), next);

    expect(message.metadata.handled).toBe(true);
    expect(next).not.toHaveBeenCalled();
    expect(shadowFork).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalledWith("Checking conversation topic…");
    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining("📌 Checkpoint set"),
        reaction: "💔",
        immediate: true,
      }),
    );
  });

  // ---- DLT-181 Batch 3: automatic set-checkpoint / summarize-to-checkpoint ----

  it("auto set-checkpoint writes the checkpoint + lastAutoDecision + header, and does not collapse", async () => {
    const { middleware, shadowFork } = setup();
    shadowFork.mockResolvedValue(forkDeciding("set-checkpoint"));
    const trunk = makeTrunk({ checkpointId: null });
    const next = vi.fn();
    const message = textMessage("test", "a quick related side question");

    await middleware(message, context(trunk), next);

    // No topic collapse — the message continues inline as the first tangent turn.
    expect(trunk.session.sessionManager.branchWithSummary).not.toHaveBeenCalled();
    // The auto decision was recorded and a checkpoint set (both append boomerang state). Asserted as
    // separate calls: the mock's getEntries=[] means readBoomerangState can't merge them into one
    // snapshot — that merge is a trunk.ts invariant exercised faithfully in collapse.test.ts.
    expect(trunk.session.sessionManager.appendCustomEntry).toHaveBeenCalledWith(
      BOOMERANG_STATE,
      expect.objectContaining({
        lastAutoDecision: { kind: "set-checkpoint", preDecisionLeafId: "leaf" },
      }),
    );
    expect(trunk.session.sessionManager.appendCustomEntry).toHaveBeenCalledWith(
      BOOMERANG_STATE,
      expect.objectContaining({ checkpointId: "leaf" }),
    );
    // The tangent-focus instruction is injected so the side task gets full focus (issue-411).
    expect(trunk.session.sessionManager.appendCustomMessageEntry).toHaveBeenCalledWith(
      TANGENT_FOCUS_CUSTOM_TYPE,
      expect.any(String),
      false,
      undefined,
    );
    // The streamed response carries the turn-scoped decision header (rollback target).
    expect(message.metadata.decisionHeader).toMatchObject({
      label: "📌 Checkpoint set",
      rollbackable: true,
      reaction: "💔",
    });
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("suppresses auto set-checkpoint when a checkpoint is already active (degrades to continue)", async () => {
    const { middleware, shadowFork } = setup();
    shadowFork.mockResolvedValue(forkDeciding("set-checkpoint"));
    const trunk = makeTrunk({ checkpointId: "prior-checkpoint" });
    const next = vi.fn();
    const message = textMessage("test", "another tangent turn");

    await middleware(message, context(trunk), next);

    expect(trunk.session.sessionManager.appendCustomEntry).not.toHaveBeenCalled();
    expect(message.metadata.decisionHeader).toBeUndefined();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("suppresses auto set-checkpoint when autoSetCheckpoint is false (kill-switch)", async () => {
    const { middleware, shadowFork } = setup({ autoSetCheckpoint: false });
    shadowFork.mockResolvedValue(forkDeciding("set-checkpoint"));
    const trunk = makeTrunk({ checkpointId: null });
    const next = vi.fn();

    await middleware(textMessage("test", "a side question"), context(trunk), next);

    expect(trunk.session.sessionManager.appendCustomEntry).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("auto summarize-to-checkpoint folds the tangent, clears the checkpoint, and sets a header", async () => {
    const { middleware, shadowFork } = setup();
    shadowFork.mockResolvedValue(forkDeciding("summarize-to-checkpoint"));
    const trunk = trunkWithBranch(
      [messageEntry("checkpoint", "assistant", "base"), messageEntry("t1", "user", "q")],
      { checkpointId: "checkpoint" },
    );
    const next = vi.fn();
    const message = textMessage("test", "anyway, back to the main thing");

    await middleware(message, context(trunk), next);

    // The tangent folded into a summary rooted at the checkpoint (kind tangent, fromHook=true).
    expect(trunk.session.sessionManager.branchWithSummary).toHaveBeenCalledWith(
      "checkpoint",
      expect.any(String),
      expect.objectContaining({ kind: "tangent", baseId: "checkpoint" }),
      true,
    );
    // The checkpoint cleared.
    expect(trunk.session.sessionManager.appendCustomEntry).toHaveBeenCalledWith(
      BOOMERANG_STATE,
      expect.objectContaining({ checkpointId: null }),
    );
    // Not a rollback target.
    expect(message.metadata.decisionHeader).toMatchObject({
      label: "↩️ Summarized to checkpoint",
      rollbackable: false,
      reaction: "❤",
    });
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("suppresses auto summarize-to-checkpoint when no checkpoint is active", async () => {
    const { middleware, shadowFork } = setup();
    shadowFork.mockResolvedValue(forkDeciding("summarize-to-checkpoint"));
    const trunk = makeTrunk({ checkpointId: null });
    const next = vi.fn();
    const message = textMessage("test", "back to main");

    await middleware(message, context(trunk), next);

    expect(trunk.session.sessionManager.branchWithSummary).not.toHaveBeenCalled();
    expect(message.metadata.decisionHeader).toBeUndefined();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("suppresses auto summarize-to-checkpoint when the checkpoint has no tangent (empty-tangent guard)", async () => {
    const { middleware, shadowFork } = setup();
    shadowFork.mockResolvedValue(forkDeciding("summarize-to-checkpoint"));
    // Only the checkpoint on the path — no turn follows, so checkpointHasTangent is false.
    const trunk = trunkWithBranch([messageEntry("checkpoint", "assistant", "base")], {
      checkpointId: "checkpoint",
    });
    const next = vi.fn();
    const message = textMessage("test", "back to main");

    await middleware(message, context(trunk), next);

    expect(trunk.session.sessionManager.branchWithSummary).not.toHaveBeenCalled();
    expect(message.metadata.decisionHeader).toBeUndefined();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("suppresses auto summarize-to-checkpoint when autoSummarizeToCheckpoint is false (kill-switch)", async () => {
    const { middleware, shadowFork } = setup({ autoSummarizeToCheckpoint: false });
    shadowFork.mockResolvedValue(forkDeciding("summarize-to-checkpoint"));
    const trunk = trunkWithBranch(
      [messageEntry("checkpoint", "assistant", "base"), messageEntry("t1", "user", "q")],
      { checkpointId: "checkpoint" },
    );
    const next = vi.fn();

    await middleware(textMessage("test", "back to main"), context(trunk), next);

    expect(trunk.session.sessionManager.branchWithSummary).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("fails open to continue (no state change) when the classifier fork throws", async () => {
    const { middleware, shadowFork } = setup();
    shadowFork.mockRejectedValue(new Error("classifier down"));
    const trunk = makeTrunk();
    const next = vi.fn();

    await middleware(textMessage("test", "something"), context(trunk), next);

    expect(trunk.session.sessionManager.branchWithSummary).not.toHaveBeenCalled();
    expect(trunk.session.sessionManager.appendCustomEntry).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("records lastAutoDecision {kind:new} on an automatic topic shift and surfaces a rollbackable header", async () => {
    const { middleware, shadowFork } = setup();
    shadowFork.mockResolvedValue(forkDeciding("shift"));
    const trunk = makeTrunk({ hasAssistantTurnSinceBase: true });
    const next = vi.fn();
    const message = textMessage("test", "let's talk about something else");

    await middleware(message, context(trunk), next);

    expect(trunk.session.sessionManager.branchWithSummary).toHaveBeenCalledTimes(1);
    expect(trunk.session.sessionManager.appendCustomEntry).toHaveBeenCalledWith(
      BOOMERANG_STATE,
      expect.objectContaining({
        lastAutoDecision: { kind: "new", preDecisionLeafId: "leaf" },
      }),
    );
    // The shifted response carries the turn-scoped decision header — set exactly where the rollback
    // target is recorded, so the two coincide and /rollback is signalled as available (R8).
    expect(message.metadata.decisionHeader).toMatchObject({
      label: "🆕 New topic",
      rollbackable: true,
      reaction: "🔥",
    });
  });

  it("does NOT set a header on an empty-branch auto shift (no collapse, no rollback target)", async () => {
    const { middleware, shadowFork } = setup();
    shadowFork.mockResolvedValue(forkDeciding("shift"));
    const trunk = makeTrunk({ hasAssistantTurnSinceBase: false });
    const next = vi.fn();
    const message = textMessage("test", "let's talk about something else");

    await middleware(message, context(trunk), next);

    // Empty current branch: no summary emitted, so no collapse, no recorded decision, and no header.
    expect(trunk.session.sessionManager.branchWithSummary).not.toHaveBeenCalled();
    expect(message.metadata.decisionHeader).toBeUndefined();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("does NOT record lastAutoDecision on a manual /new (only automatic decisions are rollback targets)", async () => {
    const { middleware, shadowFork } = setup();
    const trunk = makeTrunk({ hasAssistantTurnSinceBase: true });
    const next = vi.fn();
    const message = textMessage("test", "start over");
    message.metadata.forceNew = true;

    await middleware(message, context(trunk), next);

    expect(trunk.session.sessionManager.branchWithSummary).toHaveBeenCalledTimes(1);
    expect(shadowFork).not.toHaveBeenCalled();
    expect(trunk.session.sessionManager.appendCustomEntry).not.toHaveBeenCalledWith(
      BOOMERANG_STATE,
      expect.objectContaining({ lastAutoDecision: { kind: "new", preDecisionLeafId: "leaf" } }),
    );
    // Manual /new is surfaced via its inline ack, not a streamed header (ack-vs-header split).
    expect(message.metadata.decisionHeader).toBeUndefined();
  });
});
