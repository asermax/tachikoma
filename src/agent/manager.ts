import { existsSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
  type AgentSession,
  createAgentSession,
  DefaultResourceLoader,
  type ExtensionFactory,
  ModelRegistry,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Config } from "../config/schema.ts";
import type { AgentExtensionFactory } from "../extensions/api.ts";
import type { Logger } from "../log.ts";
import { localIsoDate } from "../util/dates.ts";
import type { Workspace } from "../workspace.ts";
import { ClassifierJobs } from "./classifier-jobs.ts";
import { disposeSession, disposeSessionQuietly } from "./dispose.ts";
import { forceLoadSkillsFactory } from "./force-load-skills.ts";
import { type ModelTier, ModelTiers } from "./models.ts";
import { resolveSessionTools, selectPiBuiltinExtensions } from "./pi-builtins.ts";
import { buildMainSystemPrompt } from "./prompts.ts";
import { lastAssistantMessage, lastAssistantText } from "./side-run.ts";

/**
 * A throwaway headless session forked from a live branch, used for non-invasive topic-shift
 * classification. `prompt` and `ask` each run one agent turn against the forked conversation and
 * return the assistant text. `ask` throws unless the turn stopped, so a caller that hands a failed
 * turn over to another model does not read it as a reply. `dispose` tears down the session and
 * deletes the temporary forked file.
 */
export interface ShadowFork {
  /**
   * The turn's text with no check on how the turn ended: a failed turn answers with whatever it
   * wrote before failing, often nothing. Used by `ask_branch`.
   */
  prompt(text: string): Promise<string>;
  /** The assistant text of a turn that ended with `stopReason: "stop"`; throws for any other end. */
  ask(text: string): Promise<string>;
  dispose(): Promise<void>;
}

export interface ShadowForkOptions {
  systemPrompt?: string;
  tier?: ModelTier;
  /** An explicit "provider/model-id[:thinkingLevel]" reference; pins the model over `tier`. */
  model?: string;
  /**
   * Run the turn on pi's auto-retry (default true). Off makes one request per turn; see
   * `OpenSessionOptions.autoRetry`.
   */
  autoRetry?: boolean;
}

export interface AgentSessionSources {
  piFactories: AgentExtensionFactory[];
  /** Factories bound into background task runs (scoped via `app.agent.use(f, { sessionScopes: [..., "background"] })`). */
  backgroundFactories: AgentExtensionFactory[];
  /** Factories bound into delegated subagent runs that request extension tools (scoped via `app.agent.use(f, { sessionScopes: [..., "subagent"] })`). */
  subagentFactories: AgentExtensionFactory[];
}

export interface OpenSessionOptions {
  /** Resume from an existing pi session file instead of starting fresh. */
  sessionFile?: string | null;
  /**
   * Fork a NEW session seeded with the full history of an existing pi session file. The source
   * transcript is read-only (never mutated): `SessionManager.forkFrom` copies its entries into a
   * fresh session file. Used by memory extraction to continue the just-ended conversation as the
   * same assistant. Must be opened on the normal (non-bare) path so the fork keeps the composed
   * persona and the agent's own tool set.
   */
  forkFromFile?: string | null;
  /** Ephemeral side session: nothing persisted to disk. */
  inMemory?: boolean;
  /** Skip registered extension factories and system prompt builders (headless side work). */
  bare?: boolean;
  tools?: string[];
  customTools?: ToolDefinition[];
  systemPrompt?: string;
  tier?: ModelTier;
  /** Explicit "provider/model-id[:thinkingLevel]" reference; pins the model over `tier`. */
  model?: string;
  /**
   * Run the session on pi's turn auto-retry (default true). Off, the session is seated on a
   * private in-memory copy of the settings with the retry disabled, so one prompt is one request
   * however the provider answers: for a one-prompt fork that is one entry of a fallback list and
   * hands a failed turn over to the next. Nothing is read from or written to disk for the copy.
   */
  autoRetry?: boolean;
  /**
   * Fully isolate the system prompt: suppress pi's APPEND_SYSTEM.md auto-append, project context
   * files (AGENTS.md/CLAUDE.md), and the skills catalog, so the session sees exactly its own
   * `systemPrompt` (plus pi's date/cwd footer). For delegated subagents with self-contained prompts.
   */
  isolatePrompt?: boolean;
  /**
   * Bind the registered background factories (their tools + resource sources) instead of no
   * factories. For autonomous background task runs that need a curated slice of the agent's
   * capabilities (skills, git, projects, etc.) — see `app.agent.use(f, { sessionScopes: [..., "background"] })`.
   */
  bindBackgroundFactories?: boolean;
  /**
   * Bind the registered subagent factories (their tools + resource sources) instead of no
   * factories. For delegated subagent runs that request extension tools via `delegate_to_agent`'s
   * `extensionTools` — see `app.agent.use(f, { sessionScopes: [..., "subagent"] })`. Mutually
   * exclusive with `bindBackgroundFactories` at open time; a bare session opened with neither
   * binds nothing (the usual headless side work).
   */
  bindSubagentFactories?: boolean;
  /**
   * Additional skill directories for pi's loader (`additionalSkillPaths`). Composes with
   * `isolatePrompt`: pi merges explicitly added paths even under `noSkills` and loads them with
   * `includeDefaults: false`, so an isolated session discovers exactly these directories' skills
   * — workspace, user-global, and agent-dir skills stay out. (Caveat: `noSkills` does not gate
   * extension-contributed `resources_discover` skill paths — a session that also binds factories
   * contributing skill sources, e.g. `bindBackgroundFactories`, would see those too.) The catalog
   * alone reaches the model nowhere (pi renders it into the system prompt only when a built-in
   * `read` tool is active); pair with `forceLoadSkills` to put content in front of the model.
   */
  skillPaths?: string[];
  /**
   * Skill names to force-load: binds one inline factory that injects each name's full body (from
   * the loader's catalog, so usually alongside `skillPaths`) as a hidden `skill-content` message
   * on the first agent start. Intended for single-prompt isolated runs — injection is once per
   * session with no compaction/topic-change re-evaluation, so persistent multi-turn sessions
   * must not use it (see `force-load-skills.ts`).
   */
  forceLoadSkills?: string[];
}

/**
 * Which extension factories a session binds: the background subset for autonomous task runs, the
 * subagent subset for delegated runs that requested extension tools, none for other bare side
 * work, all of them otherwise. Each factory is wrapped to receive its binding session type
 * ({@link FactorySessionContext}) so it can adapt to the session it runs in. Pure so the selection
 * (and the scope it hands each factory) is unit-testable.
 *
 * Background precedence is preserved and subagent is a distinct bare-session subset — the three
 * session types are mutually exclusive at open time:
 *   bare + bindBackgroundFactories → background subset, scope "background" (unchanged)
 *   bare + bindSubagentFactories   → subagent subset,   scope "subagent"   (new)
 *   bare (neither)                 → []                                   (unchanged)
 *   non-bare                       → all piFactories,   scope "main"       (unchanged)
 */
export const selectExtensionFactories = (
  options: Pick<OpenSessionOptions, "bindBackgroundFactories" | "bindSubagentFactories" | "bare">,
  sources: Pick<AgentSessionSources, "piFactories" | "backgroundFactories" | "subagentFactories">,
): ExtensionFactory[] => {
  // A bare session is headless side work and binds nothing by default; two curated subsets are
  // opted into explicitly. background takes precedence; subagent applies only to a bare session;
  // a non-bare session binds every factory. See the case table above.
  const bare = options.bare === true;
  const background = options.bindBackgroundFactories === true;
  const subagent = !background && bare && options.bindSubagentFactories === true;
  const factories = background
    ? sources.backgroundFactories
    : subagent
      ? sources.subagentFactories
      : bare
        ? []
        : sources.piFactories;
  const scope = background ? "background" : subagent ? "subagent" : "main";
  return factories.map((factory) => (pi) => factory(pi, { scope }));
};

/**
 * Loader options that strip everything pi would otherwise graft onto a custom system prompt.
 * Extracted so the suppression set is unit-testable without constructing a real loader.
 */
export const isolatedLoaderOptions = () => ({
  appendSystemPromptOverride: () => [],
  noContextFiles: true,
  noSkills: true,
});

/**
 * A session-private settings manager: the effective settings with pi's turn auto-retry off. It is
 * built from the shared manager's settings in memory and never saved, so nothing is read from or
 * written to disk, and it keeps the project-trust state the resource loader reads. The changed
 * settings are passed to `inMemory` itself: an override applied afterwards would not survive the
 * reload the loader runs before a session is created.
 */
export const settingsWithoutAutoRetry = (shared: SettingsManager): SettingsManager => {
  const settings = shared.getSettings();
  return SettingsManager.inMemory(
    { ...settings, retry: { ...settings.retry, enabled: false } },
    { projectTrusted: shared.isProjectTrusted() },
  );
};

export class AgentManager {
  readonly modelRuntime: ModelRuntime;
  readonly modelRegistry: ModelRegistry;
  readonly settingsManager: SettingsManager;
  readonly tiers: ModelTiers;
  readonly classifierJobs: ClassifierJobs;

  private readonly workspace: Workspace;
  private readonly sources: AgentSessionSources;
  private readonly log: Logger;
  private readonly timezone: string | undefined;

  // Number of forkAndContinue runs in flight. A non-bare fork binds every pi factory, so any
  // before_agent_start work would otherwise also fire inside the memory/context post-processing
  // forks; extensions consult isForking() to scope such work to genuine top-level turns.
  private forkDepth = 0;

  private constructor(
    workspace: Workspace,
    config: Config,
    sources: AgentSessionSources,
    log: Logger,
    modelRuntime: ModelRuntime,
    modelRegistry: ModelRegistry,
    settingsManager: SettingsManager,
  ) {
    this.workspace = workspace;
    this.sources = sources;
    this.log = log;
    this.timezone = config.scheduler.timezone;
    this.modelRuntime = modelRuntime;
    this.modelRegistry = modelRegistry;
    this.settingsManager = settingsManager;
    this.tiers = new ModelTiers(config.agent, modelRegistry, settingsManager, log);
    this.classifierJobs = new ClassifierJobs(config.classification, modelRegistry, this.tiers);
  }

  // ModelRuntime.create is async (it composes providers and restores the models cache), so the
  // manager is built through an async factory rather than a plain constructor.
  static async create(
    workspace: Workspace,
    config: Config,
    sources: AgentSessionSources,
    log: Logger,
  ): Promise<AgentManager> {
    // Credentials are machine-level: prefer a workspace-local auth.json when it has
    // actual content, otherwise share the user's existing pi login (~/.pi/agent/auth.json).
    const localAuth = join(workspace.piDir, "auth.json");
    const hasLocalAuth = existsSync(localAuth) && statSync(localAuth).size > 2;

    const modelRuntime = await ModelRuntime.create({
      ...(hasLocalAuth ? { authPath: localAuth } : {}),
      modelsPath: join(workspace.piDir, "models.json"),
    });
    const modelRegistry = new ModelRegistry(modelRuntime);
    const settingsManager = SettingsManager.create(workspace.root, workspace.piDir);

    return new AgentManager(
      workspace,
      config,
      sources,
      log,
      modelRuntime,
      modelRegistry,
      settingsManager,
    );
  }

  async apiKeyFor(provider: string): Promise<string | undefined> {
    return (await this.modelRegistry.getApiKeyForProvider(provider)) ?? undefined;
  }

  /**
   * Open the main conversational session, with all registered extensions bound.
   *
   * The coordinator owns the single-active invariant and the daily-trunk lifecycle through this
   * `open` (today's trunk is one `AgentSession` reopened from its session file); pi's
   * `AgentSessionRuntime` replacement API (newSession/switchSession/fork) remains unused. Conversational
   * state lives on the pi session file as native tree entries — there is no session registry (see
   * [ADR-014](../../docs/architecture/ADR-014-session-source-of-truth.md)).
   */
  async open(options: OpenSessionOptions = {}): Promise<AgentSession> {
    const workspace = this.workspace;

    this.log.debug(
      {
        mode:
          options.inMemory === true
            ? "inMemory"
            : options.forkFromFile != null
              ? "forkFrom"
              : options.sessionFile != null
                ? "open"
                : "create",
        tier: options.tier,
        model: options.model,
        bare: options.bare === true,
        ...(options.autoRetry === false ? { autoRetry: false } : {}),
      },
      "opening session",
    );

    // One settings manager for every place this session reads its settings. A fork that must make
    // one request per prompt is seated on a private copy with pi's turn auto-retry off.
    const settingsManager =
      options.autoRetry === false
        ? settingsWithoutAutoRetry(this.settingsManager)
        : this.settingsManager;

    const bare = options.bare === true;
    // The main base prompt (identity + hygiene + workspace root) is core-owned: it replaces pi's
    // coding-agent base for any non-bare session that does not bring its own system prompt. SOUL/USER
    // are layered on top by the context extension via provideContext (a before_agent_start append).
    // A configured-zone date header gives the main session the same tz-aware dating the background
    // executor builds into its prompt.
    const dateHeader = `${localIsoDate(new Date(), this.timezone)}${
      this.timezone != null ? ` (${this.timezone})` : ""
    }`;
    const systemPromptOverride =
      options.systemPrompt ??
      (!bare ? buildMainSystemPrompt({ workspaceRoot: workspace.root, dateHeader }) : undefined);

    const piBuiltins = selectPiBuiltinExtensions(options, {
      piDir: workspace.piDir,
      log: this.log,
    });

    const extensionFactories = [
      // Pi's SDK-exported built-ins (`codemode`, `tool-search`, `mcp`) load as `builtin: true`
      // extensions ahead of Tachikoma's inline factories so `builtin:mcp`'s `before_agent_start`
      // populates `<mcp_servers>` before `provideContext` renders the system prompt.
      ...piBuiltins,
      ...selectExtensionFactories({ ...options, bare }, this.sources),
      // The force-load injection binds even for bare sessions — it is the run's grounding, not a
      // capability slice, so it rides alongside whatever the selection resolved (never replaces).
      ...(options.forceLoadSkills != null && options.forceLoadSkills.length > 0
        ? [forceLoadSkillsFactory({ names: options.forceLoadSkills, log: this.log })]
        : []),
    ];

    const loader = new DefaultResourceLoader({
      cwd: workspace.root,
      agentDir: workspace.piDir,
      settingsManager,
      extensionFactories,
      ...(systemPromptOverride != null ? { systemPromptOverride: () => systemPromptOverride } : {}),
      ...(options.isolatePrompt === true ? isolatedLoaderOptions() : {}),
      ...(options.skillPaths != null && options.skillPaths.length > 0
        ? { additionalSkillPaths: options.skillPaths }
        : {}),
    });
    await loader.reload();

    const tools = resolveSessionTools(options, settingsManager.getSettings().defaultTools);

    const sessionManager =
      options.inMemory === true
        ? SessionManager.inMemory(workspace.root)
        : options.forkFromFile != null
          ? SessionManager.forkFrom(options.forkFromFile, workspace.root, workspace.sessionsDir)
          : options.sessionFile != null
            ? SessionManager.open(options.sessionFile, workspace.sessionsDir)
            : SessionManager.create(workspace.root, workspace.sessionsDir);

    // An explicit model reference pins the model directly; otherwise a configured
    // role pins the model (and optional thinking suffix). An unset chain omits both
    // so pi's full resolution applies — session restore first, then settings
    // defaults, then the first credentialed model.
    const tier = options.tier ?? "main";
    const configured =
      options.model != null
        ? this.tiers.resolveRef(options.model)
        : this.tiers.configuredRef(tier) != null
          ? this.tiers.resolve(tier)
          : null;

    const { session, modelFallbackMessage } = await createAgentSession({
      cwd: workspace.root,
      agentDir: workspace.piDir,
      ...(configured != null ? { model: configured.model } : {}),
      ...(configured?.thinkingLevel != null ? { thinkingLevel: configured.thinkingLevel } : {}),
      ...(tools != null ? { tools } : {}),
      ...(options.customTools != null ? { customTools: options.customTools } : {}),
      resourceLoader: loader,
      sessionManager,
      settingsManager,
      modelRuntime: this.modelRuntime,
    });

    if (modelFallbackMessage != null) {
      this.log.warn({ modelFallbackMessage }, "model fallback on session open");
    }

    // Fire bindExtensions so pi emits session_start (connecting configured MCP servers) and
    // resources_discover (letting the skills extension contribute workspace skills/). Leave
    // uiContext unset so ctx.hasUI() stays false in headless/Telegram sessions, while routing
    // extension runtime errors to Tachikoma's logger; `builtin:mcp`'s notifications reach the
    // same logger through the wrapper `selectPiBuiltinExtensions` puts on its factory.
    await session.bindExtensions({
      onError: (error) => {
        this.log.warn(
          { extensionPath: error.extensionPath, event: error.event, err: error.error },
          "pi extension error",
        );
      },
    });

    return session;
  }

  /**
   * Fork the conversation in `sourceSessionFile` into a fresh session and continue it headlessly:
   * the same assistant (composed persona + full history live) is handed `prompt` as a single
   * follow-up user turn, run to completion, and disposed. The source transcript is never mutated.
   *
   * `tools` is an optional hard allowlist. We stay non-bare so the persona and history survive, but
   * a `tools` allowlist still restricts the fork to exactly those built-in tool names (the SDK's
   * `tools` option is independent of the system prompt and also filters out extension tools) — so a
   * memory-extraction fork keeps the assistant but can only touch files, never messaging/task tools.
   */
  async forkAndContinue(
    sourceSessionFile: string,
    prompt: string,
    tier: ModelTier,
    tools?: string[],
  ): Promise<void> {
    // Mark the fork in flight before open() so isForking() stays true for the whole run —
    // including the before_agent_start handlers fired during session.prompt — and the finally
    // releases the counter even if open() throws.
    this.forkDepth += 1;

    const startedAt = Date.now();

    this.log.debug({ sourceSessionFile, tier, tools }, "fork-and-continue starting");

    try {
      const session = await this.open({
        forkFromFile: sourceSessionFile,
        tier,
        ...(tools != null ? { tools } : {}),
      });

      try {
        await session.prompt(prompt);
      } catch (error) {
        this.log.error(
          { err: error instanceof Error ? error.message : String(error), sourceSessionFile },
          "fork-and-continue prompt failed",
        );

        throw error;
      } finally {
        await disposeSessionQuietly(
          session,
          this.log,
          "failed to dispose fork-and-continue session",
          { sourceSessionFile },
        );
      }

      this.log.debug(
        { sourceSessionFile, tier, durationMs: Date.now() - startedAt },
        "fork-and-continue finished",
      );
    } finally {
      this.forkDepth -= 1;
    }
  }

  /** Whether any forkAndContinue run is currently in flight (see `forkDepth`). */
  isForking(): boolean {
    return this.forkDepth > 0;
  }

  /**
   * Load `sourceSessionFile` into a SEPARATE `SessionManager` — never a live session's manager — so
   * that pi's in-place `createBranchedSession` rewrite cannot mutate a session the caller still holds.
   * Centralizes the one rule that keeps branch-file creation non-destructive (see {@link branchFile}).
   */
  private loadDetachedSession(sourceSessionFile: string): SessionManager {
    return SessionManager.open(sourceSessionFile, this.workspace.sessionsDir);
  }

  /**
   * Write a throwaway session file holding only the root→`leafId` path of `sourceSessionFile`, and
   * return its path (undefined if the source is not persisting). The source transcript is never
   * mutated.
   *
   * FOOTGUN: pi's `SessionManager.createBranchedSession` is destructive IN PLACE — it repoints the
   * manager it runs on at the new branch file and rebuilds that manager's entry index from only the
   * branch path. Running it on a *live* session's manager therefore silently turns that session into
   * the branch: every other branch becomes unreachable (the next `createBranchedSession` throws
   * "Entry not found") and later appends — including idempotency markers — land in the wrong file.
   * We always run it on a manager loaded fresh from disk. See `docs/reference/pi-sdk-notes.md`.
   */
  branchFile(sourceSessionFile: string, leafId: string): string | undefined {
    return this.loadDetachedSession(sourceSessionFile).createBranchedSession(leafId);
  }

  /**
   * Fork the current branch of `sourceSessionFile` into a throwaway headless session for
   * non-invasive classification (topic-shift detection). We open the source file in a SEPARATE
   * `SessionManager` and `createBranchedSession(leafId)` a fresh file containing only the
   * root→leaf path — the source transcript is never mutated (R6). The forked session is opened
   * bare (no extensions — so the boundary extension does not recursively load in the shadow) with
   * no tools and the live system prompt, then deleted on dispose.
   *
   * Reuses the existing `open()` machinery rather than pi's lower-level
   * `createAgentSessionServices`/`FromServices` two-call path (see design S2): `open` already
   * composes the loader, model tier, and tool allowlist we need, and `bare` + `tools: []` give an
   * extension-free, tool-free headless session equivalent to `noTools: "all"`.
   */
  async shadowFork(
    sourceSessionFile: string,
    options: ShadowForkOptions = {},
  ): Promise<ShadowFork> {
    const source = this.loadDetachedSession(sourceSessionFile);
    const leafId = source.getLeafId();
    if (leafId == null) throw new Error("cannot shadow-fork a session with no entries");

    const forkedFile = source.createBranchedSession(leafId);
    if (forkedFile == null) throw new Error("shadow fork did not persist a branched session file");

    const tier = options.tier ?? "classifier";

    const session = await this.open({
      sessionFile: forkedFile,
      bare: true,
      tier,
      tools: [],
      ...(options.systemPrompt != null ? { systemPrompt: options.systemPrompt } : {}),
      // Only an option that changes the default is passed on, so a fork that asks for nothing opens
      // on the defaults.
      ...(options.model != null ? { model: options.model } : {}),
      ...(options.autoRetry === false ? { autoRetry: false } : {}),
    });

    this.log.debug({ sourceSessionFile, forkedFile, tier }, "shadow fork created");

    /** One agent turn; a turn pi rejects is logged and rethrown. */
    const runTurn = async (text: string): Promise<void> => {
      try {
        await session.prompt(text);
      } catch (error) {
        this.log.warn(
          { err: error instanceof Error ? error.message : String(error), forkedFile },
          "shadow fork prompt failed",
        );

        throw error;
      }
    };

    return {
      prompt: async (text) => {
        await runTurn(text);

        return lastAssistantText(session.messages);
      },
      ask: async (text) => {
        await runTurn(text);

        // pi ends a failed turn with an error stop reason instead of throwing, so how the turn
        // ended is read here, where the session is still in reach.
        const message = lastAssistantMessage(session.messages);
        if (message == null) throw new Error("shadow fork turn ended without an assistant message");
        if (message.stopReason !== "stop") {
          const reason = `shadow fork turn ended with stopReason "${message.stopReason}"`;

          throw new Error(
            message.errorMessage == null ? reason : `${reason}: ${message.errorMessage}`,
          );
        }

        return lastAssistantText(session.messages);
      },
      dispose: async () => {
        // The temporary fork file must go whether or not shutdown handlers throw: disposeSession
        // itself always calls session.dispose(), so only the file removal needs the guard.
        try {
          await disposeSession(session);
        } finally {
          await rm(forkedFile, { force: true });
        }
      },
    };
  }
}
