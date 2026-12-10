import type { Api, ClassifierApi, ClassifierModel, Model } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";

import type { Config, ThinkingLevel } from "../config/schema.ts";
import { type ModelRef, type ModelTiers, parseModelRef } from "./models.ts";

/**
 * The three per-turn classification jobs and the model lists they run on. Each job takes an ordered
 * list of entries under `[classification]`; `ClassifierJobs` resolves one against pi's registry.
 */
export const CLASSIFICATION_JOBS = {
  skillSelection: "skillSelection",
  topicShift: "topicShift",
  relatedBranch: "relatedBranch",
} as const satisfies Record<keyof Config["classification"], string>;

export type ClassificationJob = keyof typeof CLASSIFICATION_JOBS;

export interface JobEntryBase {
  /** The reference as written, for log lines. */
  ref: string;
  /** "list": written under [classification]; "role": the classifier role's own entry. */
  source: "list" | "role";
}

/** A chat model: the job keeps the prompt and the call it has today. */
export interface ChatJobEntry extends JobEntryBase {
  kind: "chat";
  model: Model<Api>;
  /** The reference's `:level` suffix. A call without one runs at pi's default thinking level. */
  thinkingLevel?: ThinkingLevel;
}

/** A pi classifier-type model: one choice question per call, and no thinking level. */
export interface ClassifierJobEntry extends JobEntryBase {
  kind: "classifier";
  model: ClassifierModel<ClassifierApi>;
}

/** A reference that cannot resolve. It keeps its position and fails every call. */
export interface UnusableJobEntry extends JobEntryBase {
  kind: "unusable";
  /** The bare cause; the runner's log line prefixes it with `unusable entry: `. */
  reason: string;
}

export type JobEntry = ChatJobEntry | ClassifierJobEntry | UnusableJobEntry;

export interface JobFailure {
  ref: string;
  reason: string;
}

/** Thrown by `runJob` when every entry of a job has failed. */
export class ClassificationJobError extends Error {
  readonly job: ClassificationJob;
  readonly failures: JobFailure[];

  constructor(job: ClassificationJob, failures: JobFailure[]) {
    super(
      `classification job "${job}" failed on every entry: ` +
        failures.map((failure) => `${failure.ref} — ${failure.reason}`).join("; "),
    );
    this.name = "ClassificationJobError";
    this.job = job;
    this.failures = failures;
  }
}

/** The registry's two lookups: `find` sees chat models, `findOfType` the other model types. */
type JobRegistry = Pick<ModelRegistry, "find" | "findOfType">;

/** Role resolution, for a job with no list of its own. */
type JobTiers = Pick<ModelTiers, "resolve">;

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** `provider/model-id` with its level when it has one: how a role's entry reads in a log line. */
const refOf = (model: Model<Api>, thinkingLevel: ThinkingLevel | undefined): string =>
  `${model.provider}/${model.id}${thinkingLevel != null ? `:${thinkingLevel}` : ""}`;

/**
 * Resolves a job's model list. A job with no list, or an empty one, runs on the `classifier` role's
 * own entry — there is no product-chosen default. Otherwise the written references become entries
 * in order, de-duplicated by the string as written. A reference that cannot resolve stays at its
 * position as an unusable entry, so a bad entry fails that call and never the boot.
 */
export class ClassifierJobs {
  private readonly classification: Config["classification"];
  private readonly registry: JobRegistry;
  private readonly tiers: JobTiers;

  constructor(classification: Config["classification"], registry: JobRegistry, tiers: JobTiers) {
    this.classification = classification;
    this.registry = registry;
    this.tiers = tiers;
  }

  /**
   * The job's entries in call order. Never throws, and never cached: each call reads the list and
   * asks the registry again, so a registry change is seen without a restart. Credentials are not
   * consulted here — the call's own error is authoritative.
   */
  resolve(job: ClassificationJob): JobEntry[] {
    const written = this.classification[job];

    if (written == null || written.length === 0) return [this.roleEntry()];

    const seen = new Set<string>();
    return written.flatMap((ref) => {
      if (seen.has(ref)) return [];
      seen.add(ref);
      return [this.listEntry(ref)];
    });
  }

  /** What a job with no list runs on: the `classifier` role, resolved as any tier is. */
  private roleEntry(): JobEntry {
    try {
      const { model, thinkingLevel } = this.tiers.resolve("classifier");

      return {
        kind: "chat",
        source: "role",
        ref: refOf(model, thinkingLevel),
        model,
        ...(thinkingLevel != null ? { thinkingLevel } : {}),
      };
    } catch (error) {
      return { kind: "unusable", source: "role", ref: "classifier role", reason: messageOf(error) };
    }
  }

  /**
   * One written reference. The classifier type is looked up first: `find` cannot see
   * classifier-type models, and a provider that lists one id under both types yields the
   * classifier-type model.
   */
  private listEntry(written: string): JobEntry {
    const base = { ref: written, source: "list" } as const;

    let parsed: ModelRef;
    try {
      parsed = parseModelRef(written);
    } catch (error) {
      return { ...base, kind: "unusable", reason: messageOf(error) };
    }

    const { provider, id, thinkingLevel } = parsed;
    const classifier = this.registry.findOfType("classifier", provider, id);

    if (classifier != null) {
      return thinkingLevel != null
        ? {
            ...base,
            kind: "unusable",
            reason:
              `classifier-type model "${provider}/${id}" takes no thinking level — ` +
              `remove the ":${thinkingLevel}" suffix`,
          }
        : { ...base, kind: "classifier", model: classifier };
    }

    const chat = this.registry.find(provider, id);

    return chat != null
      ? { ...base, kind: "chat", model: chat, ...(thinkingLevel != null ? { thinkingLevel } : {}) }
      : {
          ...base,
          kind: "unusable",
          reason: `model "${provider}/${id}" is not in pi's model registry`,
        };
  }
}
