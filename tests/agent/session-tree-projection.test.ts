import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Api, AssistantMessage, Model, UserMessage } from "@earendil-works/pi-ai";
import {
  contentText,
  createAssistantMessageEventStream,
  getCurrentSystemMessage,
  getCurrentTools,
} from "@earendil-works/pi-ai";
import type { AgentSession, FileEntry, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  buildSessionProjection,
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  parseSessionEntries,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { renderBranchTranscript } from "../../src/agent/branch-collapse.ts";
import type { AgentManager } from "../../src/agent/manager.ts";
import { appendInContextEntry, getLeafId, reseatLeaf } from "../../src/agent/session-tree.ts";
import type { SideRunner } from "../../src/agent/side-run.ts";
import { provideContext } from "../../src/agent/system-prompt-section.ts";
import { type AppDatabase, createDatabase, runMigrations } from "../../src/db/index.ts";
import { KeyValueState } from "../../src/db/state.ts";
import { collapseCurrentTopic } from "../../src/extensions/boundary/collapse.ts";
import {
  markReversed,
  openOrCreateTrunk,
  readBoomerangState,
  TRUNK_HANDOFF,
  TrunkState,
  writeBoomerangState,
} from "../../src/sessions/trunk.ts";

import { fakeLogger } from "../git/helpers.ts";

/**
 * The session-tree seam against pi's real session machinery.
 *
 * pi builds each request from the session file's leaf path, tools and prompt sections included, but
 * decides what to declare by diffing against the agent's in-memory transcript. These cases run a real
 * `AgentSession` through the production leaf moves (the topic collapse, the same-day reopen, a
 * rollback-style rewind) and read what a provider would have received.
 *
 * The trunk's summary chain descends from the session's system message, so every path the trunk
 * continues from carries the day's declaration (its prompt sections and tool declarations). The seam's
 * re-sync after a leaf move keeps the in-memory transcript on that path.
 *
 * No model is called and nothing touches the network: the session's stream function is replaced with
 * a recorder, and the credential on disk only satisfies `prompt()`'s auth preflight.
 */

const TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"];
const LATE_TOOL = "late_tool";
/** A model from pi's built-in catalog. The version is pinned, so the entry is stable. */
const MODEL = { provider: "anthropic", id: "claude-sonnet-5-5" } as const;
const DAY = "2026-11-27";
/**
 * How the request gets its system prompt. Tachikoma's main session forces one through
 * `before_agent_start`, which renders the prompt sections into text; the plain shape leaves the
 * path's own system message in place, so its sections can be compared directly.
 */
const SHAPES = ["forced-prompt", "plain"] as const;
type Shape = (typeof SHAPES)[number];

/**
 * A tool that every session registers inactive and a test switches on between two turns: the way an
 * extension adds a tool while a topic runs.
 */
const lateTool: ToolDefinition = {
  name: LATE_TOOL,
  label: "Late",
  description: "A tool switched on while a topic runs.",
  defaultActive: false,
  parameters: Type.Object({}, { additionalProperties: false }),
  async execute() {
    return { content: [{ type: "text", text: "late" }], details: undefined };
  },
};

/** What a provider would have received, read the way pi reads a request. */
interface RequestContext {
  /** How many tools the request declares. */
  tools: number;
  /** Their names, for the cases that look for one tool. */
  toolNames: string[];
  sections: string[];
  /** The user turns, as text, in request order. */
  userTexts: string[];
}

interface Trunk {
  session: AgentSession;
  file: () => string;
  /** The entry the leaf sits on. */
  tip: () => string;
  /** Send one user message and return the request it produced. */
  ask: (text: string) => Promise<RequestContext>;
  /** The production topic shift: collapse the live branch, then inject a related-branch pointer. */
  shift: (branchId: string) => Promise<string>;
  dispose: () => void;
}

interface LeafReplay {
  systemMessages: number;
  tools: number;
}

let runtimeDir: string;
let agentDir: string;
let modelRuntime: ModelRuntime;
let model: Model<Api>;
let workDir: string;
let db: AppDatabase;
let trunkState: TrunkState;
const openSessions: AgentSession[] = [];

const log = fakeLogger();

const completer = (): Pick<SideRunner, "complete"> =>
  ({
    complete: vi.fn().mockResolvedValue("A summary of the abandoned branch."),
  }) as unknown as Pick<SideRunner, "complete">;

const reply = (answeringModel: Model<Api>): AssistantMessage => ({
  role: "assistant",
  content: [{ type: "text", text: "Done." }],
  api: answeringModel.api,
  provider: answeringModel.provider,
  model: answeringModel.id,
  usage: {
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: "stop",
  timestamp: Date.now(),
});

/** Stand in for the provider: record the request's declarations, answer with one text block. */
const recordingStream =
  (requests: RequestContext[]): AgentSession["agent"]["streamFunction"] =>
  (streamModel, context) => {
    const system = getCurrentSystemMessage(context.messages);
    const toolNames = getCurrentTools(context.messages).map((tool) => tool.name);
    requests.push({
      tools: toolNames.length,
      toolNames,
      sections: Object.keys(system?.sections ?? {}).sort(),
      userTexts: context.messages
        .filter((message): message is UserMessage => message.role === "user")
        .map((message) => contentText(message.content)),
    });

    const message = reply(streamModel);
    const stream = createAssistantMessageEventStream();
    stream.push({ type: "start", partial: message });
    stream.push({ type: "done", reason: "stop", message });
    return stream;
  };

const openSession =
  (requests: RequestContext[], shape: Shape): AgentManager["open"] =>
  async (options) => {
    const sessionFile = options?.sessionFile;
    const loader = new DefaultResourceLoader({
      cwd: workDir,
      agentDir,
      ...(shape === "forced-prompt"
        ? { extensionFactories: [provideContext("[tachikoma context]")] }
        : {}),
      noExtensions: true,
      noSkills: true,
      noContextFiles: true,
      noPromptTemplates: true,
      noThemes: true,
      systemPromptOverride: () => "You are a test assistant.",
    });
    await loader.reload();

    const { session } = await createAgentSession({
      cwd: workDir,
      agentDir,
      model,
      // Opened without a `tools` allowlist, as production does: an allowlist would filter the late
      // tool out. The active set is named after open instead.
      customTools: [lateTool],
      resourceLoader: loader,
      sessionManager:
        sessionFile == null
          ? SessionManager.create(workDir, workDir)
          : SessionManager.open(sessionFile, workDir),
      settingsManager: SettingsManager.inMemory(),
      modelRuntime,
    });
    await session.bindExtensions({});
    session.setActiveToolsByName(TOOLS);
    session.agent.streamFunction = recordingStream(requests);
    openSessions.push(session);
    return session;
  };

/** The production topic collapse: summarize the live branch onto its base and record the new base. */
const collapseLiveBranch = async (session: AgentSession, branchId: string): Promise<string> => {
  const collapsed = await collapseCurrentTopic(
    { side: completer(), log },
    {
      session,
      currentBaseId: readBoomerangState(session)?.currentTopicBaseId ?? null,
      branchId,
    },
  );
  if (collapsed == null) throw new Error("the topic collapse failed");
  return collapsed.newBaseId;
};

/**
 * pi's collapse on its own, the seam bypassed: a summary at `base`, the leaf moved onto it and no
 * re-sync.
 */
const rawCollapse = (session: AgentSession, base: string | null): string =>
  session.sessionManager.branchWithSummary(base, "A summary of the abandoned branch.", {}, true);

/** The session file, read with pi's own parser: the header followed by every entry. */
const fileEntries = async (file: string): Promise<FileEntry[]> =>
  parseSessionEntries(await readFile(file, "utf8"));

/** Open today's trunk the way the coordinator does: fresh, or reopened where its live branch left off. */
const openTrunk = async (shape: Shape): Promise<Trunk> => {
  const requests: RequestContext[] = [];

  const { session } = await openOrCreateTrunk(
    {
      agent: { open: openSession(requests, shape) },
      trunk: trunkState,
      now: () => new Date(`${DAY}T12:00:00.000Z`),
      timezone: "UTC",
    },
    DAY,
  );

  return {
    session,
    file: () => {
      const file = session.sessionFile;
      if (file == null) throw new Error("the trunk session has no file");
      return file;
    },
    tip: () => {
      const leaf = getLeafId(session);
      if (leaf == null) throw new Error("the trunk has no leaf");
      return leaf;
    },
    ask: async (text) => {
      await session.prompt(text);
      const request = requests.at(-1);
      if (request == null) throw new Error("the exchange sent no request");
      return request;
    },
    shift: async (branchId) => {
      const base = await collapseLiveBranch(session, branchId);
      appendInContextEntry(
        session,
        "tachikoma-related-branch",
        "This new branch may continue a previous one.",
      );
      return base;
    },
    dispose: () => session.dispose(),
  };
};

/** Replay pi's own projection at every leaf of a session file. */
const leafReplays = async (file: string): Promise<LeafReplay[]> => {
  const entries = (await fileEntries(file)).filter((entry) => entry.type !== "session");
  const parents = new Set(entries.map((entry) => entry.parentId));

  return entries
    .filter((entry) => !parents.has(entry.id))
    .map((leaf) => {
      const { messages } = buildSessionProjection(entries, leaf.id);
      return {
        systemMessages: messages.filter((message) => message.role === "system").length,
        tools: getCurrentTools(messages).length,
      };
    });
};

/**
 * The declarations in a session file, in file order, each as the tool names it adds. A declaration is
 * a system-message entry; pi writes one per change it has to declare.
 */
const declarationsIn = async (file: string): Promise<string[][]> => {
  const names: string[][] = [];

  for (const entry of await fileEntries(file)) {
    if (entry.type !== "message" || entry.message.role !== "system") continue;
    names.push((entry.message.toolsAdded ?? []).map((tool) => tool.name));
  }

  return names;
};

/** Entry kinds along a session file's path from root to `leafId`: a message by its role. */
const pathKinds = async (file: string, leafId: string): Promise<string[]> => {
  const entries = (await fileEntries(file)).filter((entry) => entry.type !== "session");
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const kinds: string[] = [];

  for (
    let entry = byId.get(leafId);
    entry;
    entry = entry.parentId ? byId.get(entry.parentId) : undefined
  ) {
    kinds.push(entry.type === "message" ? entry.message.role : entry.type);
  }

  return kinds.reverse();
};

const expectTranscriptOnLeaf = (session: AgentSession): void => {
  expect(session.agent.state.messages).toEqual(
    session.sessionManager.buildSessionProjection().messages,
  );
};

describe("session-tree seam against pi's request projection", () => {
  beforeAll(async () => {
    runtimeDir = await mkdtemp(join(tmpdir(), "tachi-projection-runtime-"));
    agentDir = join(runtimeDir, "agent");
    await mkdir(agentDir);
    await writeFile(
      join(agentDir, "auth.json"),
      JSON.stringify({ anthropic: { type: "api_key", key: "test" } }),
    );
    modelRuntime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"),
      modelsPath: null,
      refreshOnCreate: false,
    });
    const resolved = modelRuntime.getModel(MODEL.provider, MODEL.id);
    if (resolved == null) {
      throw new Error(`pi's built-in catalog has no ${MODEL.provider}/${MODEL.id}`);
    }
    model = resolved;
  });

  afterAll(async () => {
    await rm(runtimeDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "tachi-projection-trunk-"));
    // The `app_state` store behind the trunk pointer outlives a process, so a test's reopens share it.
    db = createDatabase(join(workDir, "test.db"));
    runMigrations(db);
    trunkState = new TrunkState(new KeyValueState(db, "trunk"));
  });

  afterEach(async () => {
    for (const session of openSessions.splice(0)) session.dispose();
    db.$client.close();
    await rm(workDir, { recursive: true, force: true });
  });

  it.each(SHAPES)(
    "carries the full tool set on every request after each of three collapses in one run (%s)",
    async (shape) => {
      const trunk = await openTrunk(shape);
      const first = await trunk.ask("topic 1");

      await trunk.shift("topic-1");
      const second = await trunk.ask("topic 2");
      await trunk.shift("topic-2");
      const third = await trunk.ask("topic 3");
      await trunk.shift("topic-3");
      const fourth = await trunk.ask("topic 4");

      for (const request of [first, second, third, fourth]) {
        expect(request.tools).toBe(TOOLS.length);
      }
      if (shape === "plain") {
        for (const request of [second, third, fourth]) {
          expect(request.sections).toEqual(first.sections);
        }
      }
    },
    20_000,
  );

  it.each(SHAPES)(
    "carries the full tool set on the first request after a same-day reopen (%s)",
    async (shape) => {
      const first = await openTrunk(shape);
      await first.ask("topic 1");
      await first.shift("topic-1");
      const afterCollapse = await first.ask("topic 2");
      await first.shift("topic-2");
      const file = first.file();
      first.dispose();

      // A restart right after a collapse.
      const second = await openTrunk(shape);
      const afterRestart = await second.ask("topic 3");
      second.dispose();

      // A restart after a turn.
      const third = await openTrunk(shape);
      const afterLaterRestart = await third.ask("topic 3, continued");
      expect(third.file()).toBe(file);

      expect(afterRestart.tools).toBe(TOOLS.length);
      expect(afterLaterRestart.tools).toBe(TOOLS.length);
      // The trunk's path carries the day's declaration, so neither reopen adds one.
      expect(await declarationsIn(file)).toHaveLength(1);
      if (shape === "plain") {
        // Same prompt sections as the first request after a collapse in a running process.
        expect(afterRestart.sections).toEqual(afterCollapse.sections);
        expect(afterLaterRestart.sections).toEqual(afterCollapse.sections);
      }
    },
    20_000,
  );

  it.each(SHAPES)(
    "resumes the live branch where it left off after a same-day reopen (%s)",
    async (shape) => {
      const first = await openTrunk(shape);
      await first.ask("topic 1");
      await first.shift("topic-1");
      await first.ask("I'll check the process tree once I'm back online.");
      const before = await first.ask("did that work");
      const file = first.file();
      const tip = first.tip();
      first.dispose();

      const reopened = await openTrunk(shape);
      // Before anything is asked, the leaf is the entry the trunk stopped on.
      expect(reopened.tip()).toBe(tip);
      const after = await reopened.ask("Back online after a restart.");

      // The whole live branch is still in context, the exchange before the restart included.
      expect(after.userTexts).toEqual([...before.userTexts, "Back online after a restart."]);
      expect(after.tools).toBe(TOOLS.length);
      expect(await declarationsIn(file)).toHaveLength(1);
    },
    20_000,
  );

  it.each(SHAPES)(
    "opens the trunk after a restart with the handoff ahead of its first turn, and keeps it across a collapse and a reopen (%s)",
    async (shape) => {
      const brief = "OPEN THREADS: one read-only check remains.";
      // What recovery records when a restart closes the previous day's trunk.
      trunkState.recordHandoff({
        day: "2026-12-09",
        restartRequestedAt: "2026-12-10T04:53:40.000Z",
        text: brief,
      });

      const trunk = await openTrunk(shape);
      // Appended before the first turn, with the agent's in-memory transcript brought onto it.
      expectTranscriptOnLeaf(trunk.session);

      const first = await trunk.ask("did that work?");
      // The first request after the restart: the system prompt, then the brief, then the turn's
      // message, and the whole tool set.
      expect(first.userTexts).toEqual([expect.stringContaining(brief), "did that work?"]);
      expect(first.userTexts[0]).toMatch(
        /^<trunk-handoff day="2026-12-09" restarted-at="2026-12-10 04:53 UTC">/,
      );
      expect(first.tools).toBe(TOOLS.length);

      // The trunk's first topic collapses beneath the brief: the brief stays, exactly once, ahead of
      // the summary.
      await trunk.shift("topic-1");
      const afterCollapse = await trunk.ask("new topic");
      expect(afterCollapse.userTexts.filter((text) => text.includes(brief))).toHaveLength(1);
      expect(afterCollapse.userTexts[0]).toContain(brief);
      expect(afterCollapse.userTexts.at(-1)).toBe("new topic");
      expect(afterCollapse.tools).toBe(TOOLS.length);

      const file = trunk.file();
      trunk.dispose();

      // A same-day reopen carries the same single entry, with the day's one declaration, and a later
      // collapse is handed only the new topic's turns — never the brief.
      const reopened = await openTrunk(shape);
      const afterReopen = await reopened.ask("after a same-day reopen");
      expect(afterReopen.userTexts.filter((text) => text.includes(brief))).toHaveLength(1);
      expect(afterReopen.tools).toBe(TOOLS.length);
      expect(
        (await fileEntries(file)).filter(
          (entry) => entry.type === "custom_message" && entry.customType === TRUNK_HANDOFF,
        ),
      ).toHaveLength(1);
      expect(await declarationsIn(file)).toHaveLength(1);
      const base = readBoomerangState(reopened.session)?.currentTopicBaseId ?? null;
      const turns = renderBranchTranscript(reopened.session, base);
      expect(turns).toContain("User: after a same-day reopen");
      expect(turns).not.toContain(brief);
    },
    20_000,
  );

  it("adds no further split to a file an earlier reopen already split", async () => {
    const first = await openTrunk("plain");
    await first.ask("topic 1");
    const base = await first.shift("topic-1");
    await first.ask("said before the first restart");
    // A reopen that always re-seats seats the leaf on the base itself, so the next turn starts a
    // second chain beside the first.
    reseatLeaf(first.session, base);
    const before = await first.ask("said before the second restart");
    const file = first.file();
    first.dispose();

    const reopened = await openTrunk("plain");
    const after = await reopened.ask("Back online after a restart.");

    // The turns the previous process could see are still in context, and the new turn extends them.
    expect(after.userTexts).toEqual([...before.userTexts, "Back online after a restart."]);
    const kinds = await pathKinds(file, reopened.tip());
    expect(kinds.filter((kind) => kind === "user" || kind === "assistant")).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    expect(after.tools).toBe(TOOLS.length);
  });

  it("hands the trunk close the whole live branch after a restart", async () => {
    const first = await openTrunk("plain");
    await first.ask("topic 1");
    await first.shift("topic-1");
    await first.ask("said before the restart");
    first.dispose();

    const reopened = await openTrunk("plain");
    await reopened.ask("said after the restart");

    // What the close's collapse hands the summarizer: the leaf path since the current base.
    const base = readBoomerangState(reopened.session)?.currentTopicBaseId ?? null;
    expect(renderBranchTranscript(reopened.session, base)).toBe(
      "User: said before the restart\n\nAssistant: Done.\n\nUser: said after the restart\n\nAssistant: Done.",
    );
  });

  it("does not continue a topic that /rollback reversed", async () => {
    const first = await openTrunk("plain");
    await first.ask("topic 1");
    const preDecisionLeaf = first.tip();
    const summary = await first.shift("topic-1");
    await first.ask("the triggering turn");
    // What /rollback leaves when it reverses the day's first shift: the leaf back on the tip before
    // the shift, the summary reversed, and no topic base below the restored branch.
    reseatLeaf(first.session, preDecisionLeaf);
    markReversed(first.session, summary);
    writeBoomerangState(first.session, {
      currentTopicBaseId: null,
      lastDecision: "shift",
      relatedBranchId: null,
      checkpointId: preDecisionLeaf,
      lastAutoDecision: null,
    });
    const before = await first.ask("the triggering turn");
    first.dispose();

    const reopened = await openTrunk("plain");
    const after = await reopened.ask("Back online after a restart.");

    expect(after.userTexts).toEqual([...before.userTexts, "Back online after a restart."]);
  });

  it("returns the leaf to the base when the file's last entry sits on a collapsed branch", async () => {
    const trunk = await openTrunk("plain");
    await trunk.ask("topic 1");
    const abandonedTip = trunk.tip();
    await trunk.shift("topic-1");
    await trunk.ask("topic 2");
    // A write lands on the collapsed topic's tip and is the last entry in the file.
    trunk.session.sessionManager.branch(abandonedTip);
    trunk.session.sessionManager.appendCustomEntry("probe-stray", {});
    trunk.dispose();

    const reopened = await openTrunk("plain");
    const request = await reopened.ask("topic 2, continued");

    // The next turn extends the live topic from its base, and nothing extends the collapsed branch.
    const entries = (await fileEntries(reopened.file())).filter(
      (entry) => entry.type !== "session",
    );
    const stray = entries.find(
      (entry) => entry.type === "custom" && entry.customType === "probe-stray",
    );
    expect(entries.filter((entry) => entry.parentId === stray?.id)).toHaveLength(0);
    expect(request.userTexts).toEqual([
      expect.stringContaining("summary of a branch"),
      "topic 2, continued",
    ]);
    expect(request.tools).toBe(TOOLS.length);
  });

  it("writes no second declaration when a rollback-style rewind lands on a path that has one", async () => {
    const first = await openTrunk("plain");
    await first.ask("topic 1");
    await first.ask("topic 1, again");
    // The tip `/rollback` rewinds to: the leaf before the exchange that triggered the decision.
    const preDecisionLeaf = first.tip();
    await first.shift("topic-1");
    await first.ask("topic 2");
    first.dispose();

    const reopened = await openTrunk("plain");
    const before = (await declarationsIn(reopened.file())).length;

    reseatLeaf(reopened.session, preDecisionLeaf);
    const request = await reopened.ask("topic 1, picked up again");

    expect((await declarationsIn(reopened.file())).length).toBe(before);
    expect(request.tools).toBe(TOOLS.length);
  });

  it("keeps the in-memory transcript equal to the file projection after each leaf move", async () => {
    const trunk = await openTrunk("plain");
    await trunk.ask("topic 1");

    await collapseLiveBranch(trunk.session, "topic-1");
    expectTranscriptOnLeaf(trunk.session);
    trunk.dispose();

    const reopened = await openTrunk("plain");
    expectTranscriptOnLeaf(reopened.session);
  });

  it("replays one system message and the full tool set at every leaf of a twice-collapsed trunk", async () => {
    const trunk = await openTrunk("plain");
    await trunk.ask("topic 1");
    await trunk.shift("topic-1");
    await trunk.ask("topic 2");
    await trunk.shift("topic-2");
    await trunk.ask("topic 3");

    const leaves = await leafReplays(trunk.file());

    // Each finished topic ends on its own leaf: the abandoned tip, then the next one.
    expect(leaves).toHaveLength(3);
    for (const leaf of leaves) {
      expect(leaf.systemMessages).toBe(1);
      expect(leaf.tools).toBe(TOOLS.length);
    }
    // One declaration serves the whole day: a collapse writes none of its own.
    expect(await declarationsIn(trunk.file())).toHaveLength(1);
  });

  it("hangs the first summary under the session's system message and keeps earlier topics' turns off the trunk", async () => {
    const trunk = await openTrunk("plain");
    await trunk.ask("topic 1");
    await trunk.shift("topic-1");
    await trunk.ask("topic 2");
    await trunk.shift("topic-2");

    const kinds = await pathKinds(trunk.file(), trunk.tip());
    // From the day's declaration on: the summaries in order, then the boomerang snapshot the shift
    // wrote and the pointer it injected. No turn of either earlier topic is on the path a new topic
    // continues from.
    expect(kinds.slice(kinds.indexOf("system"))).toEqual([
      "system",
      "branch_summary",
      "branch_summary",
      "custom",
      "custom_message",
    ]);
  });

  it("sends the full tool set after leaf moves made directly through SessionManager", async () => {
    const trunk = await openTrunk("plain");
    await trunk.ask("topic 1");

    // Both moves bypass the seam, so nothing re-syncs the in-memory transcript. The bases are the
    // ones the seam picks: the day's declaration, then the summary before.
    const systemId = trunk.session.sessionManager
      .getBranch()
      .find((entry) => entry.type === "message" && entry.message.role === "system")?.id;
    if (systemId == null) throw new Error("the trunk carries no system message");

    const firstSummary = rawCollapse(trunk.session, systemId);
    const second = await trunk.ask("topic 2");
    rawCollapse(trunk.session, firstSummary);
    const third = await trunk.ask("topic 3");

    expect(second.tools).toBe(TOOLS.length);
    expect(third.tools).toBe(TOOLS.length);
    expect(await declarationsIn(trunk.file())).toHaveLength(1);
  });

  it("still sends the full tool set from a trunk whose first summary is a parentless root", async () => {
    // A trunk written before the chain was rooted. 3.84.x collapsed its first topic onto a parentless
    // summary and re-synced, so the next request declared a copy of the system message under it.
    const first = await openTrunk("plain");
    await first.ask("topic 1");
    const { session } = first;
    const rootless = rawCollapse(session, null);
    writeBoomerangState(session, {
      currentTopicBaseId: rootless,
      lastDecision: "shift",
      relatedBranchId: null,
      checkpointId: null,
      lastAutoDecision: null,
    });
    session.refreshContext();
    await first.ask("topic 2");
    const file = first.file();
    first.dispose();

    const reopened = await openTrunk("plain");
    expect(reopened.file()).toBe(file);

    // A reopen onto the rootless base, then a collapse on the chain it started.
    const afterReopen = await reopened.ask("topic 2, continued");
    await reopened.shift("topic-2");
    const afterCollapse = await reopened.ask("topic 3");

    expect(afterReopen.tools).toBe(TOOLS.length);
    expect(afterCollapse.tools).toBe(TOOLS.length);
  });

  it("declares again, as a delta, a tool switched on inside an abandoned topic", async () => {
    const trunk = await openTrunk("plain");
    expect((await trunk.ask("topic 1")).toolNames).toEqual(TOOLS);

    trunk.session.setActiveToolsByName([...TOOLS, LATE_TOOL]);
    const switchedOn = await trunk.ask("topic 1, more");
    await trunk.shift("topic-1");
    const next = await trunk.ask("topic 2");

    expect(switchedOn.toolNames).toEqual([...TOOLS, LATE_TOOL]);
    // The next topic carries the tool again, declared by a delta that holds only it.
    expect(next.toolNames).toEqual([...TOOLS, LATE_TOOL]);
    expect(await declarationsIn(trunk.file())).toEqual([TOOLS, [LATE_TOOL], [LATE_TOOL]]);
  });
});
