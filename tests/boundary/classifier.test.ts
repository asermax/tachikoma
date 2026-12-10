import { createHash } from "node:crypto";

import type { Api, ClassifierApi, ClassifierModel, Model } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, type Mock, type MockInstance, vi } from "vitest";

import {
  type ChatJobEntry,
  type ClassificationJob,
  ClassificationJobError,
  type ClassifierJobEntry,
  type JobAttemptContext,
  type JobEntry,
  type JobShapes,
  runClassificationJob,
  type UnusableJobEntry,
} from "../../src/agent/classifier-jobs.ts";
import type { ShadowForkOptions } from "../../src/agent/manager.ts";
import type { ChoiceAnswer, ChoiceRequest } from "../../src/agent/side-run.ts";
import {
  classifyShift,
  type ShiftDecision,
  type ShiftDeps,
  type ShiftInput,
} from "../../src/extensions/boundary/classifier.ts";
import type { Logger } from "../../src/log.ts";

// The decision's logger, and the fake side runner's with it: the side runner logs a job's lines on
// the extension's own logger, so a case reads both from one place.
const fakeLogMocks = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const fakeLog = Object.assign(fakeLogMocks, { child: () => fakeLog }) as unknown as Logger;

// --- The fake side runner's classification job (a structural fake: no provider, no network) ---

/** vitest's `Procedure`, the type a bare `vi.fn()` mocks. The package root does not export it by name. */
type Procedure = NonNullable<ReturnType<MockInstance["getMockImplementation"]>>;

/** The classifier role's own chat entry — a job's whole list when no list is written for it. */
const roleEntry: ChatJobEntry = {
  kind: "chat",
  source: "role",
  ref: "zai/glm-5.4:low",
  model: { provider: "zai", id: "glm-5.4" } as unknown as Model<Api>,
  thinkingLevel: "low",
};

/** A chat entry written under `[classification]`. */
const chatEntry = (ref: string): ChatJobEntry => ({
  kind: "chat",
  source: "list",
  ref,
  model: { provider: "zai", id: "glm-5.4" } as unknown as Model<Api>,
});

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

/** A reference that cannot resolve; it keeps its position and fails every call without making one. */
const unusableEntry = (ref: string, reason: string): UnusableJobEntry => ({
  kind: "unusable",
  source: "list",
  ref,
  reason,
});

/** A classifier entry's answer: `choice` is its top pick, chosen with `probability`. */
const answer = (choice: string, probability = 0.9): ChoiceAnswer => ({
  choice,
  probabilities: { [choice]: probability },
  confidence: probability,
});

/**
 * A fake `runJob` over the job's entries: the real fallback runner, on the extension's logger. The
 * implementation is generic and the mock stays loosely typed on purpose, or it could not stand in
 * for the side runner's own `runJob`.
 */
const runnerOver = (entries: readonly JobEntry[]) =>
  vi
    .fn()
    .mockImplementation(
      <T>(
        job: ClassificationJob,
        shapes: JobShapes<T>,
        options: { signal?: AbortSignal } = {},
      ): Promise<T> =>
        runClassificationJob(job, entries, shapes, { log: fakeLog, signal: options.signal }),
    );

/** What the cases read of the decision's calls, one type per call. */
type RunJobCall = [job: ClassificationJob, shapes: JobShapes<ShiftDecision>];
type ChooseCall = [entry: ClassifierJobEntry, request: ChoiceRequest, context: JobAttemptContext];
type ForkCall = [sessionFile: string, options: ShadowForkOptions];
/** A log line as the cases read it: its bindings, then its message. */
type Line = [bindings: Record<string, unknown>, message: string];

/** The n-th call a mock received, as the case reads it; the case fails when there is no such call. */
const callAt = <Call>(mock: Mock<Procedure>, call = 0): Call => {
  const args = mock.mock.calls[call];
  if (args == null)
    throw new Error(`expected a call ${call + 1}; the mock has ${mock.mock.calls.length}`);
  return args as Call;
};

/**
 * A shadow fork as the cases script it. `ask` is the read the chat shape makes; `prompt` is here so
 * a case can show the shape does not read through it.
 */
const forkReturning = (reply: string) => ({
  ask: vi.fn().mockResolvedValue(reply),
  prompt: vi.fn().mockResolvedValue(reply),
  dispose: vi.fn().mockResolvedValue(undefined),
});

/** What `ShadowFork.ask` throws for a turn pi ended with an error stop reason. */
const ERRORED_TURN = new Error('shadow fork turn ended with stopReason "error": fetch failed');

const makeDeps = (overrides: Partial<ShiftDeps> = {}): ShiftDeps => ({
  shadowFork: vi.fn(),
  side: { runJob: runnerOver([roleEntry]), choose: vi.fn() },
  getSystemPrompt: () => "live-prompt",
  log: fakeLog,
  ...overrides,
});

/** A message entry on the session tree. `message` is what pi stores: its role and content. */
const entry = (id: string, parentId: string | null, role: "user" | "assistant", text: string) =>
  ({
    type: "message",
    id,
    parentId,
    timestamp: "2026-12-10T00:00:00Z",
    message: { role, content: [{ type: "text", text }] },
  }) as unknown as SessionEntry;

const input: ShiftInput = {
  sessionFile: "/sessions/live.jsonl",
  currentBranchHasAssistantTurn: true,
  message: "let's talk about something else entirely",
  checkpointActive: false,
  liveBranch: { entries: [], leafId: null },
};

const FAILED_LINE = "topic-shift classification failed — continuing current topic";

/** The prompt's two opening lines, as both call shapes send them. */
const OPENING = [
  "I am deciding how this conversation should proceed with a new user message.",
  "Answer from the perspective of this current conversation and choose exactly one decision.",
].join("\n");

/** The evaluation's five worked cases, as its B1 prompt writes them (`boundary_prompts.md`). */
const B1_CASES = [
  `1. Thread open: the assistant had asked for a course login code; the user replies with a "Replied to:" quote of that message and the code "318693" while an unrelated expense was just logged. -> continue (it answers the open thread; a quote of an open thread is not a new topic).`,
  `2. A checkpoint is active (a music-practice tangent) and the user says "done with the video" about the tangent. -> summarize-to-checkpoint (the side task is declared over; this is a return to the main line even though it names no main topic).`,
  `3. A checkpoint is active (a yoga-logging tangent) and the user says "can you check the articles in eleven reader I archived recently and run the mark as read workflow". -> shift (a substantive new task that is neither the side task nor the main line).`,
  `4. The previous thread is finished (an expense was just logged) and an evening check-in notification arrives. -> shift (the topic finished; there is no open main line to park). If instead the assistant had just asked a question that is still unanswered, the same notification would be set-checkpoint.`,
  `5. The assistant asked "drop all of Monday, or just the piano block?"; the user replies "Replied to: ... just the piano". -> continue.`,
];

describe("classifyShift", () => {
  it("returns continue on a short follow-up (classifier says continue)", async () => {
    const fork = forkReturning('{"decision":"continue","reason":"follow-up"}');
    const deps = makeDeps({ shadowFork: vi.fn().mockResolvedValue(fork) });

    await expect(classifyShift(deps, { ...input, message: "ok thanks" })).resolves.toBe("continue");
    expect(fork.dispose).toHaveBeenCalledOnce();
  });

  it("returns shift on a clear topic change", async () => {
    const fork = forkReturning('{"decision":"shift","reason":"new topic"}');
    const deps = makeDeps({ shadowFork: vi.fn().mockResolvedValue(fork) });

    await expect(classifyShift(deps, input)).resolves.toBe("shift");
    expect(fork.ask).toHaveBeenCalledOnce();
    expect(fork.dispose).toHaveBeenCalledOnce();
  });

  it("returns set-checkpoint when the classifier detects a short side task beginning (no checkpoint active)", async () => {
    const fork = forkReturning('{"decision":"set-checkpoint","reason":"short side task"}');
    const deps = makeDeps({ shadowFork: vi.fn().mockResolvedValue(fork) });

    await expect(classifyShift(deps, input)).resolves.toBe("set-checkpoint");
    expect(fork.dispose).toHaveBeenCalledOnce();
  });

  it("returns summarize-to-checkpoint when the classifier detects the side task ending (checkpoint active)", async () => {
    const fork = forkReturning('{"decision":"summarize-to-checkpoint","reason":"back to main"}');
    const deps = makeDeps({ shadowFork: vi.fn().mockResolvedValue(fork) });

    await expect(classifyShift(deps, { ...input, checkpointActive: true })).resolves.toBe(
      "summarize-to-checkpoint",
    );
    expect(fork.dispose).toHaveBeenCalledOnce();
  });

  it("fails open to continue when the shadow fork throws", async () => {
    const deps = makeDeps({ shadowFork: vi.fn().mockRejectedValue(new Error("fork down")) });

    await expect(classifyShift(deps, input)).resolves.toBe("continue");
  });

  it("fails open to continue on garbage classifier output", async () => {
    const fork = forkReturning("not json at all");
    const deps = makeDeps({ shadowFork: vi.fn().mockResolvedValue(fork) });

    await expect(classifyShift(deps, input)).resolves.toBe("continue");
    expect(fork.dispose).toHaveBeenCalledOnce();
  });

  it("fails open to continue on an unrecognized decision value", async () => {
    const fork = forkReturning('{"decision":"teleport","reason":"???"}');
    const deps = makeDeps({ shadowFork: vi.fn().mockResolvedValue(fork) });

    await expect(classifyShift(deps, input)).resolves.toBe("continue");
  });

  it("the empty-branch guard calls no job", async () => {
    const runJob = runnerOver([jevEntry, roleEntry]);
    const choose = vi.fn();
    const shadowFork = vi.fn();
    const deps = makeDeps({ shadowFork, side: { runJob, choose } });

    await expect(
      classifyShift(deps, { ...input, currentBranchHasAssistantTurn: false }),
    ).resolves.toBe("continue");

    // The guard precedes the job, so no entry is called, for either model type.
    expect(runJob).not.toHaveBeenCalled();
    expect(shadowFork).not.toHaveBeenCalled();
    expect(choose).not.toHaveBeenCalled();
  });

  it("a role entry opens the fork on the classifier tier, as today", async () => {
    const fork = forkReturning('{"decision":"continue"}');
    const shadowFork = vi.fn().mockResolvedValue(fork);
    const deps = makeDeps({ shadowFork });

    await classifyShift(deps, input);

    expect(shadowFork).toHaveBeenCalledWith("/sessions/live.jsonl", {
      systemPrompt: "live-prompt",
      tier: "classifier",
    });
  });

  it("offers set-checkpoint (not summarize) in the prompt when no checkpoint is active", async () => {
    const fork = forkReturning('{"decision":"continue"}');
    const shadowFork = vi.fn().mockResolvedValue(fork);
    const deps = makeDeps({ shadowFork });

    await classifyShift(deps, { ...input, checkpointActive: false });

    expect(fork.ask).toHaveBeenCalledOnce();
    const prompt = fork.ask.mock.calls[0]?.[0] as string;
    // The set-checkpoint conditional block is present; the summarize-to-checkpoint block is not. (The
    // shared JSON-enum line lists all four values, so assert on the block's distinctive phrasing.)
    expect(prompt).toContain("self-contained side task");
    // The broadened recognition examples (issue-411): a side task is distinct + self-contained, with
    // note/reminder captures and ceremonies as named cases — not gated on "clearly short (1-2 turns)".
    expect(prompt).toContain("note or reminder");
    expect(prompt).toContain("daily ceremony");
    expect(prompt).not.toContain("a checkpoint is currently active");
  });

  it("factors topic finish-state into the set-checkpoint vs shift decision (issue-423)", async () => {
    const fork = forkReturning('{"decision":"continue"}');
    const shadowFork = vi.fn().mockResolvedValue(fork);
    const deps = makeDeps({ shadowFork });

    await classifyShift(deps, { ...input, checkpointActive: false });

    expect(fork.ask).toHaveBeenCalledOnce();
    const prompt = fork.ask.mock.calls[0]?.[0] as string;
    // The prompt first asks the model to judge whether the current topic is OPEN or has reached a
    // natural FINISH — the new finish-state discriminator. The shadow fork reads the history itself,
    // so (unlike checkpointActive) no finish-state signal is injected.
    expect(prompt).toContain("natural FINISH");
    expect(prompt).toContain("still OPEN");
    // A finished topic has no main line to park and resume, so an unrelated message shifts. The shift
    // bullet names that case, and the set-checkpoint bullet routes finished-topic captures to shift.
    expect(prompt).toContain("no main line to park");
    expect(prompt).toContain('choose "shift" instead');
    // set-checkpoint is gated on an open topic — never chosen once the topic has finished.
    expect(prompt).toContain("but ONLY when the");
    // The open + substantive-new-topic case is the other shift trigger (preserved + sharpened).
    expect(prompt).toContain("substantive new task");
    // A follow-up reopens a wrapped-up topic, so finish-state only redirects unrelated messages.
    expect(prompt).toContain("reopens the topic");
  });

  it("offers summarize-to-checkpoint (not set-checkpoint) in the prompt when a checkpoint is active", async () => {
    const fork = forkReturning('{"decision":"continue"}');
    const shadowFork = vi.fn().mockResolvedValue(fork);
    const deps = makeDeps({ shadowFork });

    await classifyShift(deps, { ...input, checkpointActive: true });

    expect(fork.ask).toHaveBeenCalledOnce();
    const prompt = fork.ask.mock.calls[0]?.[0] as string;
    expect(prompt).toContain("a checkpoint is currently active");
    expect(prompt).not.toContain("self-contained side task");
  });

  it("recognizes a return to the main line in the summarize-to-checkpoint prompt (explicit, topic-match, or orphan that fits the main line)", async () => {
    const fork = forkReturning('{"decision":"continue"}');
    const shadowFork = vi.fn().mockResolvedValue(fork);
    const deps = makeDeps({ shadowFork });

    await classifyShift(deps, { ...input, checkpointActive: true });

    const prompt = fork.ask.mock.calls[0]?.[0] as string;
    // The return signal covers three cases (issue-419): an explicit "going back" reference, a clear
    // main-line topic match, and — the common case the broadening adds — a message that does not
    // continue the side task but fits the main line, even without naming it. The prompt leans toward
    // summarize-to-checkpoint over continue in that case, while still preferring continue when unsure.
    expect(prompt).toContain("returns to that main line");
    expect(prompt).toContain("going back to the report");
    expect(prompt).toContain("matches the main-line topic");
    expect(prompt).toContain("does NOT follow on from the side task's last turn");
    expect(prompt).toContain("lean toward");
  });

  // A chat entry keeps the prompt the decision has, and three of its blocks are module constants the
  // classifier shape sends too. One digest per checkpoint state makes any changed line fail here,
  // where the cases above read single phrases. When a change is meant, print the prompt in a scratch
  // run and read its new text against the decision that asked for it before replacing these values.
  const CHAT_PROMPT_DIGESTS: [checkpointActive: boolean, sha256: string][] = [
    [false, "ff736b9ded3733a711a078a7df10ebd75df8f58b601a0f2b2f7bb64e5a49c616"],
    [true, "82eabdafaa60a1b1c98e1a4f99f860aa5b818580c62278c3eb66c3f5540b0150"],
  ];

  it.each(CHAT_PROMPT_DIGESTS)(
    "keeps the chat prompt byte-identical, a checkpoint being active: %s",
    async (checkpointActive, sha256) => {
      const fork = forkReturning('{"decision":"continue"}');
      const deps = makeDeps({ shadowFork: vi.fn().mockResolvedValue(fork) });

      await classifyShift(deps, { ...input, message: "m", checkpointActive });

      const prompt = fork.ask.mock.calls[0]?.[0] as string;
      expect(createHash("sha256").update(prompt).digest("hex")).toBe(sha256);
    },
  );

  // The decision is the `topicShift` classification job: its model list is walked in order, and an
  // entry answers through the chat shape (a shadow fork) or the classifier shape by its type.
  describe("the topicShift job", () => {
    it("a list entry pins its model on the fork", async () => {
      const fork = forkReturning('{"decision":"continue"}');
      const shadowFork = vi.fn().mockResolvedValue(fork);
      const deps = makeDeps({
        shadowFork,
        side: { runJob: runnerOver([chatEntry("zai/glm-5.4:low")]), choose: vi.fn() },
      });

      await classifyShift(deps, input);

      // An entry written under [classification] opens the fork on the model it names, as written —
      // level included — and names no tier.
      expect(shadowFork).toHaveBeenCalledWith("/sessions/live.jsonl", {
        systemPrompt: "live-prompt",
        model: "zai/glm-5.4:low",
      });
    });

    it("a fork is opened without auto-retry unless its entry is last", async () => {
      const first = chatEntry("zai/glm-5.4");
      const last = chatEntry("zai/glm-5.4:low");
      // The first entry's turn fails, so the call reaches the last entry too.
      const errored = forkReturning("");
      errored.ask.mockRejectedValue(ERRORED_TURN);
      const answering = forkReturning('{"decision":"shift","reason":"new topic"}');
      const shadowFork = vi.fn().mockResolvedValueOnce(errored).mockResolvedValueOnce(answering);
      const deps = makeDeps({
        shadowFork,
        side: { runJob: runnerOver([first, last]), choose: vi.fn() },
      });

      await expect(classifyShift(deps, input)).resolves.toBe("shift");

      // An entry that is not the last makes one request: pi's auto-retry is off for its fork, so a
      // failed turn hands over at once. The last entry's fork opens as every fork did.
      expect(callAt<ForkCall>(shadowFork)[1]).toStrictEqual({
        systemPrompt: "live-prompt",
        model: first.ref,
        autoRetry: false,
      });
      expect(callAt<ForkCall>(shadowFork, 1)[1]).toStrictEqual({
        systemPrompt: "live-prompt",
        model: last.ref,
      });
      expect(errored.dispose).toHaveBeenCalledOnce();
      expect(answering.dispose).toHaveBeenCalledOnce();
    });

    it("an errored turn fails the entry and the next one handles the call", async () => {
      // The fork's turn ends in an error: `ask` refuses it, where `prompt` answers with whatever the
      // turn wrote — here nothing.
      const fork = forkReturning("");
      fork.ask.mockRejectedValue(ERRORED_TURN);
      const choose = vi.fn().mockResolvedValue(answer("shift", 0.91));
      const deps = makeDeps({
        shadowFork: vi.fn().mockResolvedValue(fork),
        side: { runJob: runnerOver([chatEntry("zai/glm-5.4"), jevEntry]), choose },
      });

      await expect(classifyShift(deps, input)).resolves.toBe("shift");

      // The turn was read strictly, and its fork disposed.
      expect(fork.ask).toHaveBeenCalledOnce();
      expect(fork.prompt).not.toHaveBeenCalled();
      expect(fork.dispose).toHaveBeenCalledOnce();

      // The classifier entry handled the same call.
      expect(callAt<ChooseCall>(choose)[0]).toEqual(jevEntry);

      // The runner's one warn line records the failed entry with its reason, and the entry that
      // took over. A hand-over is not a failure of the decision: no error line.
      const [bindings, line] = callAt<Line>(fakeLogMocks.warn);
      expect(fakeLogMocks.warn).toHaveBeenCalledOnce();
      expect(line).toBe("classification job used a later entry");
      expect(bindings).toMatchObject({
        job: "topicShift",
        attempts: 2,
        handledBy: "typesafe/jev-latest",
        failed: [{ ref: "zai/glm-5.4", reason: `provider error: ${ERRORED_TURN.message}` }],
      });
      expect(fakeLogMocks.error).not.toHaveBeenCalled();
    });

    it("a reply that names no decision fails the entry and the next one handles the call", async () => {
      const first = chatEntry("zai/glm-5.4");
      const last = chatEntry("zai/glm-5.4:low");
      // The first entry's reply is JSON, but names a decision the job does not know.
      const refusing = forkReturning('{"decision":"teleport","reason":"???"}');
      const answering = forkReturning('{"decision":"shift","reason":"new topic"}');
      const shadowFork = vi.fn().mockResolvedValueOnce(refusing).mockResolvedValueOnce(answering);
      const deps = makeDeps({
        shadowFork,
        side: { runJob: runnerOver([first, last]), choose: vi.fn() },
      });

      await expect(classifyShift(deps, input)).resolves.toBe("shift");

      // One turn per entry, and both forks are gone.
      expect(refusing.ask).toHaveBeenCalledOnce();
      expect(answering.ask).toHaveBeenCalledOnce();
      expect(refusing.dispose).toHaveBeenCalledOnce();
      expect(answering.dispose).toHaveBeenCalledOnce();

      // The reply is the first entry's failure, named on the runner's one warn line. A hand-over is
      // not a failure of the decision: no error line.
      const [bindings, line] = callAt<Line>(fakeLogMocks.warn);
      expect(fakeLogMocks.warn).toHaveBeenCalledOnce();
      expect(line).toBe("classification job used a later entry");
      expect(bindings).toMatchObject({
        job: "topicShift",
        attempts: 2,
        handledBy: "zai/glm-5.4:low",
        failed: [{ ref: "zai/glm-5.4", reason: "no recognized decision" }],
      });
      expect(fakeLogMocks.error).not.toHaveBeenCalled();
    });

    it("garbage output is a failed attempt, not a silent continue", async () => {
      const fork = forkReturning("not json at all");
      const deps = makeDeps({ shadowFork: vi.fn().mockResolvedValue(fork) });

      await expect(classifyShift(deps, input)).resolves.toBe("continue");

      // The decision still fails open, but no longer silently: the job's one entry failed, and the
      // error line names it with why.
      const [bindings, line] = callAt<Line>(fakeLogMocks.error);
      expect(fakeLogMocks.error).toHaveBeenCalledOnce();
      expect(line).toBe(FAILED_LINE);
      expect(bindings.failed).toEqual([
        { ref: "zai/glm-5.4:low", reason: expect.stringMatching(/^unparseable reply: /) },
      ]);
    });

    it("a classifier entry opens no fork and its decision is the result", async () => {
      const shadowFork = vi.fn();
      const choose = vi.fn().mockResolvedValue(answer("set-checkpoint", 0.87));
      const runJob = runnerOver([jevEntry]);
      const deps = makeDeps({ shadowFork, side: { runJob, choose } });

      await expect(classifyShift(deps, input)).resolves.toBe("set-checkpoint");

      // No fork: the decision hands the job both of its call shapes, and the classifier entry
      // answers one choice question as the list's only — so its last — entry.
      const [job, shapes] = callAt<RunJobCall>(runJob);
      expect(job).toBe("topicShift");
      expect(Object.keys(shapes).sort()).toEqual(["chat", "classifier"]);
      expect(shadowFork).not.toHaveBeenCalled();
      expect(choose).toHaveBeenCalledOnce();

      const [entry, , context] = callAt<ChooseCall>(choose);
      expect(entry).toEqual(jevEntry);
      expect(context).toEqual({ isLast: true, signal: undefined });

      // The first entry handled the call: logged at debug, with no warn and no error line.
      expect(fakeLogMocks.debug).toHaveBeenCalledWith(
        {
          job: "topicShift",
          handledBy: "typesafe/jev-latest",
          attempts: 1,
          durationMs: expect.any(Number),
        },
        "classification job finished",
      );
      expect(fakeLogMocks.warn).not.toHaveBeenCalled();
      expect(fakeLogMocks.error).not.toHaveBeenCalled();
    });

    it("the criteria are the decisions valid for the state", async () => {
      const choose = vi.fn().mockResolvedValue(answer("continue", 0.8));
      const runJob = runnerOver([jevEntry]);
      const deps = makeDeps({ side: { runJob, choose } });

      // No checkpoint active.
      await classifyShift(deps, input);
      const offered = callAt<ChooseCall>(choose)[1].question;

      // …and with one active.
      await classifyShift(deps, { ...input, checkpointActive: true });
      const withCheckpoint = callAt<ChooseCall>(choose, 1)[1].question;

      expect(Object.keys(offered.criteria)).toEqual(["continue", "shift", "set-checkpoint"]);
      expect(Object.keys(withCheckpoint.criteria)).toEqual([
        "continue",
        "shift",
        "summarize-to-checkpoint",
      ]);

      // Each offered decision carries its one-line definition, the same text in both states.
      expect(offered.criteria).toEqual({
        continue:
          "The message is part of the thread the conversation is on now: a reply to the assistant's last question, an answer carrying a value it asked for, a quoted reply to its open thread, a reaction with a small follow-up, or a notification that belongs to the task in progress. The default when unsure.",
        shift:
          "The message makes a different topic the main line: the previous topic reached a natural finish and the message is about something else (even something small like an expense, a capture or a notification), or the previous topic is still open and the message is a substantive new task.",
        "set-checkpoint":
          "A side task starts while the main line is still open and will be returned to: the assistant was mid-task or waiting on an answer and the user interleaves something self-contained — a capture, an expense to log, a quick lookup, a short question, a notification handled in a few turns. Never after a natural finish (then shift).",
      });
      expect(withCheckpoint.criteria).toEqual({
        continue: offered.criteria.continue,
        shift: offered.criteria.shift,
        "summarize-to-checkpoint":
          "A checkpoint is active (a side task is in flight) and the message returns to the main line that came before it: the user says the side task is over in a few words, follows up on something from before the side task, or the message does not follow from the side task's last turn and reads as the next step of the earlier conversation.",
      });

      // The one question, over the offered decisions.
      expect(offered.instructions).toBe("Choose the decision that fits the candidate message.");
      expect(withCheckpoint.instructions).toBe(offered.instructions);
    });

    it("the instructions carry B1's rule, its five worked cases and the candidate message", async () => {
      const choose = vi.fn().mockResolvedValue(answer("continue", 0.8));
      const runJob = runnerOver([jevEntry]);
      const deps = makeDeps({ side: { runJob, choose } });

      await classifyShift(deps, input);

      const { state } = callAt<ChooseCall>(choose)[1];
      const instructions = state.instructions as string;

      // The state is the instructions and the conversation.
      expect(Object.keys(state).sort()).toEqual(["conversation", "instructions"]);

      // In the evaluation's order: the opening lines, the open-or-finished judgment, the behavioural
      // rule with its worked cases, the conservative posture, and the candidate message last.
      const at = (text: string): number => instructions.indexOf(text);
      expect(instructions.startsWith(OPENING)).toBe(true);
      expect(at("First, judge whether the current topic is still OPEN")).toBeGreaterThan(0);
      expect(
        at("left to continue.\n\nDecide from behaviour, not from surface wording."),
      ).toBeGreaterThan(0);
      expect(
        at("-> continue.\n\nBe conservative about parking a side conversation"),
      ).toBeGreaterThan(0);
      expect(
        instructions.endsWith(
          `<candidate_user_message>\n${input.message}\n</candidate_user_message>`,
        ),
      ).toBe(true);

      // B1's judgment rule and its five worked cases, verbatim.
      expect(instructions.split("\n").filter((line) => /^\d+\. /.test(line))).toEqual(B1_CASES);
      expect(instructions).toContain(
        "Decide from behaviour, not from surface wording. Worked cases:",
      );

      // The decisions are the question's criteria, so the chat prompt's decision block and its reply
      // format are not repeated here.
      expect(instructions).not.toContain("Decisions:");
      expect(instructions).not.toContain("Return exactly one JSON object");
    });

    it("the conversation is the last 16 messages of the live branch", async () => {
      // A live branch of 20 turns on one path, and a sibling entry the leaf's path leaves out.
      const turns = Array.from({ length: 20 }, (_, index) =>
        entry(
          `e${index + 1}`,
          index === 0 ? null : `e${index}`,
          index % 2 === 0 ? "user" : "assistant",
          `turn ${index + 1}`,
        ),
      );
      const sibling = entry("sibling", "e19", "user", "off the leaf's path");
      const choose = vi.fn().mockResolvedValue(answer("continue", 0.8));
      const runJob = runnerOver([jevEntry]);
      const deps = makeDeps({ side: { runJob, choose } });

      await classifyShift(deps, {
        ...input,
        liveBranch: { entries: [...turns, sibling], leafId: "e20" },
      });

      const { conversation } = callAt<ChooseCall>(choose)[1].state;

      // The last 16 of the 20, as pi renders them, following the leaf it is given: the first four
      // turns and the sibling are not in it.
      expect(conversation).toBe(
        Array.from({ length: 16 }, (_, index) => {
          const turn = index + 5;
          return `[${turn % 2 === 1 ? "User" : "Assistant"}]: turn ${turn}`;
        }).join("\n\n"),
      );
    });

    it("a decision that was not offered fails the attempt", async () => {
      // `summarize-to-checkpoint` is a decision the job knows, but not one this call offered: no
      // checkpoint is active.
      const choose = vi.fn().mockResolvedValue(answer("summarize-to-checkpoint", 0.9));
      const runJob = runnerOver([jevEntry]);
      const deps = makeDeps({ side: { runJob, choose } });

      await expect(classifyShift(deps, input)).resolves.toBe("continue");

      // The answer names none of the decisions offered, so the entry failed: it is not read as that
      // decision, and not silently as `continue`. Asked once — the entry is the last, so nothing
      // of Tachikoma's retries it.
      expect(choose).toHaveBeenCalledOnce();
      const [bindings, line] = callAt<Line>(fakeLogMocks.error);
      expect(fakeLogMocks.error).toHaveBeenCalledOnce();
      expect(line).toBe(FAILED_LINE);
      expect(bindings.failed).toEqual([
        { ref: "typesafe/jev-latest", reason: "no recognized decision" },
      ]);
    });

    it("no signal is passed: the job gets no Tachikoma deadline", async () => {
      const choose = vi.fn().mockResolvedValue(answer("continue", 0.8));
      const runJob = runnerOver([jevEntry]);
      const deps = makeDeps({ side: { runJob, choose } });

      await classifyShift(deps, input);

      // Two arguments: no options, so no signal and no deadline of Tachikoma's.
      expect(runJob).toHaveBeenCalledTimes(1);
      expect(callAt<RunJobCall>(runJob)).toHaveLength(2);
      expect(callAt<ChooseCall>(choose)[2]).toEqual({ isLast: true, signal: undefined });
    });

    it("an errored turn on the only entry logs at error and the decision is continue", async () => {
      // pi ends a failed turn with an error stop reason instead of throwing, and `prompt` resolves
      // with whatever the turn wrote — here nothing, which parsed as `continue` without a line.
      const fork = forkReturning("");
      fork.ask.mockRejectedValue(ERRORED_TURN);
      const deps = makeDeps({ shadowFork: vi.fn().mockResolvedValue(fork) });

      await expect(classifyShift(deps, input)).resolves.toBe("continue");

      // The fork is the last — here the only — entry: Tachikoma asks it once and adds no retry.
      expect(fork.ask).toHaveBeenCalledOnce();
      expect(fork.dispose).toHaveBeenCalledOnce();

      const [bindings, line] = callAt<Line>(fakeLogMocks.error);
      expect(fakeLogMocks.error).toHaveBeenCalledOnce();
      expect(line).toBe(FAILED_LINE);
      expect(bindings.failed).toEqual([
        { ref: "zai/glm-5.4:low", reason: `provider error: ${ERRORED_TURN.message}` },
      ]);

      // The error reads on its own: the job, and the entry that failed it.
      const err = bindings.err;
      if (!(err instanceof ClassificationJobError))
        throw new Error("the line carries no job error");
      expect(err.job).toBe("topicShift");
      expect(err.failures).toHaveLength(1);
    });

    it("every failed entry is named on the error line and the decision is continue", async () => {
      // Each failure is of its own kind: an entry that cannot be used, a classifier entry with no
      // credential, a fork whose reply is blank, and one whose reply names no decision.
      const blank = forkReturning("   ");
      const refusing = forkReturning('{"decision":"teleport","reason":"???"}');
      const shadowFork = vi.fn().mockResolvedValueOnce(blank).mockResolvedValueOnce(refusing);
      const choose = vi.fn().mockRejectedValue(new Error("Provider is not configured: typesafe"));
      const deps = makeDeps({
        shadowFork,
        side: {
          runJob: runnerOver([
            unusableEntry(
              "typesafe/jev-latest:low",
              'classifier-type model "typesafe/jev-latest" takes no thinking level — remove the ":low" suffix',
            ),
            jevEntry,
            chatEntry("zai/glm-5.4"),
            roleEntry,
          ]),
          choose,
        },
      });

      await expect(classifyShift(deps, input)).resolves.toBe("continue");

      expect(choose).toHaveBeenCalledTimes(1);
      expect(shadowFork).toHaveBeenCalledTimes(2);

      // The runner writes no line when every entry fails, so the decision's is the only one.
      const [bindings, line] = callAt<Line>(fakeLogMocks.error);
      expect(fakeLogMocks.error).toHaveBeenCalledOnce();
      expect(fakeLogMocks.warn).not.toHaveBeenCalled();
      expect(line).toBe(FAILED_LINE);

      // It names each failed entry with its reference and reason.
      expect(bindings.failed).toEqual([
        {
          ref: "typesafe/jev-latest:low",
          reason:
            'unusable entry: classifier-type model "typesafe/jev-latest" takes no thinking level — remove the ":low" suffix',
        },
        {
          ref: "typesafe/jev-latest",
          reason: "provider error: Provider is not configured: typesafe",
        },
        { ref: "zai/glm-5.4", reason: "empty reply" },
        { ref: "zai/glm-5.4:low", reason: "no recognized decision" },
      ]);

      const err = bindings.err;
      if (!(err instanceof ClassificationJobError))
        throw new Error("the line carries no job error");
      expect(err.job).toBe("topicShift");
      expect(err.failures).toHaveLength(4);

      // Both forks are gone.
      expect(blank.dispose).toHaveBeenCalledOnce();
      expect(refusing.dispose).toHaveBeenCalledOnce();
    });

    it("the fork is disposed on every path", async () => {
      const decideOver = async (
        shadowFork: Mock<Procedure>,
        entries: readonly JobEntry[] = [roleEntry],
      ): Promise<ShiftDecision> =>
        classifyShift(
          makeDeps({ shadowFork, side: { runJob: runnerOver(entries), choose: vi.fn() } }),
          input,
        );

      // A turn that answers with a decision.
      const answering = forkReturning('{"decision":"shift"}');
      await decideOver(vi.fn().mockResolvedValue(answering));
      expect(answering.dispose).toHaveBeenCalledOnce();

      // A turn that ends in an error.
      const errored = forkReturning("");
      errored.ask.mockRejectedValue(ERRORED_TURN);
      await decideOver(vi.fn().mockResolvedValue(errored));
      expect(errored.dispose).toHaveBeenCalledOnce();

      // A reply that names no decision.
      const refusing = forkReturning("no object here");
      await decideOver(vi.fn().mockResolvedValue(refusing));
      expect(refusing.dispose).toHaveBeenCalledOnce();

      // A failed entry that is not the last: its fork goes before the next entry is tried.
      const failedFirst = forkReturning("");
      failedFirst.ask.mockRejectedValue(ERRORED_TURN);
      const last = forkReturning('{"decision":"continue"}');
      await decideOver(vi.fn().mockResolvedValueOnce(failedFirst).mockResolvedValueOnce(last), [
        chatEntry("zai/glm-5.4"),
        roleEntry,
      ]);
      expect(failedFirst.dispose).toHaveBeenCalledOnce();
      expect(last.dispose).toHaveBeenCalledOnce();

      // A fork that refuses to close costs its decision nothing: the failure is logged and the
      // answer still stands.
      const undisposable = forkReturning('{"decision":"shift"}');
      undisposable.dispose.mockRejectedValue(new Error("session already closed"));
      await expect(decideOver(vi.fn().mockResolvedValue(undisposable))).resolves.toBe("shift");
      expect(fakeLogMocks.warn).toHaveBeenCalledWith(
        { err: expect.any(Error) },
        "shadow-fork dispose failed",
      );
    });
  });
});
