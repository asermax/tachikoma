import type { Api, ClassifierApi, ClassifierModel, Model } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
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
import type { ChoiceAnswer, ChoiceRequest, ClassifyOptions } from "../../src/agent/side-run.ts";
import {
  BranchMatchSchema,
  findRelatedBranch,
  injectRelatedBranchContext,
  RELATED_BRANCH_CUSTOM_TYPE,
} from "../../src/extensions/boundary/related.ts";
import type { Logger } from "../../src/log.ts";
import type { BranchRecord } from "../../src/sessions/trunk.ts";

// The matcher's logger, and the fake side runner's with it: the side runner logs a job's lines on
// the extension's own logger, so a case reads both from one place.
const fakeLogMocks = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
const fakeLog = Object.assign(fakeLogMocks, { child: () => fakeLog }) as unknown as Logger;

// --- The fake side runner (a structural fake: no provider, no network) ---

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

/** A classifier entry's answer: `name` is its top pick, chosen with `probability`. */
const choice = (name: string, probability = 0.9): ChoiceAnswer => ({
  choice: name,
  probabilities: { "no-match": 1 - probability, [name]: probability },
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

/**
 * A fake side runner: `classify` and `choose` as the case scripts them, and a `runJob` over
 * `entries`. With no entries the job's list is the classifier role's own entry.
 */
const makeSide = (
  overrides: { classify?: Mock<Procedure>; choose?: Mock<Procedure> } = {},
  entries: readonly JobEntry[] = [roleEntry],
): {
  classify: Mock<Procedure>;
  choose: Mock<Procedure>;
  runJob: Mock<Procedure>;
} => ({
  classify: overrides.classify ?? vi.fn(),
  choose: overrides.choose ?? vi.fn(),
  runJob: runnerOver(entries),
});

/** What the cases read of the matcher's calls to the fake side runner, one type per method. */
type ClassifyCall = [options: ClassifyOptions<typeof BranchMatchSchema>];
type ChooseCall = [entry: ClassifierJobEntry, request: ChoiceRequest, context: JobAttemptContext];
type RunJobCall = [job: ClassificationJob, shapes: { chat: unknown; classifier: unknown }];
/** An error line as the cases read it: its bindings, then its message. */
type ErrorLine = [bindings: Record<string, unknown>, message: string];

/** The n-th call a mock received, as the case reads it; the case fails when there is no such call. */
const callAt = <Call>(mock: Mock<Procedure>, call = 0): Call => {
  const args = mock.mock.calls[call];
  if (args == null)
    throw new Error(`expected a call ${call + 1}; the mock has ${mock.mock.calls.length}`);
  return args as Call;
};

/** A collapsed topic branch. */
const record = (branchId: string, summaryEntryId: string): BranchRecord => ({
  branchId,
  originalLeafId: `leaf-${branchId}`,
  baseId: null,
  summaryEntryId,
  lastExchange: null,
});

const records: BranchRecord[] = [
  {
    branchId: "topic-1",
    originalLeafId: "leaf-1",
    baseId: null,
    summaryEntryId: "sum-1",
    lastExchange: "user: japan trip\nassistant: autumn is best",
  },
  {
    branchId: "topic-2",
    originalLeafId: "leaf-2",
    baseId: "sum-1",
    summaryEntryId: "sum-2",
    lastExchange: "user: build fails\nassistant: clear cache",
  },
];

const summaries: Record<string, string> = {
  "sum-1": "Planning a trip to Japan",
  "sum-2": "Debugging the TypeScript build",
};

/** A trunk session whose branch summaries are `byEntryId`, by summary entry id. */
const sessionWith = (byEntryId: Record<string, string>): AgentSession =>
  ({
    sessionManager: {
      getEntry: (id: string) =>
        id in byEntryId ? { type: "branch_summary", id, summary: byEntryId[id] } : undefined,
      appendCustomMessageEntry: vi.fn(() => "injected-1"),
    },
  }) as unknown as AgentSession;

const makeSession = () => sessionWith(summaries);

const args = (message: string, branchRecords: BranchRecord[] = records) => ({
  session: makeSession(),
  branchRecords,
  message,
});

describe("findRelatedBranch", () => {
  it("returns the matched record when the matcher picks a valid branch id", async () => {
    const side = makeSide({
      classify: vi.fn().mockResolvedValue({ branchId: "topic-1", reason: "same trip" }),
    });

    const result = await findRelatedBranch({ side, log: fakeLog }, args("back to that Japan trip"));

    expect(result).toEqual(records[0]);
    // Today's prompt on the entry the job resolved: the entry stands where the call named a tier.
    expect(side.classify).toHaveBeenCalledWith(
      expect.objectContaining({
        entry: roleEntry,
        user: expect.stringContaining("Planning a trip to Japan"),
      }),
    );
    // …and today's line, with the reason a chat reply carries.
    expect(fakeLogMocks.debug).toHaveBeenCalledWith(
      { matchedBranchId: "topic-1", reason: "same trip" },
      "related-branch match",
    );
  });

  it("returns null when the matcher returns null", async () => {
    const side = makeSide({
      classify: vi.fn().mockResolvedValue({ branchId: null, reason: "unrelated" }),
    });

    const result = await findRelatedBranch({ side, log: fakeLog }, args("something brand new"));

    expect(result).toBeNull();
  });

  it("no call is made without records", async () => {
    const side = makeSide({}, [jevEntry, roleEntry]);

    const result = await findRelatedBranch({ side, log: fakeLog }, args("anything", []));

    expect(result).toBeNull();
    // The guard precedes the job, so no entry is called, for either model type.
    expect(side.runJob).not.toHaveBeenCalled();
    expect(side.choose).not.toHaveBeenCalled();
    expect(side.classify).not.toHaveBeenCalled();
  });

  it("returns null when the matcher picks an unknown branch id", async () => {
    const side = makeSide({
      classify: vi.fn().mockResolvedValue({ branchId: "topic-99", reason: "?" }),
    });

    const result = await findRelatedBranch({ side, log: fakeLog }, args("x"));

    expect(result).toBeNull();
  });

  it("fails soft to null when the matcher throws", async () => {
    const side = makeSide({ classify: vi.fn().mockRejectedValue(new Error("model down")) });

    const result = await findRelatedBranch({ side, log: fakeLog }, args("x"));

    expect(result).toBeNull();
  });

  // The matcher is the `relatedBranch` classification job: its model list is walked in order, and
  // an entry answers through the chat shape or through the classifier shape by its type.
  describe("the relatedBranch job", () => {
    it("a classifier entry's pick returns that branch", async () => {
      const side = makeSide({ choose: vi.fn().mockResolvedValue(choice("topic-2")) }, [jevEntry]);

      const result = await findRelatedBranch(
        { side, log: fakeLog },
        args("the build is still red"),
      );

      expect(result).toEqual(records[1]);

      // One choice question: `no-match`, then each prior branch under its own id, described by its
      // summary. The chat shape never ran.
      const [entry, request, context] = callAt<ChooseCall>(side.choose);
      expect(entry).toEqual(jevEntry);
      expect(context).toEqual({ isLast: true, signal: undefined });
      expect(request).toEqual({
        state: {
          instructions: expect.stringContaining(
            "Decide whether it clearly continues one of the previous branches described in the options.",
          ),
          candidate_user_message: "the build is still red",
        },
        question: {
          instructions:
            "Choose the previous branch the candidate message clearly continues, or no-match.",
          criteria: {
            "no-match":
              "The new message is a genuinely new topic, or it is too ambiguous to tell which earlier branch it continues",
            "topic-1": "Planning a trip to Japan",
            "topic-2": "Debugging the TypeScript build",
          },
        },
      });
      // The state's instructions name the way out of a match, where the chat prompt says "null".
      expect(request.state.instructions).toContain("Choose `no-match` for ambiguous messages");
      expect(side.classify).not.toHaveBeenCalled();

      // A classifier answer carries no reason: the pick's probability and the answer's confidence
      // are logged where the chat shape logs its reason.
      expect(fakeLogMocks.debug).toHaveBeenCalledWith(
        { matchedBranchId: "topic-2", probability: 0.9, confidence: 0.9 },
        "related-branch match",
      );
    });

    it("no-match returns null", async () => {
      // A chat entry waits behind the classifier one: a failure would hand the call to it.
      const side = makeSide({ choose: vi.fn().mockResolvedValue(choice("no-match", 0.95)) }, [
        jevEntry,
        roleEntry,
      ]);

      const result = await findRelatedBranch({ side, log: fakeLog }, args("something brand new"));

      expect(result).toBeNull();
      // "No match" is the answer the question asked for: a result, never a failure.
      expect(side.choose).toHaveBeenCalledTimes(1);
      expect(side.classify).not.toHaveBeenCalled();
      expect(fakeLogMocks.error).not.toHaveBeenCalled();
      // The "no-match" option maps to no branch, not to an id of its own.
      expect(fakeLogMocks.debug).toHaveBeenCalledWith(
        { matchedBranchId: null, probability: 0.95, confidence: 0.95 },
        "related-branch match",
      );
    });

    it("a key that was not offered returns null", async () => {
      // An option the question never offered: the id of no record, and not "no-match".
      const side = makeSide({ choose: vi.fn().mockResolvedValue(choice("topic-99")) }, [
        jevEntry,
        roleEntry,
      ]);

      const result = await findRelatedBranch({ side, log: fakeLog }, args("x"));

      expect(result).toBeNull();
      // It is the table that refuses the key: the match reads as none before any record is looked up.
      expect(fakeLogMocks.debug).toHaveBeenCalledWith(
        { matchedBranchId: null, probability: 0.9, confidence: 0.9 },
        "related-branch match",
      );
      expect(side.choose).toHaveBeenCalledTimes(1);
      expect(side.classify).not.toHaveBeenCalled();
      expect(fakeLogMocks.error).not.toHaveBeenCalled();
    });

    it("the criteria hold the 50 most recent branches, each cut at 500 characters", async () => {
      // 60 collapsed branches, oldest first — the order `getBranchRecords` lists them in — each
      // with a summary longer than the cut.
      const many = Array.from({ length: 60 }, (_, index) =>
        record(`topic-${index + 1}`, `sum-${index + 1}`),
      );
      const longSummary = (branch: BranchRecord): string =>
        `${branch.branchId}: ${"detail ".repeat(100)}`;
      const session = sessionWith(
        Object.fromEntries(many.map((branch) => [branch.summaryEntryId, longSummary(branch)])),
      );
      const side = makeSide({ choose: vi.fn().mockResolvedValue(choice("no-match")) }, [jevEntry]);

      await findRelatedBranch(
        { side, log: fakeLog },
        { session, branchRecords: many, message: "x" },
      );

      const { criteria } = callAt<ChooseCall>(side.choose)[1].question;

      // "no-match", then the last 50 of the 60 branches, each under its own id.
      expect(Object.keys(criteria)).toEqual([
        "no-match",
        ...many.slice(-50).map((branch) => branch.branchId),
      ]);

      // Each description is the opening of its summary, at most 500 characters of it.
      for (const branch of many.slice(-50)) {
        expect(criteria[branch.branchId]).toBe(longSummary(branch).slice(0, 500));
        expect(criteria[branch.branchId]).toHaveLength(500);
      }
    });

    it("a summary's cut keeps a surrogate pair whole", async () => {
      // An emoji is two UTF-16 code units. In the first summary it straddles the cut at 500; in
      // the second it ends exactly there.
      const straddling = `${"a".repeat(499)}😀${"b".repeat(20)}`;
      const inside = `${"a".repeat(498)}😀${"b".repeat(20)}`;
      const pair = [record("topic-1", "sum-1"), record("topic-2", "sum-2")];
      const session = sessionWith({ "sum-1": straddling, "sum-2": inside });
      const side = makeSide({ choose: vi.fn().mockResolvedValue(choice("no-match")) }, [jevEntry]);

      await findRelatedBranch(
        { side, log: fakeLog },
        { session, branchRecords: pair, message: "x" },
      );

      const { criteria } = callAt<ChooseCall>(side.choose)[1].question;

      // A cut that would halve the character moves past the whole of it, so one summary gives up
      // a character to the bound and the other keeps its emoji.
      expect(criteria["topic-1"]).toBe("a".repeat(499));
      expect(criteria["topic-2"]).toBe(`${"a".repeat(498)}😀`);
    });

    it("the chat shape passes the entry and retries only when the entry is last", async () => {
      const first = chatEntry("zai/glm-5.4:low");
      const last = chatEntry("zai/glm-5.4");
      // The first entry fails, so one call reaches the last one as well.
      const classify = vi
        .fn()
        .mockRejectedValueOnce(new Error("side completion failed: fetch failed"))
        .mockResolvedValueOnce({ branchId: null, reason: "unrelated" });
      const side = makeSide({ classify }, [first, last]);

      const result = await findRelatedBranch({ side, log: fakeLog }, args("x"));

      expect(result).toBeNull();

      // The matcher hands the job both of its call shapes.
      const [job, shapes] = callAt<RunJobCall>(side.runJob);
      expect(side.runJob).toHaveBeenCalledTimes(1);
      expect(job).toBe("relatedBranch");
      expect(Object.keys(shapes).sort()).toEqual(["chat", "classifier"]);

      // The prompt and the call the matcher has always made, on the entry the runner handed it:
      // the entry replaces the tier, and the JSON retry stays with the entry that is last.
      expect(classify).toHaveBeenCalledTimes(2);
      expect(callAt<ClassifyCall>(classify)[0]).toEqual({
        schema: BranchMatchSchema,
        system: expect.stringContaining("Decide whether it clearly continues"),
        user: expect.stringContaining("Planning a trip to Japan"),
        entry: first,
        retry: false,
      });
      expect(callAt<ClassifyCall>(classify, 1)[0]).toEqual({
        schema: BranchMatchSchema,
        system: expect.stringContaining("Decide whether it clearly continues"),
        user: expect.stringContaining("Planning a trip to Japan"),
        entry: last,
        retry: true,
      });
      expect(side.choose).not.toHaveBeenCalled();
    });

    it("no signal is passed: the job gets no Tachikoma deadline", async () => {
      const side = makeSide();

      await findRelatedBranch({ side, log: fakeLog }, args("x"));

      // Two arguments: no options, so no signal and no deadline of Tachikoma's.
      expect(side.runJob).toHaveBeenCalledTimes(1);
      expect(side.runJob).toHaveBeenCalledWith("relatedBranch", expect.any(Object));
      expect(callAt<ClassifyCall>(side.classify)[0]).not.toHaveProperty("signal");
    });

    it("every failed entry is named on the error line", async () => {
      const unauthorized = new Error("Provider is not configured: typesafe");
      // What the real `classify` throws for a reply that is not JSON.
      const unparseable = new SyntaxError("Unexpected token '<', \"<html>\" is not valid JSON");
      const side = makeSide(
        {
          choose: vi.fn().mockRejectedValue(unauthorized),
          classify: vi.fn().mockRejectedValue(unparseable),
        },
        [
          unusableEntry(
            "typesafe/jev-latest:low",
            'classifier-type model "typesafe/jev-latest" takes no thinking level — remove the ":low" suffix',
          ),
          jevEntry,
          chatEntry("zai/glm-5.4"),
        ],
      );

      const result = await findRelatedBranch({ side, log: fakeLog }, args("x"));

      expect(result).toBeNull();

      // Each failure is of its own kind: an entry that cannot be used runs no shape, a classifier
      // entry has no credential, and a chat entry answers with something that is not JSON.
      expect(side.choose).toHaveBeenCalledTimes(1);
      expect(side.classify).toHaveBeenCalledTimes(1);

      // The runner writes no line when every entry fails, so the matcher's is the only error line.
      const [bindings, line] = callAt<ErrorLine>(fakeLogMocks.error);
      expect(fakeLogMocks.error).toHaveBeenCalledTimes(1);
      expect(line).toBe("related-branch match failed — injecting no pointer");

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
        { ref: "zai/glm-5.4", reason: `unparseable reply: ${unparseable.message}` },
      ]);

      // The error it carries reads on its own: the job, and every entry that failed it.
      const err = bindings.err;
      if (!(err instanceof ClassificationJobError))
        throw new Error("the line carries no job error");
      expect(err.job).toBe("relatedBranch");
      expect(err.failures).toHaveLength(3);
    });
  });
});

describe("injectRelatedBranchContext", () => {
  it("injects exactly one in-context pointer with the summary and last exchange", () => {
    const session = makeSession();
    const append = vi.mocked(session.sessionManager.appendCustomMessageEntry);

    injectRelatedBranchContext(session, records[0], fakeLog);

    expect(append).toHaveBeenCalledOnce();
    const [customType, content, display, details] = append.mock.calls[0];
    expect(customType).toBe(RELATED_BRANCH_CUSTOM_TYPE);
    expect(display).toBe(false);
    expect(details).toEqual({ branchId: "topic-1" });
    expect(content).toContain("Planning a trip to Japan");
    expect(content).toContain("user: japan trip\nassistant: autumn is best");
  });
});
