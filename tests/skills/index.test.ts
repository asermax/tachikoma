import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";

import {
  type ChatJobEntry,
  type ClassificationJob,
  type JobShapes,
  runClassificationJob,
} from "../../src/agent/classifier-jobs.ts";
import type {
  AgentExtensionFactory,
  AppContext,
  SessionScope,
  UseFactoryOptions,
} from "../../src/extensions/api.ts";
import skills from "../../src/extensions/skills/index.ts";
import { SKILLS_USAGE } from "../../src/extensions/skills/usage.ts";
import { builtinSkillsDir } from "../../src/util/builtin-skills.ts";

/** The classifier role's own chat entry: the skill-selection job's whole list when none is written. */
const roleEntry: ChatJobEntry = {
  kind: "chat",
  source: "role",
  ref: "zai/glm-5.4:low",
  model: { provider: "zai", id: "glm-5.4" } as unknown as Model<Api>,
  thinkingLevel: "low",
};

/** The n-th call a mock received, as the case reads it; the case fails when there is no such call. */
const callAt = <Call>(mock: { mock: { calls: unknown[][] } }, call = 0): Call => {
  const args = mock.mock.calls[call];
  if (args == null)
    throw new Error(`expected a call ${call + 1}; the mock has ${mock.mock.calls.length}`);
  return args as Call;
};

// The two bundled guides, read once for the guide-content tests below (disjoint files —
// read concurrently).
const [skillGuide, workflowGuide] = await Promise.all([
  readFile(join(builtinSkillsDir, "skill-authoring", "SKILL.md"), "utf8"),
  readFile(join(builtinSkillsDir, "workflow-authoring", "SKILL.md"), "utf8"),
]);

const setup = async (
  config: { enabled: boolean; proactiveLoading?: boolean } = {
    enabled: true,
    proactiveLoading: true,
  },
  scope: SessionScope = "main",
): Promise<{
  workspaceDir: string;
  workspaceSkillsDir: string;
  on: ReturnType<typeof vi.fn>;
  registerTool: ReturnType<typeof vi.fn>;
  useOptions: UseFactoryOptions | undefined;
  status: ReturnType<typeof vi.fn>;
  classify: ReturnType<typeof vi.fn>;
  /** The fake side runner's `runJob`: the skill-selection job, over the classifier role's entry. */
  runJob: ReturnType<typeof vi.fn>;
  log: {
    info: ReturnType<typeof vi.fn>;
    warn: ReturnType<typeof vi.fn>;
    debug: ReturnType<typeof vi.fn>;
  };
  runBootstrap: (name: string) => Promise<void>;
  fireSkillSuggestion: (
    skills: { name: string; description: string; filePath: string }[],
  ) => Promise<void>;
}> => {
  const workspaceDir = await mkdtemp(join(tmpdir(), "tachi-skills-ext-"));
  // An extension may register several factories (the skills extension registers its tool factory
  // and a usage-context factory). Capture and invoke them all against a shared pi mock so the
  // aggregated `on`/`registerTool` reflect every factory.
  const factories: { factory: AgentExtensionFactory; options?: UseFactoryOptions }[] = [];
  const bootstrapHooks = new Map<string, () => void | Promise<void>>();

  const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
  const status = vi.fn();
  const classify = vi.fn().mockResolvedValue({ skills: [] });
  // The skill-selection job's fake runner is the real fallback runner over the classifier role's
  // own entry, on the extension's logger: a turn runs the chat shape, so `classify` is what answers.
  const runJob = vi.fn().mockImplementation(
    <T>(
      job: ClassificationJob,
      shapes: JobShapes<T>,
      options: { signal?: AbortSignal } = {},
    ): Promise<T> =>
      runClassificationJob(job, [roleEntry], shapes, {
        log: { debug: log.debug, warn: log.warn },
        signal: options.signal,
      }),
  );

  const app = {
    extensionConfig: config,
    log,
    status,
    workspace: { resolve: (...segments: string[]) => join(workspaceDir, ...segments) },
    bootstrap: vi.fn((name: string, hook: () => void | Promise<void>) => {
      bootstrapHooks.set(name, hook);
    }),
    agent: {
      use: (factory: AgentExtensionFactory, options?: UseFactoryOptions) => {
        factories.push({ factory, options });
      },
      side: { classify, choose: vi.fn(), runJob },
      isForking: () => false,
    },
    events: { on: vi.fn(() => () => {}) },
  } as unknown as AppContext<{ enabled: boolean; proactiveLoading?: boolean }>;

  skills.setup(app);

  const on = vi.fn();
  const registerTool = vi.fn();
  for (const { factory } of factories) {
    await factory(
      {
        on,
        registerTool,
        registerCommand: vi.fn(),
        sendUserMessage: vi.fn(),
      } as unknown as ExtensionAPI,
      { scope },
    );
  }

  const fireSkillSuggestion = async (
    skillCatalog: { name: string; description: string; filePath: string }[],
  ): Promise<void> => {
    // Fire every before_agent_start handler (the proactive-suggestion handler plus the usage-context
    // handler), so tests observe the union of their effects.
    const handlers = on.mock.calls
      .filter(([event]) => event === "before_agent_start")
      .map(
        ([, handler]) =>
          handler as (
            event: {
              messageType: "user";
              prompt: string;
              systemPromptOptions: { skills: unknown[] };
            },
            ctx: {
              sessionManager: { getEntries: () => unknown[]; getLeafId: () => string | null };
            },
          ) => Promise<unknown>,
      );
    for (const handler of handlers) {
      await handler(
        {
          messageType: "user",
          prompt: "do a thing",
          systemPromptOptions: { skills: skillCatalog },
        },
        { sessionManager: { getEntries: () => [], getLeafId: () => null } },
      );
    }
  };

  return {
    workspaceDir,
    workspaceSkillsDir: join(workspaceDir, "skills"),
    on,
    registerTool,
    // The first registered factory is the tool factory (resources_discover / delegation); its scope
    // is what the background-opt-in assertion checks.
    useOptions: factories[0]?.options,
    status,
    classify,
    runJob,
    log,
    runBootstrap: async (name: string) => {
      await bootstrapHooks.get(name)?.();
    },
    fireSkillSuggestion,
  };
};

describe("skills extension", () => {
  it("contributes the workspace and built-in skills directories as skill sources", async () => {
    const { workspaceSkillsDir, on } = await setup();

    const handler = on.mock.calls.find(([event]) => event === "resources_discover")?.[1];

    expect(handler).toBeDefined();
    expect(handler()).toEqual({ skillPaths: [workspaceSkillsDir, builtinSkillsDir] });
  });

  it("resolves the built-in directory to the repo's shipped authoring skills", () => {
    expect(existsSync(join(builtinSkillsDir, "skill-authoring", "SKILL.md"))).toBe(true);
    expect(existsSync(join(builtinSkillsDir, "workflow-authoring", "SKILL.md"))).toBe(true);
  });

  it("carries testing expectations for bundled executables in the authoring guides", () => {
    // The skill guide: bundled executable logic ships tests — written when the executable is
    // created, changed together with it, colocated, deterministic, standard-runner-runnable,
    // and pointed to from SKILL.md's Key Paths table.
    expect(skillGuide).toContain("## Testing Bundled Executables");
    expect(skillGuide).toContain("Write tests when the executable is created");
    expect(skillGuide).toContain("land in the same change");
    expect(skillGuide).toContain("deterministic and offline");
    expect(skillGuide).toContain("standard runner");
    expect(skillGuide).toContain("`Tests` row in the Key Paths table");
    // The workflow guide: step scripts that compute, parse, or decide get tests too, wired
    // into the step's Validation criteria and changed with their docs.
    expect(workflowGuide).toContain("### Testing Step Scripts");
    expect(workflowGuide).toContain("compute, parse, or decide");
    expect(workflowGuide).toContain("Validation criteria");
    expect(workflowGuide).toContain("same change");
  });

  it("carries content-placement and genericity rules in the authoring guides", () => {
    // The skill guide: information lives in exactly one place (shared → reference, consumers
    // point at it) and conditionally-needed content sits in a reference, not the loaded body.
    expect(skillGuide).toContain("### Content Placement");
    expect(skillGuide).toContain("Single source");
    expect(skillGuide).toContain("Conditional content");
    expect(skillGuide).toContain("drift apart when the information changes");
    // Authored content is generic — rules stated as rules, no conversation-specific incidents.
    expect(skillGuide).toContain("### Keep It Generic");
    expect(skillGuide).toContain("not an incident log");
    // The workflow guide: the same single-source rule across steps/SKILL.md/references, the
    // conditional-content rule for step instructions, and skill-level references in the tree.
    expect(workflowGuide).toContain("### Single Source for Shared Information");
    expect(workflowGuide).toContain("in exactly one place across the skill");
    expect(workflowGuide).toContain("belongs in that step's `references/`");
    expect(workflowGuide).toContain("not in the `instructions.md` every run of the step loads");
    expect(workflowGuide).toContain("### Keep Content Generic");
    expect(workflowGuide).toContain("skill-level reference docs");
  });

  it("registers delegate_to_agent with the built-in general-purpose agent even with no skill agents", async () => {
    const { registerTool } = await setup();

    const delegate = registerTool.mock.calls
      .map(([definition]) => definition as { name: string; description: string })
      .find((definition) => definition.name === "delegate_to_agent");

    expect(delegate).toBeDefined();
    expect(delegate?.description).toContain("general-purpose:");
  });

  it("opts its factory into background task runs so background tasks get skills and delegation", async () => {
    const { useOptions } = await setup();

    expect(useOptions?.sessionScopes).toContain("background");
  });

  it("creates the workspace skills directory on bootstrap", async () => {
    const { workspaceSkillsDir, runBootstrap } = await setup();

    expect(existsSync(workspaceSkillsDir)).toBe(false);

    await runBootstrap("ensure-skills-dir");

    expect(existsSync(workspaceSkillsDir)).toBe(true);

    await rm(workspaceSkillsDir, { recursive: true, force: true });
  });

  it("runs the proactive classifier when proactiveLoading is on", async () => {
    const { classify, fireSkillSuggestion } = await setup({
      enabled: true,
      proactiveLoading: true,
    });

    await fireSkillSuggestion([
      { name: "pdf-tools", description: "Work with PDFs", filePath: "/skills/pdf-tools/SKILL.md" },
    ]);

    // The suggestion handler runs classify when candidates exist; the usage-context handler does not.
    expect(classify).toHaveBeenCalledTimes(1);
  });

  it("surfaces the skill-suggestion status for a main session", async () => {
    const { status, fireSkillSuggestion } = await setup(
      { enabled: true, proactiveLoading: true },
      "main",
    );

    await fireSkillSuggestion([
      { name: "pdf-tools", description: "Work with PDFs", filePath: "/skills/pdf-tools/SKILL.md" },
    ]);

    expect(status).toHaveBeenCalledWith("Checking for relevant skills…");
  });

  it("a background session runs the job and shows no status line", async () => {
    const { status, classify, runJob, fireSkillSuggestion } = await setup(
      { enabled: true, proactiveLoading: true },
      "background",
    );

    await fireSkillSuggestion([
      { name: "pdf-tools", description: "Work with PDFs", filePath: "/skills/pdf-tools/SKILL.md" },
    ]);

    // The job is process-wide configuration: a background task run walks the same model list as a
    // main session, so its turns keep skill injection.
    expect(runJob).toHaveBeenCalledTimes(1);
    expect(callAt<[job: ClassificationJob]>(runJob)[0]).toBe("skillSelection");
    expect(classify).toHaveBeenCalledTimes(1);

    // A background task session has no user-facing surface, so the status must not surface (no
    // stray lead-in).
    expect(status).not.toHaveBeenCalled();
  });

  it("runs no proactive classifier when proactiveLoading is off", async () => {
    const { classify, runJob, fireSkillSuggestion } = await setup({
      enabled: true,
      proactiveLoading: false,
    });

    await fireSkillSuggestion([
      { name: "pdf-tools", description: "Work with PDFs", filePath: "/skills/pdf-tools/SKILL.md" },
    ]);

    // The usage-context handler still fires, but it never calls classify — only the suggestion
    // handler does, and it is not registered when proactiveLoading is off. No job runs either.
    expect(runJob).not.toHaveBeenCalled();
    expect(classify).not.toHaveBeenCalled();
  });

  it("exposes skill-following guidance that treats injected skills as authoritative", () => {
    // Authority framing moved here from the core base prompt; the catalog habit is retained too.
    expect(SKILLS_USAGE).toContain("authoritative");
    expect(SKILLS_USAGE).toContain("workflow");
    expect(SKILLS_USAGE).toContain("no /skill load is needed");
  });

  it("defaults proactiveLoading to true in the config schema", () => {
    const schema = skills.configSchema as {
      properties: { proactiveLoading: { default: boolean } };
    };

    expect(schema.properties.proactiveLoading.default).toBe(true);
  });

  it("does nothing but log when disabled by configuration", async () => {
    const { on, registerTool, useOptions, log } = await setup({ enabled: false });

    expect(log.debug).toHaveBeenCalledWith("skills disabled by configuration");
    expect(on).not.toHaveBeenCalled();
    expect(registerTool).not.toHaveBeenCalled();
    expect(useOptions).toBeUndefined();
  });
});
