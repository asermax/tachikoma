import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Api, ClassifierApi, ClassifierModel, Model } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime, type SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  type ChatJobEntry,
  ClassificationJobError,
  type ClassifierJobEntry,
  ClassifierJobs,
  type JobEntry,
  JobReplyError,
  type JobShapes,
  jobFailureBindings,
  jobFailureReason,
  runClassificationJob,
  type UnusableJobEntry,
} from "../../src/agent/classifier-jobs.ts";
import { ModelTiers, parseModelRef, type ResolvedTier } from "../../src/agent/models.ts";
import { ConfigError } from "../../src/config/parse.ts";
import type { Config, ThinkingLevel } from "../../src/config/schema.ts";

type Lists = Config["classification"];
type Catalog = Record<string, { chat?: string[]; classifier?: string[] }>;

const glm = { provider: "zai", id: "glm-5.4" };
const claude = { provider: "anthropic", id: "claude-opus-4-5" };
const gemini = { provider: "google", id: "gemini-2.5-flash" };
const jev = { provider: "typesafe", id: "jev-latest", type: "classifier" } as const;
const dual = { provider: "acme", id: "dual", type: "classifier" } as const;

/** pi's two lookups over a hand-written catalog, read at each call: `find` sees the chat ids, `findOfType` the classifier ids. */
const fakeRegistry = (catalog: Catalog) => {
  const ids = (type: "chat" | "classifier", provider: string): string[] =>
    catalog[provider]?.[type] ?? [];

  return {
    find: vi.fn((provider: string, id: string) =>
      ids("chat", provider).includes(id) ? { provider, id } : undefined,
    ),
    findOfType: vi.fn((type: string, provider: string, id: string) =>
      type === "classifier" && ids("classifier", provider).includes(id)
        ? { provider, id, type: "classifier" as const }
        : undefined,
    ),
  };
};

const roleEntry = (
  model: { provider: string; id: string } = glm,
  thinkingLevel?: ThinkingLevel,
): ResolvedTier =>
  ({
    model,
    ...(thinkingLevel != null ? { thinkingLevel } : {}),
    fromPiDefaults: false,
  }) as unknown as ResolvedTier;

/** A resolver over the fake registry, whose classifier role resolves to `resolved` (or throws it). */
const build = (
  lists: Lists,
  catalog: Catalog = {},
  resolved: ResolvedTier | Error = roleEntry(),
) => {
  const registry = fakeRegistry(catalog);
  const tiers = {
    resolve: vi.fn((): ResolvedTier => {
      if (resolved instanceof Error) throw resolved;
      return resolved;
    }),
  };
  const jobs = new ClassifierJobs(
    lists,
    registry as unknown as Pick<ModelRegistry, "find" | "findOfType">,
    tiers as unknown as Pick<ModelTiers, "resolve">,
  );

  return { jobs, ...registry, tiers };
};

/** What `parseModelRef` says about a reference, so a case can pin "the parser's message" and not a copy of it. */
const parserReason = (ref: string): string => {
  try {
    parseModelRef(ref);
    return `${ref} parses`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};

/** pi settings with no default provider, model or thinking level. */
const emptySettings = {
  getDefaultProvider: () => undefined,
  getDefaultModel: () => undefined,
  getDefaultThinkingLevel: () => undefined,
} as unknown as SettingsManager;

describe("ClassifierJobs.resolve", () => {
  it("an unset list is the classifier role's entry", () => {
    // Another job's list is written: it leaves this job alone.
    const { jobs, find, findOfType, tiers } = build(
      { topicShift: ["typesafe/jev-latest"] },
      {},
      roleEntry(glm, "low"),
    );

    const entries: JobEntry[] = jobs.resolve("skillSelection");

    expect(entries).toEqual([
      { kind: "chat", source: "role", ref: "zai/glm-5.4:low", model: glm, thinkingLevel: "low" },
    ]);
    expect(tiers.resolve).toHaveBeenCalledWith("classifier");
    // The role resolves through the tiers; no list reference is looked up.
    expect(findOfType).not.toHaveBeenCalled();
    expect(find).not.toHaveBeenCalled();
  });

  it("an empty list is the role's entry too", () => {
    const { jobs, tiers } = build({ skillSelection: [] });

    expect(jobs.resolve("skillSelection")).toEqual([
      { kind: "chat", source: "role", ref: "zai/glm-5.4", model: glm },
    ]);
    expect(tiers.resolve).toHaveBeenCalledWith("classifier");
  });

  it("a role entry carries its level and its ref reads as written", () => {
    const leveled = build({}, {}, roleEntry(glm, "low")).jobs.resolve("skillSelection");

    expect(leveled).toEqual([
      { kind: "chat", source: "role", ref: "zai/glm-5.4:low", model: glm, thinkingLevel: "low" },
    ]);

    // With no level the ref carries no suffix and the entry has no level at all.
    const unleveled = build({}, {}, roleEntry(glm)).jobs.resolve("skillSelection");

    expect(unleveled).toEqual([{ kind: "chat", source: "role", ref: "zai/glm-5.4", model: glm }]);
    expect(unleveled[0]).not.toHaveProperty("thinkingLevel");
  });

  it("a role with no model is an unusable role entry carrying the reason", () => {
    const thrown = new Error(
      "No model available for the classifier tier: set [agent].classifier in config.toml, a default model in pi's settings.json, or provider credentials",
    );
    const { jobs } = build({}, {}, thrown);

    expect(jobs.resolve("relatedBranch")).toEqual([
      { kind: "unusable", source: "role", ref: "classifier role", reason: thrown.message },
    ]);
  });

  it("a role entry falls back to the processor role", () => {
    // The real `ModelTiers` over the fake registry, as tests/models.test.ts builds them: no
    // classifier role is written, so the role resolves to the processor's model.
    const registry = fakeRegistry({ google: { chat: ["gemini-2.5-flash"] } });
    const tiers = new ModelTiers(
      { processor: "google/gemini-2.5-flash" },
      registry as unknown as ModelRegistry,
      emptySettings,
    );
    const jobs = new ClassifierJobs(
      {},
      registry as unknown as Pick<ModelRegistry, "find" | "findOfType">,
      tiers,
    );

    expect(jobs.resolve("topicShift")).toEqual([
      { kind: "chat", source: "role", ref: "google/gemini-2.5-flash", model: gemini },
    ]);
  });

  it("a classifier-type reference resolves to the classifier model", () => {
    const { jobs, find, findOfType } = build(
      { skillSelection: ["typesafe/jev-latest"] },
      { typesafe: { classifier: ["jev-latest"] } },
    );

    expect(jobs.resolve("skillSelection")).toEqual([
      { kind: "classifier", source: "list", ref: "typesafe/jev-latest", model: jev },
    ]);
    expect(findOfType).toHaveBeenCalledWith("classifier", "typesafe", "jev-latest");
    // The classifier hit answers the lookup; the chat list is not asked.
    expect(find).not.toHaveBeenCalled();
  });

  it("a reference listed under both types resolves to the classifier-type model", () => {
    const { jobs, find, findOfType } = build(
      { topicShift: ["acme/dual"] },
      { acme: { chat: ["dual"], classifier: ["dual"] } },
    );

    expect(jobs.resolve("topicShift")).toEqual([
      { kind: "classifier", source: "list", ref: "acme/dual", model: dual },
    ]);
    expect(findOfType).toHaveBeenCalledWith("classifier", "acme", "dual");
    expect(find).not.toHaveBeenCalled();
  });

  it("a classifier-type reference with a thinking level is unusable, naming the suffix", () => {
    const { jobs } = build(
      { skillSelection: ["typesafe/jev-latest:low"] },
      { typesafe: { classifier: ["jev-latest"] } },
    );

    const entries: JobEntry[] = jobs.resolve("skillSelection");

    expect(entries).toEqual([
      {
        kind: "unusable",
        source: "list",
        ref: "typesafe/jev-latest:low",
        reason:
          'classifier-type model "typesafe/jev-latest" takes no thinking level — remove the ":low" suffix',
      },
    ]);
  });

  it("a malformed reference is unusable and stays at its position", () => {
    const { jobs } = build(
      {
        skillSelection: ["typesafe/jev-latest", "not-a-reference", "zai/glm-5.4:low"],
      },
      { typesafe: { classifier: ["jev-latest"] }, zai: { chat: ["glm-5.4"] } },
    );

    const entries: JobEntry[] = jobs.resolve("skillSelection");

    expect(entries).toHaveLength(3);
    expect(entries[1]).toEqual({
      kind: "unusable",
      source: "list",
      ref: "not-a-reference",
      reason: parserReason("not-a-reference"),
    });
    // Its neighbours resolve as they would without it.
    expect(entries[0]).toEqual({
      kind: "classifier",
      source: "list",
      ref: "typesafe/jev-latest",
      model: jev,
    });
    expect(entries[2]).toEqual({
      kind: "chat",
      source: "list",
      ref: "zai/glm-5.4:low",
      model: glm,
      thinkingLevel: "low",
    });
  });

  it("an unknown model is unusable", () => {
    const { jobs } = build(
      { relatedBranch: ["zai/glm-9", "zai/glm-9:high"] },
      { zai: { chat: ["glm-5.4"] } },
    );

    expect(jobs.resolve("relatedBranch")).toEqual([
      {
        kind: "unusable",
        source: "list",
        ref: "zai/glm-9",
        reason: 'model "zai/glm-9" is not in pi\'s model registry',
      },
      // The reason names the model, not the suffix.
      {
        kind: "unusable",
        source: "list",
        ref: "zai/glm-9:high",
        reason: 'model "zai/glm-9" is not in pi\'s model registry',
      },
    ]);
  });

  it("a repeated reference counts once, at its first position", () => {
    const { jobs, findOfType, find } = build(
      {
        skillSelection: [
          "zai/glm-5.4",
          "zai/glm-5.4:low",
          "typesafe/jev-latest",
          "zai/glm-5.4",
          "typesafe/jev-latest",
        ],
      },
      { typesafe: { classifier: ["jev-latest"] }, zai: { chat: ["glm-5.4"] } },
    );

    // The same model at another level is another reference: it stays.
    expect(jobs.resolve("skillSelection")).toEqual([
      { kind: "chat", source: "list", ref: "zai/glm-5.4", model: glm },
      { kind: "chat", source: "list", ref: "zai/glm-5.4:low", model: glm, thinkingLevel: "low" },
      { kind: "classifier", source: "list", ref: "typesafe/jev-latest", model: jev },
    ]);
    // Each distinct reference is looked up once.
    expect(findOfType).toHaveBeenCalledTimes(3);
    expect(find).toHaveBeenCalledTimes(2);
  });

  it("chat entries keep the written order and their level", () => {
    const { jobs } = build(
      {
        topicShift: ["zai/glm-5.4:low", "anthropic/claude-opus-4-5", "google/gemini-2.5-pro:high"],
      },
      {
        zai: { chat: ["glm-5.4"] },
        anthropic: { chat: ["claude-opus-4-5"] },
        google: { chat: ["gemini-2.5-pro"] },
      },
    );

    const entries: JobEntry[] = jobs.resolve("topicShift");

    expect(entries).toEqual([
      { kind: "chat", source: "list", ref: "zai/glm-5.4:low", model: glm, thinkingLevel: "low" },
      { kind: "chat", source: "list", ref: "anthropic/claude-opus-4-5", model: claude },
      {
        kind: "chat",
        source: "list",
        ref: "google/gemini-2.5-pro:high",
        model: { provider: "google", id: "gemini-2.5-pro" },
        thinkingLevel: "high",
      },
    ]);
    expect(entries[1]).not.toHaveProperty("thinkingLevel");
  });

  it("resolves again on every call, with nothing cached", () => {
    const classifierIds: string[] = [];
    const { jobs } = build(
      { skillSelection: ["typesafe/jev-latest"] },
      { typesafe: { classifier: classifierIds } },
    );

    // The registry changes under the resolver, as pi's does after a refresh.
    expect(jobs.resolve("skillSelection")).toEqual([
      {
        kind: "unusable",
        source: "list",
        ref: "typesafe/jev-latest",
        reason: 'model "typesafe/jev-latest" is not in pi\'s model registry',
      },
    ]);
    classifierIds.push("jev-latest");
    expect(jobs.resolve("skillSelection")).toEqual([
      { kind: "classifier", source: "list", ref: "typesafe/jev-latest", model: jev },
    ]);
  });
});

describe("ClassificationJobError", () => {
  it("names the job and each failed entry in its message", () => {
    const failures = [
      { ref: "typesafe/jev-latest", reason: "provider error: System One API error (401)" },
      { ref: "zai/glm-5.4:low", reason: "empty reply" },
    ];

    const error = new ClassificationJobError("topicShift", failures);

    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("ClassificationJobError");
    expect(error.job).toBe("topicShift");
    expect(error.failures).toBe(failures);
    expect(error.message).toBe(
      'classification job "topicShift" failed on every entry: ' +
        "typesafe/jev-latest — provider error: System One API error (401); zai/glm-5.4:low — empty reply",
    );
  });
});

/**
 * The same resolver over pi's own `ModelRegistry`, on the pinned version's built-in catalog. The
 * cases above run against a fake written to match pi's code; these show the two agree. Nothing
 * reaches a model or the network: the runtime is created offline in a directory of its own, and no
 * credential is stored, because resolution does not consult credentials.
 */
describe("ClassifierJobs.resolve on pi's registry", () => {
  let runtimeDir: string;
  let registry: ModelRegistry;

  beforeAll(async () => {
    runtimeDir = await mkdtemp(join(tmpdir(), "tachi-classifier-jobs-"));
    const modelRuntime = await ModelRuntime.create({
      // A path of our own keeps the runtime off the operator's `~/.pi/agent`.
      authPath: join(runtimeDir, "auth.json"),
      modelsPath: null,
      refreshOnCreate: false,
    });
    registry = new ModelRegistry(modelRuntime);
  });

  afterAll(async () => {
    await rm(runtimeDir, { recursive: true, force: true });
  });

  const offlineJobs = (list: string[]): ClassifierJobs =>
    new ClassifierJobs({ skillSelection: list }, registry, {
      // A written list never asks the tiers.
      resolve: () => {
        throw new Error("a written list never asks the tiers");
      },
    });

  it("finds a classifier-type model only through the type-aware lookup", () => {
    // The fact behind the lookup order, on pi's registry: `find` reads the chat list alone.
    expect(registry.findOfType("classifier", "typesafe", "jev-latest")?.id).toBe("jev-latest");
    expect(registry.find("typesafe", "jev-latest")).toBeUndefined();
    expect(registry.find("zai", "glm-5.4")?.id).toBe("glm-5.4");
    expect(registry.findOfType("classifier", "zai", "glm-5.4")).toBeUndefined();
  });

  it("resolves each entry type from pi's built-in catalog", () => {
    const entries: JobEntry[] = offlineJobs([
      "typesafe/jev-latest",
      "zai/glm-5.4:low",
      "typesafe/jev-latest:low",
      "typesafe/jev-missing",
    ]).resolve("skillSelection");

    expect(entries.map((entry) => entry.kind)).toEqual([
      "classifier",
      "chat",
      "unusable",
      "unusable",
    ]);
    expect(entries[0]).toMatchObject({
      source: "list",
      ref: "typesafe/jev-latest",
      model: { provider: "typesafe", id: "jev-latest", type: "classifier" },
    });
    expect(entries[1]).toMatchObject({
      source: "list",
      ref: "zai/glm-5.4:low",
      model: { provider: "zai", id: "glm-5.4", type: "chat" },
      thinkingLevel: "low",
    });
    expect(entries[2]).toMatchObject({
      ref: "typesafe/jev-latest:low",
      reason: expect.stringContaining('remove the ":low" suffix'),
    });
    expect(entries[3]).toMatchObject({
      ref: "typesafe/jev-missing",
      reason: 'model "typesafe/jev-missing" is not in pi\'s model registry',
    });
  });

  it("a role that names a classifier-type model is an unusable role entry", () => {
    // A role stays chat-only, because sessions open on roles: the real `ModelTiers` resolves it
    // through the chat lookup, and pi's own message becomes the reason.
    const tiers = new ModelTiers({ classifier: "typesafe/jev-latest" }, registry, emptySettings);
    const jobs = new ClassifierJobs({}, registry, tiers);

    expect(jobs.resolve("skillSelection")).toEqual([
      {
        kind: "unusable",
        source: "role",
        ref: "classifier role",
        reason: 'Model "typesafe/jev-latest" (classifier tier) not found in pi\'s model registry',
      },
    ]);
  });
});

// --- The runner and the reason mapping (Steps 10 and 11) ---

/** A chat entry, as `ClassifierJobs` resolves one from a list. */
const chat = (ref: string, thinkingLevel?: ThinkingLevel): ChatJobEntry => ({
  kind: "chat",
  source: "list",
  ref,
  model: glm as unknown as Model<Api>,
  ...(thinkingLevel != null ? { thinkingLevel } : {}),
});

/** A classifier-type entry, as `ClassifierJobs` resolves one from a list. */
const classifier = (ref: string): ClassifierJobEntry => ({
  kind: "classifier",
  source: "list",
  ref,
  model: jev as unknown as ClassifierModel<ClassifierApi>,
});

const unusable = (ref: string, reason: string): UnusableJobEntry => ({
  kind: "unusable",
  source: "list",
  ref,
  reason,
});

const makeLog = () => ({ debug: vi.fn(), warn: vi.fn() });

/** Two call shapes that answer with a string, as the runner is handed them, as typed mocks. */
const makeShapes = () => ({
  chat: vi.fn<JobShapes<string>["chat"]>(),
  classifier: vi.fn<JobShapes<string>["classifier"]>(),
});

/** The error `promise` rejects with; the case fails when it resolves instead. */
const rejectionOf = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to reject");
};

const jevEntry = classifier("typesafe/jev-latest");
const glmEntry = chat("zai/glm-5.4:low", "low");

describe("runClassificationJob", () => {
  it("the second entry handles the call when the first fails, and one warn line records both", async () => {
    const shapes = makeShapes();
    shapes.classifier.mockRejectedValue(
      new Error('System One API error (401): {"error":"unauthorized"}'),
    );
    shapes.chat.mockResolvedValue("shift");
    const log = makeLog();

    const result = await runClassificationJob("topicShift", [jevEntry, glmEntry], shapes, { log });

    expect(result).toBe("shift");
    // One line, at warn: the job, the entry that failed and why, and the one that handled the call.
    expect(log.warn).toHaveBeenCalledOnce();
    expect(log.warn).toHaveBeenCalledWith(
      {
        job: "topicShift",
        failed: [
          {
            ref: "typesafe/jev-latest",
            reason: 'provider error: System One API error (401): {"error":"unauthorized"}',
          },
        ],
        handledBy: "zai/glm-5.4:low",
        attempts: 2,
        durationMs: expect.any(Number),
      },
      "classification job used a later entry",
    );
    expect(log.debug).not.toHaveBeenCalled();
  });

  it("the first entry is attempted once and not again for that call", async () => {
    const shapes = makeShapes();
    const other = chat("anthropic/claude-opus-4-5");
    shapes.chat
      .mockRejectedValueOnce(new Error("side completion failed: 500"))
      .mockResolvedValueOnce("shift");

    await runClassificationJob("topicShift", [glmEntry, other], shapes, { log: makeLog() });

    // The first entry, then the second — and the first one never twice for the same call.
    expect(shapes.chat.mock.calls.map(([entry]) => entry.ref)).toEqual([
      "zai/glm-5.4:low",
      "anthropic/claude-opus-4-5",
    ]);
    expect(shapes.classifier).not.toHaveBeenCalled();
  });

  it("the first entry's success logs at debug and emits no warn", async () => {
    const shapes = makeShapes();
    shapes.classifier.mockResolvedValue("continue");
    const log = makeLog();

    await expect(
      runClassificationJob("topicShift", [jevEntry, glmEntry], shapes, { log }),
    ).resolves.toBe("continue");

    // The second entry is never reached, and no warn line is emitted.
    expect(shapes.chat).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.debug).toHaveBeenCalledOnce();
    expect(log.debug).toHaveBeenCalledWith(
      {
        job: "topicShift",
        handledBy: "typesafe/jev-latest",
        attempts: 1,
        durationMs: expect.any(Number),
      },
      "classification job finished",
    );
  });

  it("every failure ends in a ClassificationJobError that names the job and each failed entry", async () => {
    const shapes = makeShapes();
    shapes.chat.mockRejectedValue(new JobReplyError("empty reply"));
    shapes.classifier.mockRejectedValue(
      new SyntaxError("Unexpected token < in JSON at position 0"),
    );
    const suffix =
      'classifier-type model "typesafe/jev-latest" takes no thinking level — remove the ":low" suffix';
    const broken = unusable("typesafe/jev-latest:low", suffix);
    const log = makeLog();

    const error = await rejectionOf(
      runClassificationJob("skillSelection", [glmEntry, broken, jevEntry], shapes, { log }),
    );

    // One error for the call site's fail-open line, carrying every failure in list order.
    expect(error).toBeInstanceOf(ClassificationJobError);
    if (!(error instanceof ClassificationJobError)) throw new Error("not a job error");
    expect(error.job).toBe("skillSelection");
    expect(error.failures).toEqual([
      { ref: "zai/glm-5.4:low", reason: "empty reply" },
      { ref: "typesafe/jev-latest:low", reason: `unusable entry: ${suffix}` },
      {
        ref: "typesafe/jev-latest",
        reason: "unparseable reply: Unexpected token < in JSON at position 0",
      },
    ]);
    // The runner logs no line of its own: the call site owns the fail-open line.
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.debug).not.toHaveBeenCalled();
  });

  it("an aborted call rethrows the attempt's error untouched and tries no later entry", async () => {
    const controller = new AbortController();
    const deadline = new Error("side completion failed: aborted");
    const shapes = makeShapes();
    shapes.chat.mockImplementation(async () => {
      // The deadline passes while the first entry's call is in flight.
      controller.abort();
      throw deadline;
    });
    const log = makeLog();

    const error = await rejectionOf(
      runClassificationJob("skillSelection", [glmEntry, jevEntry], shapes, {
        log,
        signal: controller.signal,
      }),
    );

    // The attempt's own error, the same object: nothing is wrapped, retried or handed over.
    expect(error).toBe(deadline);
    expect(shapes.chat).toHaveBeenCalledOnce();
    expect(shapes.classifier).not.toHaveBeenCalled();
    // No line is the runner's: the call site logs its deadline line.
    expect(log.warn).not.toHaveBeenCalled();
    expect(log.debug).not.toHaveBeenCalled();
  });

  it("an unusable entry runs no shape and fails with its reason at its position", async () => {
    const shapes = makeShapes();
    const broken = unusable("not-a-reference", parserReason("not-a-reference"));
    shapes.classifier.mockRejectedValue(new Error("Provider is not configured: typesafe"));
    shapes.chat.mockResolvedValue("shift");
    const log = makeLog();

    await runClassificationJob("topicShift", [jevEntry, broken, glmEntry], shapes, { log });

    // Only the usable entries on either side of it make a call.
    expect(shapes.classifier).toHaveBeenCalledOnce();
    expect(shapes.chat).toHaveBeenCalledOnce();
    expect(log.warn).toHaveBeenCalledWith(
      {
        job: "topicShift",
        failed: [
          {
            ref: "typesafe/jev-latest",
            reason: "provider error: Provider is not configured: typesafe",
          },
          { ref: "not-a-reference", reason: `unusable entry: ${parserReason("not-a-reference")}` },
        ],
        handledBy: "zai/glm-5.4:low",
        attempts: 3,
        durationMs: expect.any(Number),
      },
      "classification job used a later entry",
    );
  });

  it("the next call starts again from the first entry", async () => {
    const shapes = makeShapes();
    shapes.classifier.mockRejectedValueOnce(new Error("down")).mockResolvedValue("continue");
    const log = makeLog();

    await runClassificationJob("topicShift", [jevEntry, glmEntry], shapes, { log });
    await runClassificationJob("topicShift", [jevEntry, glmEntry], shapes, { log });

    // Nothing is held against the first entry: the next call tries it first, and it handles that one.
    expect(shapes.classifier).toHaveBeenCalledTimes(2);
    expect(shapes.chat).toHaveBeenCalledOnce();
    expect(log.warn).toHaveBeenCalledOnce();
    expect(log.debug).toHaveBeenCalledWith(
      {
        job: "topicShift",
        handledBy: "typesafe/jev-latest",
        attempts: 1,
        durationMs: expect.any(Number),
      },
      "classification job finished",
    );
  });

  it("hands each shape its entry, whether that entry is the last one, and the call's signal", async () => {
    const controller = new AbortController();
    const shapes = makeShapes();
    shapes.classifier.mockRejectedValue(new Error("down"));
    shapes.chat.mockResolvedValue("shift");
    const broken = unusable("typesafe/jev-latest:low", "takes no thinking level");
    const entries = [jevEntry, broken, glmEntry];

    await runClassificationJob("topicShift", entries, shapes, {
      log: makeLog(),
      signal: controller.signal,
    });
    await runClassificationJob("topicShift", entries, shapes, { log: makeLog() });

    // The unusable entry between them counts as a tried entry: only the last one is told it is last.
    expect(shapes.classifier).toHaveBeenNthCalledWith(1, jevEntry, {
      isLast: false,
      signal: controller.signal,
    });
    expect(shapes.chat).toHaveBeenNthCalledWith(1, glmEntry, {
      isLast: true,
      signal: controller.signal,
    });
    // A call with no signal hands the shapes none.
    expect(shapes.classifier).toHaveBeenNthCalledWith(2, jevEntry, {
      isLast: false,
      signal: undefined,
    });
    expect(shapes.chat).toHaveBeenNthCalledWith(2, glmEntry, { isLast: true, signal: undefined });
  });
});

describe("jobFailureReason", () => {
  it("a JobReplyError gives its own reason", () => {
    expect(jobFailureReason(new JobReplyError("empty reply"))).toBe("empty reply");
    expect(jobFailureReason(new JobReplyError("no recognized decision"))).toBe(
      "no recognized decision",
    );
  });

  it("a ConfigError is a schema mismatch", () => {
    expect(
      jobFailureReason(
        new ConfigError("Invalid classification output:\n  /: must have required properties label"),
      ),
    ).toBe(
      "schema mismatch: Invalid classification output: /: must have required properties label",
    );
  });

  it("a SyntaxError is an unparseable reply", () => {
    expect(jobFailureReason(new SyntaxError("Unexpected token < in JSON at position 0"))).toBe(
      "unparseable reply: Unexpected token < in JSON at position 0",
    );
  });

  it("any other error is a provider error, a thrown string included", () => {
    expect(
      jobFailureReason(new Error("side completion failed: Provider is not configured: typesafe")),
    ).toBe("provider error: side completion failed: Provider is not configured: typesafe");
    expect(jobFailureReason("boom")).toBe("provider error: boom");
  });

  it("collapses whitespace runs to one space", () => {
    // A schema message is written on several lines: the reason is one.
    expect(
      jobFailureReason(
        new ConfigError(
          "Invalid classification output:\n  /label: must be string\n  /skills: must be array",
        ),
      ),
    ).toBe(
      "schema mismatch: Invalid classification output: /label: must be string /skills: must be array",
    );
    expect(jobFailureReason(new JobReplyError("  unparseable reply: line one\n\tline two  "))).toBe(
      "unparseable reply: line one line two",
    );
  });

  it("cuts a reason at 200 characters", () => {
    // A reply's own reason has the whole length to itself.
    expect(jobFailureReason(new JobReplyError("x".repeat(250)))).toBe("x".repeat(200));
    // A mapped one spends its prefix first: 200 less the 16 of "provider error: ".
    expect(jobFailureReason(new Error("x".repeat(250)))).toBe(`provider error: ${"x".repeat(184)}`);

    // A cut never leaves half a character behind: an emoji straddling it is left out whole.
    expect(jobFailureReason(new Error(`${"x".repeat(183)}😀${"x".repeat(10)}`))).toBe(
      `provider error: ${"x".repeat(183)}`,
    );
    expect(jobFailureReason(new Error(`${"x".repeat(182)}😀${"x".repeat(10)}`))).toBe(
      `provider error: ${"x".repeat(182)}😀`,
    );

    // A cut that lands right after a space does not leave it trailing.
    expect(jobFailureReason(new Error(`${"a".repeat(183)} ${"b".repeat(20)}`))).toBe(
      `provider error: ${"a".repeat(183)}`,
    );
  });
});

describe("jobFailureBindings", () => {
  it("gives a ClassificationJobError's failures, and nothing for any other error", () => {
    const failures = [{ ref: "zai/glm-5.4:low", reason: "empty reply" }];

    expect(jobFailureBindings(new ClassificationJobError("topicShift", failures))).toEqual({
      failed: failures,
    });
    // A deadline ends a call with the attempt's own error: the call site's line keeps `{ err }`.
    // Strict, because `{ failed: undefined }` would read as `{}` to a loose equality.
    expect(jobFailureBindings(new Error("side completion failed: aborted"))).toStrictEqual({});
    expect(jobFailureBindings(undefined)).toStrictEqual({});
  });
});
