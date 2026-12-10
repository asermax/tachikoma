import type { Api, ClassifierApi, ClassifierModel, Model } from "@earendil-works/pi-ai";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";

import { ConfigError } from "../config/parse.ts";
import type { Config, ThinkingLevel } from "../config/schema.ts";
import type { Logger } from "../log.ts";
import { type ModelRef, type ModelTiers, parseModelRef } from "./models.ts";
import { cutHead } from "./sanitize.ts";

/**
 * The names of the three per-turn classification jobs — skill selection, topic shift and the
 * related-branch match — each one a `[classification]` key. The `satisfies` clause fails `tsc`
 * for a job with no config key and for a config key with no job. Read as a type only: a call
 * site names its job by writing the key.
 */
const CLASSIFICATION_JOBS = {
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

/**
 * A chat model. The job asks it in prose — a JSON one-shot, or a turn of a shadow fork — where a
 * classifier entry is asked one choice question.
 */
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

/**
 * A reply that no strict parser can use. Its message is already in the log vocabulary — `empty
 * reply`, `no recognized decision` — so a failed attempt reports it as it was thrown. Text that is
 * not JSON needs no such error: the runner words the parser's own as `unparseable reply: …`.
 */
export class JobReplyError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "JobReplyError";
  }
}

/** The most characters a reason has: a provider's message is kept to its text, on one line. */
const REASON_CHARS = 200;

/**
 * `text` on one line, at most {@link REASON_CHARS} characters. The cut is trimmed too: landing
 * right after a space would otherwise leave that space at the end of the reason.
 */
const reasonText = (text: string): string =>
  cutHead(text.replace(/\s+/g, " ").trim(), REASON_CHARS).trim();

/**
 * Why one attempt failed, in the log's vocabulary. A {@link JobReplyError} gives its own reason; a
 * reply that fails its schema is a `schema mismatch`; text that is not JSON is an `unparseable
 * reply`; anything else is a `provider error`, a missing credential included. The prefix says that
 * the failure was not recognized as a reply's, no more: a fault thrown by the code around a call
 * reads the same way, its message kept. Whitespace runs collapse to one space, and no request header
 * or body is read.
 */
export const jobFailureReason = (error: unknown): string => {
  if (error instanceof JobReplyError) return reasonText(error.message);

  const prefix =
    error instanceof ConfigError
      ? "schema mismatch: "
      : error instanceof SyntaxError
        ? "unparseable reply: "
        : "provider error: ";

  // See DES-004: only the message is read. A provider's error object can carry the request's
  // authorization header, so the reason never comes from anything else on it.
  return reasonText(prefix + messageOf(error));
};

/**
 * `failed` — every entry that failed, with its reason — for a {@link ClassificationJobError}, and
 * nothing for any other error. Spread into a call site's fail-open line, which stays one statement.
 */
export const jobFailureBindings = (error: unknown): { failed?: JobFailure[] } =>
  error instanceof ClassificationJobError ? { failed: error.failures } : {};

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

    // A `Set` keeps each reference's first occurrence, so the entries stay in the written order.
    return [...new Set(written)].map((ref) => this.listEntry(ref));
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
      if (thinkingLevel != null) {
        return {
          ...base,
          kind: "unusable",
          reason:
            `classifier-type model "${provider}/${id}" takes no thinking level — ` +
            `remove the ":${thinkingLevel}" suffix`,
        };
      }

      return { ...base, kind: "classifier", model: classifier };
    }

    const chat = this.registry.find(provider, id);

    if (chat == null) {
      return {
        ...base,
        kind: "unusable",
        reason: `model "${provider}/${id}" is not in pi's model registry`,
      };
    }

    return {
      ...base,
      kind: "chat",
      model: chat,
      ...(thinkingLevel != null ? { thinkingLevel } : {}),
    };
  }
}

/** What a shape is told about the attempt it runs. */
export interface JobAttemptContext {
  /**
   * True for the last entry — the only one whose call keeps its own retries. Every other entry makes
   * one attempt, and the next entry is its retry.
   */
  isLast: boolean;
  /** The call's signal, for a job that runs under a deadline. */
  signal?: AbortSignal;
}

/** A shape resolves to the job's result or throws; the runner owns order, position and failure. */
export interface JobShapes<T> {
  chat(entry: ChatJobEntry, context: JobAttemptContext): Promise<T>;
  classifier(entry: ClassifierJobEntry, context: JobAttemptContext): Promise<T>;
}

/**
 * Runs one call of a job over its entries, in order, until an entry handles it.
 *
 * An unusable entry fails without a call, with its reason. A shape that throws fails its entry and
 * the next one is tried; the first entry to return wins. The first entry's success is one `debug`
 * line, and a later entry's success is one `warn` line that names every entry that failed before
 * it. A failing attempt whose call's signal has been aborted has its error rethrown untouched: no
 * retry, no next entry and no line here — the call site logs its own deadline line.
 *
 * Throws a {@link ClassificationJobError} once every entry has failed; the call site turns that
 * into its fail-open result and line.
 */
export const runClassificationJob = async <T>(
  job: ClassificationJob,
  entries: readonly JobEntry[],
  shapes: JobShapes<T>,
  options: { log: Pick<Logger, "debug" | "warn">; signal?: AbortSignal },
): Promise<T> => {
  const { log, signal } = options;
  const startedAt = Date.now();
  const failures: JobFailure[] = [];

  for (const [index, entry] of entries.entries()) {
    const context: JobAttemptContext = { isLast: index === entries.length - 1, signal };

    if (entry.kind === "unusable") {
      failures.push({ ref: entry.ref, reason: `unusable entry: ${entry.reason}` });
      continue;
    }

    try {
      // Each branch narrows `entry` to the type its shape takes.
      const result =
        entry.kind === "chat"
          ? await shapes.chat(entry, context)
          : await shapes.classifier(entry, context);

      const line = {
        job,
        handledBy: entry.ref,
        attempts: index + 1,
        durationMs: Date.now() - startedAt,
      };

      if (index === 0) log.debug(line, "classification job finished");
      else log.warn({ ...line, failed: failures }, "classification job used a later entry");

      return result;
    } catch (error) {
      if (signal?.aborted) throw error;
      failures.push({ ref: entry.ref, reason: jobFailureReason(error) });
    }
  }

  throw new ClassificationJobError(job, failures);
};
