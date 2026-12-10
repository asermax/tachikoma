import type { Api, ClassifierApi, ClassifierModel, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, Skill } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, type Mock, type MockInstance, vi } from "vitest";

import {
  type ChatJobEntry,
  type ClassificationJob,
  ClassificationJobError,
  type ClassifierJobEntry,
  type JobAttemptContext,
  type JobEntry,
  JobReplyError,
  type JobShapes,
  runClassificationJob,
  type UnusableJobEntry,
} from "../../src/agent/classifier-jobs.ts";
import type { ChoiceAnswer, ChoiceRequest, ClassifyOptions } from "../../src/agent/side-run.ts";
import { parseWithSchema } from "../../src/config/parse.ts";
import {
  registerSkillSuggestion,
  SKILL_CLASSIFY_TIMEOUT_MS,
  SkillSelectionSchema,
  type SkillSuggestionDeps,
} from "../../src/extensions/skills/suggest.ts";
import type { Logger } from "../../src/log.ts";

// The handler's logger, and the fake side runner's with it: the side runner logs a job's lines on
// the extension's own logger, so a case reads both from one place.
const fakeLogMocks = { debug: vi.fn(), warn: vi.fn(), info: vi.fn() };
const fakeLog = fakeLogMocks as unknown as Logger;

beforeEach(() => {
  vi.clearAllMocks();
});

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
  probabilities: { none: 1 - probability, [name]: probability },
  confidence: probability,
});

/**
 * A fake `runJob` over the job's entries. It is the real fallback runner, handed the handler's own
 * logger as the side runner hands it a job's, so the call site sees the order, `isLast`, the signal
 * and the all-failed error exactly as it does in production.
 *
 * The implementation is generic and the mock stays loosely typed on purpose: a `vi.fn()` around a
 * generic function loses the type parameter in its call signature, and would no longer stand in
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

/** What the cases read of the handler's calls to the fake side runner, one type per method. */
type ClassifyCall = [options: ClassifyOptions<typeof SkillSelectionSchema>];
type ChooseCall = [entry: ClassifierJobEntry, request: ChoiceRequest, context: JobAttemptContext];
type RunJobCall = [
  job: ClassificationJob,
  shapes: { chat: unknown; classifier: unknown },
  options: { signal?: AbortSignal },
];

/** A warn line as the cases read it: its bindings, then its message. */
type WarnLine = [bindings: Record<string, unknown>, message: string];

/** The n-th call a mock received, as the case reads it; the case fails when there is no such call. */
const callAt = <Call>(mock: Mock<Procedure>, call = 0): Call => {
  const args = mock.mock.calls[call];
  if (args == null)
    throw new Error(`expected a call ${call + 1}; the mock has ${mock.mock.calls.length}`);
  return args as Call;
};

const makeSkill = (
  name: string,
  description: string,
  options: { disableModelInvocation?: boolean } = {},
): Skill =>
  ({
    name,
    description,
    filePath: `/skills/${name}/SKILL.md`,
    baseDir: `/skills/${name}`,
    disableModelInvocation: options.disableModelInvocation ?? false,
  }) as Skill;

// pi fires `before_agent_start` as a union on `messageType`: a user-started run carries `prompt`,
// and a run started by an idle custom message carries `message` and no `prompt`.
type BeforeAgentStartEvent =
  | { messageType: "user"; prompt: string; systemPromptOptions: { skills?: Skill[] } }
  | {
      messageType: "custom";
      message: { customType: string; content: string };
      systemPromptOptions: { skills?: Skill[] };
    };

type Handler = (
  event: BeforeAgentStartEvent,
  ctx: Pick<ExtensionContext, "sessionManager">,
) => Promise<{ message: { customType: string; content: string; display: false } } | undefined>;

/** What a case hands `register`: the fake side runner's methods, or another dependency of the handler. */
type Overrides = Omit<Partial<SkillSuggestionDeps>, "classifier" | "status"> & {
  classifier?: { classify?: Mock<Procedure>; choose?: Mock<Procedure> };
  status?: Mock<(text: string) => void>;
};

/**
 * Registers the handler over a fake side runner. With no entries, the job's list is the classifier
 * role's own entry, so the chat shape runs and a case counts `classify` calls as before; a case
 * that wants another list, or the classifier shape, passes its entries.
 */
const register = (
  overrides: Overrides = {},
  entries: readonly JobEntry[] = [roleEntry],
): {
  handler: Handler;
  classify: Mock<Procedure>;
  choose: Mock<Procedure>;
  runJob: Mock<Procedure>;
  status: Mock<(text: string) => void>;
  triggerTopicChanged: () => void;
  triggerCompaction: () => void;
} => {
  let handler: Handler | undefined;
  let compactHandler: (() => void) | undefined;
  const pi = {
    on: (event: string, registered: unknown) => {
      if (event === "before_agent_start") handler = registered as Handler;
      else if (event === "session_compact") compactHandler = registered as () => void;
    },
  } as unknown as ExtensionAPI;

  const classify = overrides.classifier?.classify ?? vi.fn();
  const choose = overrides.classifier?.choose ?? vi.fn();
  const runJob = runnerOver(entries);
  const status = overrides.status ?? vi.fn<(text: string) => void>();
  // Default fake so the existing fake `filePath` fixtures work without the real filesystem;
  // tests that care about the body or read failures override it.
  const readSkill = overrides.readSkill ?? (() => "Injected skill body.");

  // Capture the topic-change handler so a test can fire it (simulating the boundary's
  // session:topic-changed event) without constructing a real EventBus.
  let topicChangedHandler: (() => void) | undefined;
  const defaultOnTopicChanged = (h: () => void) => {
    topicChangedHandler = h;
  };

  registerSkillSuggestion(pi, {
    classifier: { classify, choose, runJob },
    isForking: overrides.isForking ?? (() => false),
    status,
    log: fakeLog,
    readSkill,
    onTopicChanged: overrides.onTopicChanged ?? defaultOnTopicChanged,
  });

  if (handler == null) throw new Error("handler not registered");
  return {
    handler,
    classify,
    choose,
    runJob,
    status,
    triggerTopicChanged: () => topicChangedHandler?.(),
    triggerCompaction: () => compactHandler?.(),
  };
};

// Most cases need no prior conversation: empty branch → "first message".
const emptyCtx = (): Pick<ExtensionContext, "sessionManager"> =>
  ({ sessionManager: { getEntries: () => [], getLeafId: () => null } }) as never;

/**
 * A branch of earlier turns, `texts[i]` being message i + 1: a user turn, then alternating with
 * assistant turns. The entries are chained, so the leaf's path runs through every one of them.
 */
const conversationCtx = (texts: string[]): Pick<ExtensionContext, "sessionManager"> =>
  ({
    sessionManager: {
      getEntries: () =>
        texts.map((text, index) => ({
          id: `m${index + 1}`,
          type: "message",
          parentId: index === 0 ? null : `m${index}`,
          timestamp: index + 1,
          message: {
            role: index % 2 === 0 ? "user" : "assistant",
            content: [{ type: "text", text }],
            timestamp: index + 1,
          },
        })),
      getLeafId: () => (texts.length === 0 ? null : `m${texts.length}`),
    },
  }) as never;

const event = (prompt: string, skills: Skill[]): BeforeAgentStartEvent => ({
  messageType: "user",
  prompt,
  systemPromptOptions: { skills },
});

const customEvent = (skills: Skill[]): BeforeAgentStartEvent => ({
  messageType: "custom",
  message: { customType: "timer-finished", content: "The 25 minute timer finished." },
  systemPromptOptions: { skills },
});

describe("SkillSelectionSchema", () => {
  it("defaults a classifier object with no skills key to an empty selection", () => {
    expect(parseWithSchema(SkillSelectionSchema, {}, "classification output")).toEqual({
      skills: [],
    });
  });

  it("preserves an explicit selection", () => {
    expect(
      parseWithSchema(SkillSelectionSchema, { skills: ["pdf-tools"] }, "classification output"),
    ).toEqual({ skills: ["pdf-tools"] });
  });
});

describe("registerSkillSuggestion", () => {
  it("injects the matched skill's full content as one hidden message (AC1)", async () => {
    const pdf = makeSkill("pdf-tools", "Work with PDFs");
    const classify = vi.fn().mockResolvedValue({ skills: ["pdf-tools"] });
    const { handler } = register({ classifier: { classify } });

    const result = await handler(event("merge these pdfs", [pdf]), emptyCtx());

    expect(result?.message.customType).toBe("skill-content");
    expect(result?.message.display).toBe(false);
    // Strengthened preface: authority framing, not the old "where relevant" softness.
    expect(result?.message.content).toContain("proactively loaded");
    expect(result?.message.content).toContain("rather than improvising");
    expect(result?.message.content).toContain('<injected-skill name="pdf-tools">');
    expect(result?.message.content).toContain("Injected skill body.");
    // Per-skill adherence line appended inside each injected-skill wrapper.
    expect(result?.message.content).toContain("If a workflow is defined, start it.");
    expect(result?.message.content).not.toContain("/skill:");
  });

  it("skips entirely (no classify) when isForking() is true (AC2)", async () => {
    const pdf = makeSkill("pdf-tools", "Work with PDFs");
    const classify = vi.fn();
    const { handler, status, runJob } = register(
      { classifier: { classify }, isForking: () => true },
      [roleEntry, jevEntry],
    );

    const result = await handler(event("merge pdfs", [pdf]), emptyCtx());

    expect(result).toBeUndefined();
    expect(runJob).not.toHaveBeenCalled();
    expect(classify).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalled();
  });

  it("does nothing on a run started by a custom message, which has no prompt to classify", async () => {
    const pdf = makeSkill("pdf-tools", "Work with PDFs");
    const classify = vi.fn();
    const choose = vi.fn();
    const { handler, status, runJob } = register({ classifier: { classify, choose } }, [
      jevEntry,
      roleEntry,
    ]);

    const result = await handler(customEvent([pdf]), emptyCtx());

    expect(result).toBeUndefined();
    expect(runJob).not.toHaveBeenCalled();
    expect(classify).not.toHaveBeenCalled();
    expect(choose).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalled();
    expect(fakeLog.warn).not.toHaveBeenCalled();
  });

  it("injects a lightweight reminder instead of full content for a skill already injected this branch", async () => {
    const pdf = makeSkill("pdf-tools", "Work with PDFs");
    const classify = vi.fn().mockResolvedValue({ skills: ["pdf-tools"] });
    const { handler } = register({ classifier: { classify } });

    // Turn 1: full injection.
    const first = await handler(event("merge pdfs", [pdf]), emptyCtx());
    expect(first?.message.content).toContain('<injected-skill name="pdf-tools">');

    // Turn 2: pdf is already injected and still relevant → a reminder, not a full re-injection.
    const second = await handler(event("mark this as read", [pdf]), emptyCtx());
    expect(second).toBeDefined();
    expect(second?.message.content).toContain('<skill-reminder name="pdf-tools">');
    expect(second?.message.content).not.toContain('<injected-skill name="pdf-tools">');
    expect(second?.message.content).not.toContain("Injected skill body.");
    // Classify runs every turn now (so already-injected skills can be re-anchored).
    expect(classify).toHaveBeenCalledTimes(2);
  });

  it("clears injected skills on a topic change so the new branch re-evaluates with full content", async () => {
    const pdf = makeSkill("pdf-tools", "Work with PDFs");
    const classify = vi.fn().mockResolvedValue({ skills: ["pdf-tools"] });
    const { handler, triggerTopicChanged } = register({ classifier: { classify } });

    // Turn 1: inject pdf in full.
    const first = await handler(event("merge pdfs", [pdf]), emptyCtx());
    expect(first?.message.content).toContain('<injected-skill name="pdf-tools">');

    // Same branch: pdf is already injected → a reminder, not a full re-injection.
    const second = await handler(event("more pdfs", [pdf]), emptyCtx());
    expect(second?.message.content).toContain('<skill-reminder name="pdf-tools">');

    // A topic shift (session:topic-changed) clears the per-branch record, so the new branch
    // re-injects pdf in full even though it was injected on the collapsed prior branch.
    triggerTopicChanged();
    const after = await handler(event("merge pdfs again", [pdf]), emptyCtx());
    expect(after?.message.content).toContain('<injected-skill name="pdf-tools">');
    expect(after?.message.content).not.toContain('<skill-reminder name="pdf-tools">');
  });

  it("re-injects a skill in full after compaction clears the per-branch record (issue-425)", async () => {
    const pdf = makeSkill("pdf-tools", "Work with PDFs");
    const classify = vi.fn().mockResolvedValue({ skills: ["pdf-tools"] });
    const { handler, triggerCompaction } = register({ classifier: { classify } });

    // Turn 1: full injection.
    const first = await handler(event("merge pdfs", [pdf]), emptyCtx());
    expect(first?.message.content).toContain('<injected-skill name="pdf-tools">');

    // Turn 2: already injected → reminder.
    const second = await handler(event("more pdfs", [pdf]), emptyCtx());
    expect(second?.message.content).toContain('<skill-reminder name="pdf-tools">');

    // Mid-branch compaction summarizes the injected content out of the active context, so the
    // record clears and a later relevant turn re-injects pdf in full rather than reminding about
    // content that is no longer visible to the model.
    triggerCompaction();
    const after = await handler(event("mark this as read", [pdf]), emptyCtx());
    expect(after?.message.content).toContain('<injected-skill name="pdf-tools">');
    expect(after?.message.content).not.toContain('<skill-reminder name="pdf-tools">');
  });

  it("the reminder carries the skill name and a workflow nudge, never the body or paths", async () => {
    const pdf = makeSkill("pdf-tools", "Work with PDFs");
    const classify = vi.fn().mockResolvedValue({ skills: ["pdf-tools"] });
    const { handler } = register({ classifier: { classify } });

    await handler(event("merge pdfs", [pdf]), emptyCtx()); // full injection
    const reminder = await handler(event("mark as read", [pdf]), emptyCtx());
    const content = reminder?.message.content ?? "";

    expect(content).toContain('<skill-reminder name="pdf-tools">');
    expect(content).toContain("start_workflow");
    // A reminder never re-spends the body or leaks filesystem/invocation details.
    expect(content).not.toContain("<injected-skill");
    expect(content).not.toContain("Injected skill body.");
    expect(content).not.toContain("SKILL.md");
    expect(content).not.toContain("/skill:");
  });

  it("drops classifier names not in the eligible catalog (AC4)", async () => {
    const pdf = makeSkill("pdf-tools", "Work with PDFs");
    const classify = vi.fn().mockResolvedValue({ skills: ["made-up-skill"] });
    const { handler } = register({ classifier: { classify } });

    const result = await handler(event("do something", [pdf]), emptyCtx());

    expect(result).toBeUndefined();
  });

  it("never considers disableModelInvocation skills (AC5)", async () => {
    const hidden = makeSkill("secret", "Hidden", { disableModelInvocation: true });
    const classify = vi.fn();
    const { handler, runJob } = register({ classifier: { classify } }, [jevEntry, roleEntry]);

    const result = await handler(event("do something", [hidden]), emptyCtx());

    expect(result).toBeUndefined();
    expect(runJob).not.toHaveBeenCalled();
    expect(classify).not.toHaveBeenCalled();
  });

  it("returns undefined and logs when classify throws (AC6)", async () => {
    const pdf = makeSkill("pdf-tools", "Work with PDFs");
    const classify = vi.fn().mockRejectedValue(new Error("boom"));
    const { handler } = register({ classifier: { classify } });

    const result = await handler(event("merge pdfs", [pdf]), emptyCtx());

    expect(result).toBeUndefined();
    expect(fakeLog.warn).toHaveBeenCalled();
  });

  it("returns undefined when classify exceeds the deadline, aborting the request (AC7)", async () => {
    vi.useFakeTimers();
    try {
      const pdf = makeSkill("pdf-tools", "Work with PDFs");
      // A classify that never settles on its own — it must be cancelled via the deadline signal.
      const classify = vi.fn(
        ({ signal }: { signal?: AbortSignal }) =>
          new Promise<never>((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          }),
      );
      const { handler } = register({ classifier: { classify } });

      const pending = handler(event("merge pdfs", [pdf]), emptyCtx());
      await vi.advanceTimersByTimeAsync(SKILL_CLASSIFY_TIMEOUT_MS);

      await expect(pending).resolves.toBeUndefined();

      // The deadline aborted the underlying request — no Promise.race loser left in flight.
      const signal = classify.mock.calls[0]?.[0]?.signal as AbortSignal | undefined;
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(signal?.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not call classify or status when no skills are eligible (AC8)", async () => {
    const classify = vi.fn();
    const { handler, status, runJob } = register({ classifier: { classify } }, [
      jevEntry,
      roleEntry,
    ]);

    const result = await handler(event("anything", []), emptyCtx());

    expect(result).toBeUndefined();
    // No entry of the list is called, for either model type.
    expect(runJob).not.toHaveBeenCalled();
    expect(classify).not.toHaveBeenCalled();
    expect(status).not.toHaveBeenCalled();
  });

  it("packs multiple matches into one message, each as an injected-skill section (AC10)", async () => {
    const pdf = makeSkill("pdf-tools", "Work with PDFs");
    const csv = makeSkill("csv-tools", "Work with CSVs");
    const classify = vi.fn().mockResolvedValue({ skills: ["pdf-tools", "csv-tools"] });
    const { handler } = register({ classifier: { classify } });

    const result = await handler(event("process files", [pdf, csv]), emptyCtx());
    const content = result?.message.content ?? "";

    const sections = content.match(/<injected-skill /g) ?? [];
    expect(sections).toHaveLength(2);
    expect(content).toContain('<injected-skill name="pdf-tools">');
    expect(content).toContain('<injected-skill name="csv-tools">');
    // The wrapper carries only the skill name — no filesystem path, no /skill: command.
    expect(content).not.toContain("SKILL.md");
    expect(content).not.toContain("/skills/");
    expect(content).not.toContain("/skill:");
  });

  it("injects new skills in full and already-injected skills as reminders in one turn", async () => {
    const pdf = makeSkill("pdf-tools", "Work with PDFs");
    const csv = makeSkill("csv-tools", "Work with CSVs");

    const classify = vi
      .fn()
      .mockResolvedValueOnce({ skills: ["pdf-tools"] })
      .mockResolvedValueOnce({ skills: ["pdf-tools", "csv-tools"] });
    const { handler } = register({ classifier: { classify } });

    await handler(event("merge pdfs", [pdf, csv]), emptyCtx());
    const second = await handler(event("now the csv too", [pdf, csv]), emptyCtx());
    const content = second?.message.content ?? "";

    // csv is new → full content; pdf was already injected → reminder.
    expect(content).toContain('<injected-skill name="csv-tools">');
    expect(content).toContain('<skill-reminder name="pdf-tools">');
    expect(content).not.toContain('<injected-skill name="pdf-tools">');
  });

  it("injects the full file body returned by readSkill (AC1 body)", async () => {
    const pdf = makeSkill("pdf-tools", "Work with PDFs");
    const readSkill = vi.fn(() => "## Step 1\nDo the thing.");
    const classify = vi.fn().mockResolvedValue({ skills: ["pdf-tools"] });
    const { handler } = register({ classifier: { classify }, readSkill });

    const result = await handler(event("merge pdfs", [pdf]), emptyCtx());

    expect(result?.message.content).toContain("## Step 1\nDo the thing.");
    expect(readSkill).toHaveBeenCalledWith("/skills/pdf-tools/SKILL.md");
  });

  it("strips YAML frontmatter from the injected body, matching /skill (AC1)", async () => {
    const pdf = makeSkill("pdf-tools", "Work with PDFs");
    const readSkill = vi.fn(
      () => "---\nname: pdf-tools\ndescription: Work with PDFs\n---\n\n## Step 1\nDo the thing.",
    );
    const classify = vi.fn().mockResolvedValue({ skills: ["pdf-tools"] });
    const { handler } = register({ classifier: { classify }, readSkill });

    const result = await handler(event("merge pdfs", [pdf]), emptyCtx());

    const content = result?.message.content ?? "";
    expect(content).toContain("## Step 1\nDo the thing.");
    // Frontmatter is metadata already surfaced in the catalog — it must not leak into the injection.
    expect(content).not.toContain("name: pdf-tools");
    expect(content).not.toContain("description: Work with PDFs");
  });

  it("skips an unreadable skill but still injects the rest, logging a warning (AC7)", async () => {
    const pdf = makeSkill("pdf-tools", "Work with PDFs");
    const csv = makeSkill("csv-tools", "Work with CSVs");
    const readSkill = vi.fn((filePath: string) => {
      if (filePath.includes("pdf-tools")) throw new Error("ENOENT");
      return "csv body";
    });
    const classify = vi.fn().mockResolvedValue({ skills: ["pdf-tools", "csv-tools"] });
    const { handler } = register({ classifier: { classify }, readSkill });

    const result = await handler(event("process files", [pdf, csv]), emptyCtx());
    const content = result?.message.content ?? "";

    expect(content).not.toContain('<injected-skill name="pdf-tools">');
    expect(content).toContain('<injected-skill name="csv-tools">');
    expect(fakeLog.warn).toHaveBeenCalledWith(
      expect.objectContaining({ skill: "pdf-tools" }),
      expect.any(String),
    );
  });

  it("does not mark an unreadable skill as injected, so it can retry next turn (R4)", async () => {
    const pdf = makeSkill("pdf-tools", "Work with PDFs");
    const readSkill = vi.fn(() => {
      throw new Error("ENOENT");
    });
    const classify = vi.fn().mockResolvedValue({ skills: ["pdf-tools"] });
    const { handler } = register({ classifier: { classify }, readSkill });

    const first = await handler(event("merge pdfs", [pdf]), emptyCtx());
    expect(first).toBeUndefined();

    // Still a candidate next turn: classify runs again and read is re-attempted.
    const second = await handler(event("merge more pdfs", [pdf]), emptyCtx());
    expect(second).toBeUndefined();
    expect(readSkill).toHaveBeenCalledTimes(2);
  });

  it("skips empty and whitespace-only content without marking injected (AC7)", async () => {
    const pdf = makeSkill("pdf-tools", "Work with PDFs");
    const csv = makeSkill("csv-tools", "Work with CSVs");
    const txt = makeSkill("txt-tools", "Work with text");
    const classify = vi.fn().mockResolvedValue({ skills: ["pdf-tools", "csv-tools", "txt-tools"] });
    const { handler } = register({
      classifier: { classify },
      readSkill: (filePath) => {
        if (filePath.includes("pdf-tools")) return "";
        if (filePath.includes("csv-tools")) return "   \n";
        return "txt body";
      },
    });

    const result = await handler(event("process files", [pdf, csv, txt]), emptyCtx());
    const content = result?.message.content ?? "";

    expect(content).not.toContain('<injected-skill name="pdf-tools">');
    expect(content).not.toContain('<injected-skill name="csv-tools">');
    expect(content).toContain('<injected-skill name="txt-tools">');
    expect(fakeLog.debug).toHaveBeenCalledWith(
      expect.objectContaining({ skill: "pdf-tools" }),
      expect.any(String),
    );
    expect(fakeLog.debug).toHaveBeenCalledWith(
      expect.objectContaining({ skill: "csv-tools" }),
      expect.any(String),
    );
  });

  it("injects nothing and stays silent when every matched read fails (AC9)", async () => {
    const pdf = makeSkill("pdf-tools", "Work with PDFs");
    const csv = makeSkill("csv-tools", "Work with CSVs");
    const classify = vi.fn().mockResolvedValue({ skills: ["pdf-tools", "csv-tools"] });
    const { handler } = register({
      classifier: { classify },
      readSkill: () => {
        throw new Error("ENOENT");
      },
    });

    const result = await handler(event("process files", [pdf, csv]), emptyCtx());

    expect(result).toBeUndefined();
    expect(fakeLog.warn).toHaveBeenCalledTimes(2);
  });

  it("calls status exactly once when eligible and never when not (AC13)", async () => {
    const pdf = makeSkill("pdf-tools", "Work with PDFs");
    const classify = vi.fn().mockResolvedValue({ skills: [] });
    const { handler, status } = register({ classifier: { classify } });

    await handler(event("merge pdfs", [pdf]), emptyCtx());
    expect(status).toHaveBeenCalledTimes(1);

    await handler(event("nothing relevant", []), emptyCtx());
    expect(status).toHaveBeenCalledTimes(1);
  });

  it("passes the prior conversation, latest message, and catalog to classify (AC14)", async () => {
    const pdf = makeSkill("pdf-tools", "Work with PDFs");
    const classify = vi.fn().mockResolvedValue({ skills: [] });
    const { handler } = register({ classifier: { classify } });

    const ctx = {
      sessionManager: {
        getEntries: () => [
          {
            id: "e1",
            type: "message",
            timestamp: 1,
            message: {
              role: "user",
              content: [{ type: "text", text: "earlier talk about invoices" }],
              timestamp: 1,
            },
          },
        ],
        getLeafId: () => "e1",
      },
    } as never;

    await handler(event("merge the invoice pdfs", [pdf]), ctx);

    const call = classify.mock.calls[0]?.[0];
    expect(call.system).toContain("pdf-tools: Work with PDFs");
    expect(call.user).toContain("earlier talk about invoices");
    expect(call.user).toContain("merge the invoice pdfs");
  });

  it("returns undefined on an empty classifier selection (AC8 boundary)", async () => {
    const pdf = makeSkill("pdf-tools", "Work with PDFs");
    const classify = vi.fn().mockResolvedValue({ skills: [] });
    const { handler } = register({ classifier: { classify } });

    const result = await handler(event("merge pdfs", [pdf]), emptyCtx());

    expect(result).toBeUndefined();
  });

  // The selection is the `skillSelection` classification job: its model list is walked in order,
  // and an entry answers through the chat shape or through the classifier shape by its type.
  describe("the skillSelection job", () => {
    it("a classifier entry's pick is injected like a chat selection", async () => {
      const pdf = makeSkill("pdf-tools", "Work with PDFs");
      const choose = vi.fn().mockResolvedValue(choice("pdf-tools"));
      const { handler, classify } = register({ classifier: { choose } }, [jevEntry]);

      // Turn 1: the full injection, on the same hidden message a chat selection produces.
      const first = await handler(event("merge these pdfs", [pdf]), emptyCtx());
      expect(first?.message.customType).toBe("skill-content");
      expect(first?.message.display).toBe(false);
      expect(first?.message.content).toContain("proactively loaded");
      expect(first?.message.content).toContain('<injected-skill name="pdf-tools">');
      expect(first?.message.content).toContain("Injected skill body.");
      expect(first?.message.content).not.toContain("<skill-reminder");

      // Turn 2: the skill is already on the active path, so the same pick is a reminder.
      const second = await handler(event("mark this as read", [pdf]), emptyCtx());
      expect(second?.message.content).toContain('<skill-reminder name="pdf-tools">');
      expect(second?.message.content).not.toContain('<injected-skill name="pdf-tools">');
      expect(second?.message.content).not.toContain("Injected skill body.");

      // Both turns ran on the classifier entry alone. The top pick is the whole selection — one
      // skill — and the same rule routed it on both turns.
      expect(choose).toHaveBeenCalledTimes(2);
      expect(classify).not.toHaveBeenCalled();
      expect(fakeLogMocks.debug).toHaveBeenCalledWith(
        { invocable: 1, selected: 1, full: 1, reminders: 0 },
        "proactive skill classify completed",
      );
      expect(fakeLogMocks.debug).toHaveBeenCalledWith(
        { invocable: 1, selected: 1, full: 0, reminders: 1 },
        "proactive skill classify completed",
      );
    });

    it("a classifier entry answering none injects nothing and no other entry is tried", async () => {
      const pdf = makeSkill("pdf-tools", "Work with PDFs");
      const choose = vi.fn().mockResolvedValue(choice("none", 0.97));
      // A chat entry waits behind the classifier one: a failure would hand the call to it.
      const { handler, classify } = register({ classifier: { choose } }, [jevEntry, roleEntry]);

      const result = await handler(event("what is the capital of France", [pdf]), emptyCtx());

      expect(result).toBeUndefined();
      // "No skill" is the answer the question asked for: a result, never a failure. It maps to an
      // empty selection, not to a skill of that name.
      expect(choose).toHaveBeenCalledTimes(1);
      expect(classify).not.toHaveBeenCalled();
      expect(fakeLog.warn).not.toHaveBeenCalled();
      expect(fakeLogMocks.debug).toHaveBeenCalledWith(
        { invocable: 1, selected: 0, full: 0, reminders: 0 },
        "proactive skill classify completed",
      );
    });

    it("a classifier entry naming a skill that is not invocable injects nothing", async () => {
      const pdf = makeSkill("pdf-tools", "Work with PDFs");
      // A skill the model may not invoke is left out of the question, so its name is never offered.
      const secret = makeSkill("secret", "Hidden", { disableModelInvocation: true });
      const choose = vi.fn().mockResolvedValue(choice("secret"));
      const { handler, classify } = register({ classifier: { choose } }, [jevEntry, roleEntry]);

      const result = await handler(event("do something", [pdf, secret]), emptyCtx());

      expect(result).toBeUndefined();
      // A name that was not offered selects nothing, and that is a result too: the chat entry
      // behind the classifier one never ran.
      expect(choose).toHaveBeenCalledTimes(1);
      expect(classify).not.toHaveBeenCalled();
      expect(fakeLog.warn).not.toHaveBeenCalled();
      expect(fakeLogMocks.debug).toHaveBeenCalledWith(
        { invocable: 1, selected: 0, full: 0, reminders: 0 },
        "proactive skill classify completed",
      );
    });

    it("a skill named none never receives the no-skill answer", async () => {
      // A skill called "none" collides with the key the "no skill" option starts from, so the table
      // moves that option out of its way. The model answers "no skill", then names the skill.
      const none = makeSkill("none", "Do nothing in particular");
      const choose = vi
        .fn()
        .mockResolvedValueOnce(choice("_none", 0.97))
        .mockResolvedValueOnce(choice("none"));
      const { handler, classify } = register({ classifier: { choose } }, [jevEntry, roleEntry]);

      // Turn 1: "no skill" selects nothing — the skill of that name is not loaded by mistake.
      const first = await handler(event("anything", [none]), emptyCtx());
      expect(first).toBeUndefined();

      // The instruction names the option by the key the table settled on, and the skill keeps its
      // own name.
      const { instructions, criteria } = callAt<ChooseCall>(choose)[1].question;
      expect(instructions).toContain("Choose `_none` when no skill is clearly relevant");
      expect(instructions).not.toContain("Choose `none`");
      expect(criteria).toEqual({
        _none:
          "No skill is clearly relevant to the latest message; the assistant can answer without loading a skill's instructions",
        none: "Do nothing in particular",
      });

      // Turn 2: a pick of the skill itself is injected like any other.
      const second = await handler(event("anything", [none]), emptyCtx());
      expect(second?.message.content).toContain('<injected-skill name="none">');
      expect(classify).not.toHaveBeenCalled();
    });

    it("the classifier request carries the last 4 messages, the latest message and every invocable skill", async () => {
      const pdf = makeSkill("pdf-tools", "Work with PDFs");
      const csv = makeSkill("csv-tools", "Work with CSVs");
      const secret = makeSkill("secret", "Hidden", { disableModelInvocation: true });
      const choose = vi.fn().mockResolvedValue(choice("none"));
      const { handler } = register({ classifier: { choose } }, [jevEntry]);

      await handler(
        event("merge the invoice pdfs", [pdf, csv, secret]),
        conversationCtx(["one", "two", "three", "four", "five"]),
      );

      const [entry, request, context] = callAt<ChooseCall>(choose);

      expect(entry).toEqual(jevEntry);
      expect(context).toEqual({ isLast: true, signal: expect.any(AbortSignal) });

      // The evaluation's configuration: the last 4 messages of the conversation before this turn,
      // and the latest message beside them.
      expect(request.state).toEqual({
        conversation: "[Assistant]: two\n\n[User]: three\n\n[Assistant]: four\n\n[User]: five",
        latest_user_message: "merge the invoice pdfs",
      });
      expect(request.question.instructions).toBe(
        "Decide which of the assistant's available skills is worth loading to help with the latest user message. You are given the recent conversation, the latest user message, and a catalog of available skills by name and description. Choose the one skill whose full instructions would clearly help the assistant respond to the latest message. Choose `none` when no skill is clearly relevant.",
      );

      // "No skill" comes first, then every invocable skill under its own name. The hidden skill is
      // not offered.
      expect(request.question.criteria).toEqual({
        none: "No skill is clearly relevant to the latest message; the assistant can answer without loading a skill's instructions",
        "pdf-tools": "Work with PDFs",
        "csv-tools": "Work with CSVs",
      });
      expect(Object.keys(request.question.criteria)).toEqual(["none", "pdf-tools", "csv-tools"]);
    });

    it("the first message turns into the chat prompt's first-message note", async () => {
      const pdf = makeSkill("pdf-tools", "Work with PDFs");

      const choose = vi.fn().mockResolvedValue(choice("none"));
      await register({ classifier: { choose } }, [jevEntry]).handler(
        event("merge pdfs", [pdf]),
        emptyCtx(),
      );
      const chat = vi.fn().mockResolvedValue({ skills: [] });
      await register({ classifier: { classify: chat } }).handler(
        event("merge pdfs", [pdf]),
        emptyCtx(),
      );

      // With nothing before this turn, the conversation is the note the chat prompt writes in its
      // place.
      const note = "none — this is the first message";
      expect(callAt<ChooseCall>(choose)[1].state.conversation).toBe(note);
      expect(callAt<ClassifyCall>(chat)[0].user).toContain(`<conversation>${note}</conversation>`);
    });

    it("the chat shape passes the entry and retries only when the entry is last", async () => {
      const pdf = makeSkill("pdf-tools", "Work with PDFs");
      const first = chatEntry("zai/glm-5.4:low");
      const last = chatEntry("anthropic/claude-opus-4-5");
      // The first entry fails, so one call reaches the last one as well.
      const classify = vi
        .fn()
        .mockRejectedValueOnce(new Error("side completion failed: fetch failed"))
        .mockResolvedValueOnce({ skills: [] });
      const { handler, choose, runJob } = register({ classifier: { classify } }, [first, last]);

      await handler(event("merge pdfs", [pdf]), emptyCtx());

      // The handler runs the job under its deadline's signal, and hands it both call shapes.
      const [job, shapes, options] = callAt<RunJobCall>(runJob);
      expect(runJob).toHaveBeenCalledTimes(1);
      expect(job).toBe("skillSelection");
      expect(Object.keys(shapes).sort()).toEqual(["chat", "classifier"]);
      expect(options).toEqual({ signal: expect.any(AbortSignal) });

      // The call the chat shape has always made, on the entry the runner handed it: the entry
      // replaces the tier, and the JSON retry stays with the entry that is last.
      expect(classify).toHaveBeenCalledTimes(2);
      expect(callAt<ClassifyCall>(classify)[0]).toEqual({
        system: expect.stringContaining("<available-skills>"),
        user: expect.stringContaining("<latest-user-message>"),
        schema: SkillSelectionSchema,
        entry: first,
        signal: options?.signal,
        retry: false,
      });
      expect(callAt<ClassifyCall>(classify, 1)[0]).toEqual({
        system: expect.stringContaining("<available-skills>"),
        user: expect.stringContaining("<latest-user-message>"),
        schema: SkillSelectionSchema,
        entry: last,
        signal: options?.signal,
        retry: true,
      });
      expect(choose).not.toHaveBeenCalled();
    });

    it("a fallback from a failed entry still routes the second entry's selection", async () => {
      const pdf = makeSkill("pdf-tools", "Work with PDFs");
      // The first entry answers in prose with no JSON in it: a reply `classify` cannot parse.
      const prose = "Sure, the skill is pdf-tools; there is no JSON here";
      const unparseable = new SyntaxError(`Unexpected token 'S', "${prose}" is not valid JSON`);
      const classify = vi
        .fn()
        .mockRejectedValueOnce(unparseable)
        .mockResolvedValueOnce({ skills: ["pdf-tools"] });
      const { handler } = register({ classifier: { classify } }, [
        chatEntry("zai/glm-5.4:low"),
        chatEntry("zai/glm-5.4"),
      ]);

      const result = await handler(event("merge these pdfs", [pdf]), emptyCtx());

      expect(result?.message.content).toContain('<injected-skill name="pdf-tools">');

      // The first entry got its one attempt; the second handled the call.
      expect(classify).toHaveBeenCalledTimes(2);
      expect(callAt<ClassifyCall>(classify)[0]).toMatchObject({
        entry: { ref: "zai/glm-5.4:low" },
        retry: false,
      });
      expect(callAt<ClassifyCall>(classify, 1)[0]).toMatchObject({
        entry: { ref: "zai/glm-5.4" },
        retry: true,
      });

      // One warn line records the job, the failed entry with its reason, and the entry that
      // handled the call (R9).
      expect(fakeLogMocks.warn).toHaveBeenCalledTimes(1);
      expect(fakeLogMocks.warn).toHaveBeenCalledWith(
        {
          job: "skillSelection",
          handledBy: "zai/glm-5.4",
          attempts: 2,
          durationMs: expect.any(Number),
          failed: [{ ref: "zai/glm-5.4:low", reason: `unparseable reply: ${unparseable.message}` }],
        },
        "classification job used a later entry",
      );
    });

    it("every failed entry is named on the fail-open line", async () => {
      const pdf = makeSkill("pdf-tools", "Work with PDFs");
      const unauthorized = new Error("System One API error (401): unauthorized");
      const choose = vi.fn().mockRejectedValue(unauthorized);
      // What the real `classify` throws for a reply that came back blank.
      const classify = vi.fn().mockRejectedValue(new JobReplyError("empty reply"));
      const { handler } = register({ classifier: { classify, choose } }, [
        unusableEntry(
          "typesafe/jev-latest:low",
          'classifier-type model "typesafe/jev-latest" takes no thinking level — remove the ":low" suffix',
        ),
        jevEntry,
        chatEntry("zai/glm-5.4"),
      ]);

      const result = await handler(event("merge pdfs", [pdf]), emptyCtx());

      expect(result).toBeUndefined();

      // Each failure is of its own kind: an entry that cannot be used runs no shape, a classifier
      // entry's provider refuses it, and a chat entry answers nothing.
      expect(choose).toHaveBeenCalledTimes(1);
      expect(classify).toHaveBeenCalledTimes(1);

      // The runner writes no line when every entry fails, so the handler's is the only warn line.
      const [bindings, line] = callAt<WarnLine>(fakeLogMocks.warn);
      expect(fakeLogMocks.warn).toHaveBeenCalledTimes(1);
      expect(line).toBe("proactive skill selection failed — skipping injection");

      // It names each failed entry with its reference and reason.
      const failed: unknown = bindings.failed;
      expect(failed).toEqual([
        {
          ref: "typesafe/jev-latest:low",
          reason:
            'unusable entry: classifier-type model "typesafe/jev-latest" takes no thinking level — remove the ":low" suffix',
        },
        {
          ref: "typesafe/jev-latest",
          reason: "provider error: System One API error (401): unauthorized",
        },
        { ref: "zai/glm-5.4", reason: "empty reply" },
      ]);

      // The error it carries reads on its own: the job, and every entry that failed it.
      const err = bindings.err;
      if (!(err instanceof ClassificationJobError))
        throw new Error("the line carries no job error");
      expect(err.job).toBe("skillSelection");
      expect(err.message).toBe(
        'classification job "skillSelection" failed on every entry: ' +
          'typesafe/jev-latest:low — unusable entry: classifier-type model "typesafe/jev-latest" takes no thinking level — remove the ":low" suffix; ' +
          "typesafe/jev-latest — provider error: System One API error (401): unauthorized; " +
          "zai/glm-5.4 — empty reply",
      );
    });

    it("a failed first entry hands the same deadline signal to the second", async () => {
      vi.useFakeTimers();
      try {
        const pdf = makeSkill("pdf-tools", "Work with PDFs");

        // The first entry fails ten seconds in. The second then waits on a request that only the
        // deadline can end.
        const classify = vi
          .fn()
          .mockImplementationOnce(
            () =>
              new Promise<never>((_resolve, reject) => {
                setTimeout(() => reject(new Error("side completion failed: fetch failed")), 10_000);
              }),
          )
          .mockImplementation(({ signal }: { signal?: AbortSignal }) => {
            return new Promise<never>((_resolve, reject) => {
              signal?.addEventListener(
                "abort",
                () => reject(new Error("side completion failed: aborted")),
                { once: true },
              );
            });
          });
        const { handler, runJob } = register({ classifier: { classify } }, [
          chatEntry("zai/glm-5.4:low"),
          chatEntry("zai/glm-5.4"),
        ]);

        const pending = handler(event("merge pdfs", [pdf]), emptyCtx());
        await vi.advanceTimersByTimeAsync(10_000);
        await vi.advanceTimersByTimeAsync(0);

        // The first entry failed and the second is running, under the job's own signal, which the
        // failure left live.
        expect(classify).toHaveBeenCalledTimes(2);
        const jobSignal = callAt<RunJobCall>(runJob)[2]?.signal;
        expect(jobSignal).toBeInstanceOf(AbortSignal);
        expect(callAt<ClassifyCall>(classify)[0].signal).toBe(jobSignal);
        expect(callAt<ClassifyCall>(classify, 1)[0].signal).toBe(jobSignal);
        expect(jobSignal?.aborted).toBe(false);

        // One deadline covers the list: it passes 30 s after the job began, not after the second
        // entry did.
        await vi.advanceTimersByTimeAsync(SKILL_CLASSIFY_TIMEOUT_MS - 10_000 - 1);
        expect(jobSignal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(jobSignal?.aborted).toBe(true);

        await expect(pending).resolves.toBeUndefined();
        expect(fakeLogMocks.info).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("the deadline aborts the whole list and no later entry is called", async () => {
      vi.useFakeTimers();
      try {
        const pdf = makeSkill("pdf-tools", "Work with PDFs");

        // The first entry never answers on its own; the second would answer at once if it ran.
        const classify = vi
          .fn()
          .mockImplementationOnce(({ signal }: { signal?: AbortSignal }) => {
            return new Promise<never>((_resolve, reject) => {
              signal?.addEventListener(
                "abort",
                () => reject(new Error("side completion failed: aborted")),
                { once: true },
              );
            });
          })
          .mockResolvedValue({ skills: [] });
        const choose = vi.fn().mockResolvedValue(choice("pdf-tools"));
        const { handler } = register({ classifier: { classify, choose } }, [
          chatEntry("zai/glm-5.4:low"),
          jevEntry,
        ]);

        const pending = handler(event("merge pdfs", [pdf]), emptyCtx());
        await vi.advanceTimersByTimeAsync(SKILL_CLASSIFY_TIMEOUT_MS);

        await expect(pending).resolves.toBeUndefined();

        // The deadline aborts the entry in flight. It is not a failure that hands over: the later
        // entry is never called, through either shape, and nothing is injected.
        expect(classify).toHaveBeenCalledTimes(1);
        expect(choose).not.toHaveBeenCalled();
        expect(callAt<ClassifyCall>(classify)[0].signal?.aborted).toBe(true);

        // The line is the deadline's own: the error alone, with no failed entry beside it.
        expect(fakeLogMocks.warn).toHaveBeenCalledTimes(1);
        expect(fakeLogMocks.warn).toHaveBeenCalledWith(
          { err: expect.any(Error) },
          "proactive skill selection failed — skipping injection",
        );
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
