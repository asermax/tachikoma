import type {
  Api,
  AssistantMessage,
  ClassifierContext,
  ClassifierOptions,
  Message,
  Model,
  SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { completeSimple } from "@earendil-works/pi-ai/compat";
import type { AgentSession, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Static, TSchema } from "typebox";

import { parseWithSchema } from "../config/parse.ts";
import type { ThinkingLevel } from "../config/schema.ts";
import type { Logger } from "../log.ts";
import {
  type ChatJobEntry,
  type ClassificationJob,
  type ClassifierJobEntry,
  type JobAttemptContext,
  JobReplyError,
  type JobShapes,
  runClassificationJob,
} from "./classifier-jobs.ts";
import { disposeSessionQuietly } from "./dispose.ts";
import type { AgentManager } from "./manager.ts";
import { effectiveThinkingLevel, type ModelTier } from "./models.ts";

export interface ClassifyOptions<S extends TSchema> {
  system: string;
  user: string;
  schema: S;
  tier?: ModelTier;
  /** A classification job's chat entry: replaces `tier` (see `CompleteOptions.entry`). */
  entry?: ChatJobEntry;
  /** Aborts the underlying provider request; a classify that times out passes its signal here. */
  signal?: AbortSignal;
  /** Output token cap (default 256 — classifications are tiny JSON objects). */
  maxTokens?: number;
  /** Sampling temperature (default 0 for deterministic classification). */
  temperature?: number;
  /**
   * Retry a failed attempt once on the same model (default true). False for an entry that is not
   * the last of its job's list: that entry gets one attempt, and the next entry is its retry.
   */
  retry?: boolean;
}

export interface CompleteOptions {
  system?: string;
  user: string;
  tier?: ModelTier;
  /**
   * A classification job's chat entry: the completion runs on the entry's model, at the thinking
   * level of its reference, instead of resolving `tier`.
   */
  entry?: ChatJobEntry;
  /** Cap output tokens, forwarded to the provider. */
  maxTokens?: number;
  /** Sampling temperature, forwarded to the provider. */
  temperature?: number;
  /** Aborts the underlying provider request. */
  signal?: AbortSignal;
}

/** The key of the one question a `choose` call asks; the answer comes back under it. */
const CHOICE_QUESTION = "decision";

/** What a classifier entry is asked: the state its question is about, and the question. */
export interface ChoiceRequest {
  /** JSON state the question is about: a conversation, a message, instructions. */
  state: ClassifierContext["state"];
  question: {
    instructions: string;
    /** Option key → what the option means. */
    criteria: Record<string, string>;
  };
}

/** A classifier entry's answer: the chosen option key as the model returned it; the job maps it. */
export interface ChoiceAnswer {
  choice: string;
  probabilities: Record<string, number>;
  confidence: number;
}

export interface HeadlessRunOptions {
  prompt: string;
  system?: string;
  /** pi built-in tool names the run may use (e.g. ["read", "grep"]). Default: none. */
  tools?: string[];
  /** Extra in-process tools for this run (their names are enabled automatically). */
  customTools?: ToolDefinition[];
  tier?: ModelTier;
  /** Explicit "provider/model-id[:thinkingLevel]" reference; overrides `tier` when set. */
  model?: string;
  /** Isolate the system prompt — suppress pi's append/context-files/skills so it is exactly `system`. */
  isolatePrompt?: boolean;
  /** Bind the registered background factories (tools + skill sources) into this run. */
  backgroundExtensions?: boolean;
  /**
   * Exposed extension tool names to grant this run, additive on top of `tools` (the resolved
   * built-ins). Empty/omitted = none granted (takes the built-in-allowlist path unchanged). Each
   * name is resolved source-agnostically against the opened session at execute time — a name that
   * does not register throws a self-correcting error before the run starts (see DLT-184).
   */
  extensionTools?: string[];
  /**
   * Additional skill directories for pi's loader, forwarded to `open()` (composes with
   * `isolatePrompt` — the run discovers exactly these directories' skills). See
   * `OpenSessionOptions.skillPaths`.
   */
  skillPaths?: string[];
  /**
   * Skill names to force-load from the run's skill catalog, forwarded to `open()`: each name's
   * full body is injected as hidden skill content on the run's single prompt. Intended for
   * isolated single-prompt runs only — see `OpenSessionOptions.forceLoadSkills`.
   */
  forceLoadSkills?: string[];
}

export interface HeadlessRunResult {
  text: string;
}

export interface BackgroundSessionOptions {
  system: string;
  customTools: ToolDefinition[];
  /** Resume from an existing pi session file instead of starting fresh. */
  sessionFile?: string | null;
  tier?: ModelTier;
}

/**
 * pi's built-in tool names — used to tell granted extension tools apart from built-ins when listing
 * the valid names in an unresolved-extension error. Mirrors the set the `delegate_to_agent` `tools`
 * param validates against (`src/extensions/skills/delegate.ts`); duplicated here because the agent
 * layer does not import from the skills extension. Reconcile into one shared source if pi's
 * built-in surface changes.
 */
const BUILTIN_TOOL_NAMES = new Set(["read", "grep", "find", "ls", "bash", "edit", "write"]);

const textOf = (message: AssistantMessage): string =>
  message.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("");

/** Last assistant turn's message from a session's message log: undefined when there is none. */
export const lastAssistantMessage = (
  messages: readonly { role: string }[],
): AssistantMessage | undefined => {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message == null || message.role !== "assistant") continue;
    if (!Array.isArray((message as { content?: unknown }).content)) continue;

    return message as AssistantMessage;
  }

  return undefined;
};

/** Last assistant turn's text from a session's message log. */
export const lastAssistantText = (messages: readonly { role: string }[]): string => {
  const message = lastAssistantMessage(messages);
  return message == null ? "" : textOf(message);
};

/**
 * Pull the first complete top-level JSON object out of model output. A fenced
 * block wins; otherwise a string-aware brace scan from the first `{` to its
 * match ignores any trailing prose or a second concatenated object — exactly the
 * shapes that surfaced as `Unexpected non-whitespace character after JSON`.
 */
export const extractJson = (text: string): string => {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced?.[1] != null) return fenced[1].trim();

  const start = text.indexOf("{");
  if (start === -1) return text.trim();

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = start; index < text.length; index += 1) {
    const char = text[index];

    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }

    if (char === '"') inString = true;
    else if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }

  // Unbalanced — fall back to everything from the first brace so JSON.parse
  // surfaces a precise error rather than silently swallowing the mismatch.
  return text.slice(start).trim();
};

/**
 * The tier a completion's log lines name, and only when the call came through one: a job entry
 * names its model itself.
 */
const tierBinding = (tier: ModelTier, entry: ChatJobEntry | undefined): { tier?: ModelTier } =>
  entry == null ? { tier } : {};

/** Side-channel LLM work outside the conversational session: classification and one-shot completions. */
export class SideRunner {
  private readonly manager: AgentManager;
  private readonly log: Logger;

  constructor(manager: AgentManager, log: Logger) {
    this.manager = manager;
    this.log = log;
  }

  async complete({
    system,
    user,
    tier = "processor",
    entry,
    maxTokens,
    temperature,
    signal,
  }: CompleteOptions): Promise<string> {
    const { model, thinkingLevel, origin } = this.modelFor(tier, entry);
    const modelRef = `${model.provider}/${model.id}`;

    this.log.debug({ ...origin, model: modelRef }, "side completion starting");

    const startedAt = Date.now();

    const apiKey = await this.manager.apiKeyFor(model.provider);
    const reasoning = effectiveThinkingLevel(this.manager.settingsManager, thinkingLevel);

    const messages: Message[] = [
      { role: "user", content: [{ type: "text", text: user }], timestamp: Date.now() },
    ];

    // Build the provider options only from what was given, passing `undefined` when
    // nothing is set (so the provider sees no options object at all, matching prior
    // behavior). maxTokens/temperature/signal are honored by pi-ai's OpenAI-compatible
    // providers (e.g. the GLM/ZAI classifier), including a signal-driven cancellation.
    const options: {
      apiKey?: string;
      maxTokens?: number;
      temperature?: number;
      signal?: AbortSignal;
      reasoning?: SimpleStreamOptions["reasoning"];
    } = {};
    if (apiKey != null) options.apiKey = apiKey;
    if (maxTokens != null) options.maxTokens = maxTokens;
    if (temperature != null) options.temperature = temperature;
    if (signal != null) options.signal = signal;
    // pi-ai types `reasoning` without "off" but no adapter rejects it: each maps a level to
    // what the model supports, as for any other level. A level is forwarded as written, not
    // rewritten.
    if (reasoning != null) options.reasoning = reasoning as SimpleStreamOptions["reasoning"];

    const result = await completeSimple(
      model,
      { ...(system != null ? { systemPrompt: system } : {}), messages },
      Object.keys(options).length > 0 ? options : undefined,
    );

    if (result.stopReason === "error" || result.stopReason === "aborted") {
      this.log.warn(
        {
          ...origin,
          model: modelRef,
          stopReason: result.stopReason,
          errorMessage: result.errorMessage,
        },
        "side completion failed",
      );

      throw new Error(`side completion failed: ${result.errorMessage ?? result.stopReason}`);
    }

    this.log.debug(
      { ...origin, model: modelRef, durationMs: Date.now() - startedAt },
      "side completion finished",
    );

    return textOf(result);
  }

  /**
   * What a completion runs on, and the tier its log lines name. A job entry names its model and its
   * level, as its list was resolved; any other call runs on its tier.
   */
  private modelFor(
    tier: ModelTier,
    entry: ChatJobEntry | undefined,
  ): { model: Model<Api>; thinkingLevel: ThinkingLevel | undefined; origin: { tier?: ModelTier } } {
    const origin = tierBinding(tier, entry);

    if (entry != null) {
      return { model: entry.model, thinkingLevel: entry.thinkingLevel, origin };
    }

    const resolved = this.manager.tiers.resolve(tier);

    if (resolved.fromPiDefaults) {
      this.log.debug(
        { tier, model: `${resolved.model.provider}/${resolved.model.id}` },
        "tier unset — using pi default model",
      );
    }

    return { model: resolved.model, thinkingLevel: resolved.thinkingLevel, origin };
  }

  /**
   * Headless agent run in an ephemeral pi session: tool use allowed, nothing persisted,
   * no Tachikoma extensions bound. Returns the final assistant text.
   */
  async run({
    prompt,
    system,
    tools = [],
    customTools,
    tier = "processor",
    model,
    isolatePrompt,
    backgroundExtensions,
    extensionTools,
    skillPaths,
    forceLoadSkills,
  }: HeadlessRunOptions): Promise<HeadlessRunResult> {
    // A non-empty `extensionTools` takes the grant path: bind the subagent-scoped factories and
    // resolve the requested names source-agnostically against the opened session (see DLT-184). An
    // empty/omitted list keeps the unchanged built-in-allowlist path.
    const requestedExtensions =
      extensionTools != null && extensionTools.length > 0 ? extensionTools : undefined;

    this.log.debug(
      { tier, model, tools, backgroundExtensions, extensionTools },
      "headless run starting",
    );

    const startedAt = Date.now();

    // A hard `tools` allowlist also filters out extension/custom tools, so a run that binds
    // factories — a background run OR an extension-grant run — must NOT set one: the bound factory
    // tools would otherwise be masked (the double-block). The grant run narrows the active set to
    // the resolved built-ins plus granted tools via setActiveToolsByName after open; other runs
    // keep an explicit built-in allowlist (plus their custom tools' names).
    const dropToolAllowlist = backgroundExtensions === true || requestedExtensions != null;

    const session = await this.manager.open({
      inMemory: true,
      bare: true,
      tier,
      ...(model != null ? { model } : {}),
      ...(isolatePrompt === true ? { isolatePrompt: true } : {}),
      ...(backgroundExtensions === true ? { bindBackgroundFactories: true } : {}),
      ...(requestedExtensions != null ? { bindSubagentFactories: true } : {}),
      ...(skillPaths != null && skillPaths.length > 0 ? { skillPaths } : {}),
      ...(forceLoadSkills != null && forceLoadSkills.length > 0 ? { forceLoadSkills } : {}),
      ...(dropToolAllowlist
        ? {}
        : { tools: [...tools, ...(customTools ?? []).map((tool) => tool.name)] }),
      ...(customTools != null ? { customTools } : {}),
      ...(system != null ? { systemPrompt: system } : {}),
    });

    try {
      if (requestedExtensions != null) {
        // Resolve every requested name against the session's full registry (Tachikoma-factory and
        // pi-native tools alike — source-agnostic), then narrow the active set to exactly the
        // resolved built-ins plus the granted tools. An unresolved name throws a self-correcting
        // error BEFORE the prompt runs, steering the model to a valid name (no run is attempted).
        // getAllTools/setActiveToolsByName are synchronous on the installed SDK (no await).
        const allTools = session.getAllTools();
        const available = new Set(allTools.map((tool) => tool.name));
        const missing = requestedExtensions.filter((name) => !available.has(name));
        if (missing.length > 0) {
          const grantable = allTools
            .map((tool) => tool.name)
            .filter((name) => !BUILTIN_TOOL_NAMES.has(name));
          const grantableText =
            grantable.length > 0 ? grantable.join(", ") : "(none are currently exposed)";
          throw new Error(
            `Unknown extension tools for delegate_to_agent: ${missing.join(", ")}. Exposed extension tools you can request via \`extensionTools\`: ${grantableText}.`,
          );
        }
        // setActiveToolsByName rebuilds the system prompt to reflect the new tool set; the change
        // takes effect on the next turn (`session.prompt` below).
        session.setActiveToolsByName([...tools, ...requestedExtensions]);
      }

      await session.prompt(prompt);

      this.log.debug({ tier, durationMs: Date.now() - startedAt }, "headless run finished");

      return { text: lastAssistantText(session.messages) };
    } catch (error) {
      this.log.warn(
        { err: error instanceof Error ? error.message : String(error), tier },
        "headless run failed",
      );

      throw error;
    } finally {
      await disposeSessionQuietly(session, this.log, "failed to dispose headless run session", {
        tier,
      });
    }
  }

  /**
   * Open a PERSISTENT pi session for an autonomous background task: a session file is written
   * under the workspace sessions dir, the curated background factories are bound, and the given
   * custom tools are active — with NO `tools` allowlist (a hard allowlist filters out
   * extension/custom tools). The caller prompts the returned session repeatedly across the
   * run loop and disposes it; `session.sessionFile` is the path to persist for resumption.
   */
  async openBackgroundSession({
    system,
    customTools,
    sessionFile,
    tier = "processor",
  }: BackgroundSessionOptions): Promise<AgentSession> {
    return this.manager.open({
      tier,
      bindBackgroundFactories: true,
      systemPrompt: system,
      customTools,
      ...(sessionFile != null ? { sessionFile } : {}),
    });
  }

  /**
   * Structured classification: instructs JSON output matching the schema, parses, and retries a
   * failed attempt once — unless `retry` is off or the call's deadline has passed. Output is capped
   * and sampled at temperature 0 (overridable), and an abort signal is forwarded so a slow classify
   * is cancelled at its deadline rather than left racing.
   */
  async classify<S extends TSchema>({
    system,
    user,
    schema,
    tier = "classifier",
    entry,
    signal,
    maxTokens = 256,
    temperature = 0,
    retry = true,
  }: ClassifyOptions<S>): Promise<Static<S>> {
    const instruction = `${system}\n\nRespond with a single JSON object matching this JSON Schema — no prose:\n${JSON.stringify(schema)}`;

    const attempt = async (extra: string): Promise<Static<S>> => {
      const text = await this.complete({
        system: instruction,
        user: `${user}${extra}`,
        tier,
        entry,
        maxTokens,
        temperature,
        signal,
      });
      if (text.trim() === "") throw new JobReplyError("empty reply");
      return parseWithSchema(schema, JSON.parse(extractJson(text)), "classification output");
    };

    try {
      return await attempt("");
    } catch (error) {
      // A deadline abort should not burn a second, already-aborted attempt.
      if (signal?.aborted) throw error;

      // The last entry of a job's list is the only one that retries on the same model; any other
      // entry gets one attempt, and the next entry is its retry.
      if (!retry) throw error;

      this.log.debug({ err: error }, "classification parse failed — retrying once");

      try {
        return await attempt("\n\n(Reminder: output ONLY the JSON object, nothing else.)");
      } catch (retryError) {
        this.log.warn(
          {
            err: retryError instanceof Error ? retryError.message : String(retryError),
            ...tierBinding(tier, entry),
          },
          "classification failed after retry",
        );

        throw retryError;
      }
    }
  }

  /**
   * One choice question over JSON state, through pi's classifier-type models: the call a
   * classification job's classifier entry makes. Returns the chosen option with its probabilities;
   * the job maps the key back to what it offered.
   *
   * pi's `classify` never rejects, so the failure is read from the result: a stop reason other than
   * `stop`, or no answer to the question, throws. The credential is resolved by pi at request time.
   */
  async choose(
    entry: ClassifierJobEntry,
    request: ChoiceRequest,
    context: JobAttemptContext,
  ): Promise<ChoiceAnswer> {
    const { model } = entry;

    // Built only from what the call needs, as `complete` builds its own.
    const options: ClassifierOptions = {};
    // pi-ai retries a failing request twice by default. An entry that is not the last makes one
    // request, so the hand-over waits for that alone; the last keeps pi's retries.
    if (!context.isLast) options.maxRetries = 0;
    if (context.signal != null) options.signal = context.signal;

    const result = await this.manager.modelRegistry.classify(
      model,
      {
        state: request.state,
        questions: { [CHOICE_QUESTION]: { type: "choice", ...request.question } },
      },
      options,
    );

    const answer = result.answers[CHOICE_QUESTION];

    if (result.stopReason !== "stop" || answer?.type !== "choice") {
      // A provider's message is kept as pi words it; a missing answer has none of its own.
      const failure =
        result.stopReason === "stop"
          ? `no answer to the question "${CHOICE_QUESTION}"`
          : (result.errorMessage ?? result.stopReason);

      // See DES-004: the runner that walks a job's entries owns the `warn` line of a hand-over, so
      // this failure stays at `debug` and a hand-over is one warn line.
      this.log.debug(
        {
          model: `${model.provider}/${model.id}`,
          stopReason: result.stopReason,
          errorMessage: failure,
        },
        "classifier call failed",
      );

      throw new Error(failure);
    }

    return {
      choice: answer.choice,
      probabilities: answer.probabilities,
      confidence: answer.confidence,
    };
  }

  /**
   * Runs one classification job over its model list, on every call: the list is resolved when the
   * call is made, and the shared runner walks it in order until an entry handles the call. A job's
   * call site passes its two call shapes — one per entry type — and keeps its own fail-open
   * handling for the {@link ClassificationJobError} every entry failing throws.
   */
  async runJob<T>(
    job: ClassificationJob,
    shapes: JobShapes<T>,
    options: { signal?: AbortSignal } = {},
  ): Promise<T> {
    return runClassificationJob(job, this.manager.classifierJobs.resolve(job), shapes, {
      log: this.log,
      signal: options.signal,
    });
  }
}
