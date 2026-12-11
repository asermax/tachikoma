import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";

import {
  type Api,
  type AssistantMessage,
  createAssistantMessageEventStream,
  type Model,
  type Usage,
} from "@earendil-works/pi-ai";
import type {
  AgentSession,
  ExtensionFactory,
  SessionBeforeCompactEvent,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  createAgentSession,
  DefaultResourceLoader,
  type ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { streamPrompt } from "../../src/agent/adapter.ts";
import type { AgentEvent } from "../../src/domain/agent-events.ts";
import { StreamRenderer } from "../../src/extensions/telegram/streaming.ts";
import type { Logger } from "../../src/log.ts";
import { type OfflineRuntime, offlineRuntime } from "./helpers.ts";

/**
 * An exchange's turn boundaries on pi's real session machinery.
 *
 * One prompt can hold several assistant turns: pi drains a steered message once the turn that was
 * running ends, and continues a run after `agent_end` when it retries a turn. Each turn opens behind a
 * `turn_start`, and `streamPrompt` announces every one after the exchange's first with a `turn-start`
 * event — the signal the Telegram renderer separates text segments by. The unit suites fake the
 * session and never emitted a `turn_start`, which is how a steered reply could render glued to the
 * text before it while every case was green (issue #502). Only the real loop shows the order.
 *
 * Nothing reaches a model or the network: the session's stream function is a stand-in with scripted
 * replies, the credential on disk only satisfies `prompt()`'s auth preflight, and the runtime lives in
 * a temporary directory of its own. The Telegram renderer runs over a recording API so each case can
 * state what the user would read.
 */

/** A model from pi's built-in catalog. The version is pinned, so the entry is stable. */
const MODEL = { provider: "anthropic", id: "claude-sonnet-5-5" } as const;

const log = { debug() {}, info() {}, warn() {}, error() {} } as unknown as Logger;

const USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, total: 0 },
};

type SessionSettings = NonNullable<Parameters<typeof SettingsManager.inMemory>[0]>;

/**
 * Keeps a request open after its text streamed. The loop consumes the text while the request is
 * still the running turn, so a case can steer a message into that turn before it ends.
 */
interface Hold {
  /** Resolves once the request's text is out. */
  entered: Promise<void>;
  /** The request's completion waits on this. */
  released: Promise<void>;
  enter: () => void;
  release: () => void;
}

const hold = (): Hold => {
  let enter!: () => void;
  let release!: () => void;
  return {
    entered: new Promise<void>((resolve) => {
      enter = resolve;
    }),
    released: new Promise<void>((resolve) => {
      release = resolve;
    }),
    enter: () => enter(),
    release: () => release(),
  };
};

type Reply =
  /** A completed answer; `held` keeps the request open after its text streamed. */
  | { kind: "text"; text: string; held?: Hold }
  /** Text, then a failure pi retries: `fetch failed` reads as transient. */
  | { kind: "textThenError"; text: string }
  /** A `length` stop below the model's output limit: pi omits it and retries after compacting. */
  | { kind: "truncated"; text: string }
  /** A request that dies before its first delta — the usual shape of a provider hiccup. */
  | { kind: "fails" }
  /** A call of the session's only tool, `echo`. */
  | { kind: "toolCall" };

/** The provider stand-in: one scripted reply per request, in order. */
const scriptedProvider = (replies: readonly Reply[]): AgentSession["agent"]["streamFunction"] => {
  let request = 0;

  return async (model) => {
    const reply = replies[request];
    request += 1;
    if (reply == null) throw new Error("no reply scripted for this request");

    const base: AssistantMessage = {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: USAGE,
      stopReason: "stop",
      timestamp: Date.now(),
    };
    const withText = (text: string): AssistantMessage => ({
      ...base,
      content: [{ type: "text", text }],
    });

    const stream = createAssistantMessageEventStream();
    stream.push({ type: "start", partial: base });

    if (reply.kind === "fails") {
      stream.push({
        type: "error",
        reason: "error",
        error: { ...base, stopReason: "error", errorMessage: "fetch failed" },
      });
      return stream;
    }

    if (reply.kind === "toolCall") {
      const toolCall = {
        type: "toolCall" as const,
        id: "call-1",
        name: "echo",
        arguments: { text: "x" },
      };
      const partial: AssistantMessage = { ...base, content: [toolCall] };
      stream.push({ type: "toolcall_start", contentIndex: 0, partial });
      stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial });
      stream.push({
        type: "done",
        reason: "toolUse",
        message: { ...partial, stopReason: "toolUse" },
      });
      return stream;
    }

    stream.push({ type: "text_start", contentIndex: 0, partial: base });
    let streamed = "";
    for (const piece of reply.text.match(/.{1,5}/gu) ?? []) {
      streamed += piece;
      stream.push({
        type: "text_delta",
        contentIndex: 0,
        delta: piece,
        partial: withText(streamed),
      });
    }
    stream.push({
      type: "text_end",
      contentIndex: 0,
      content: reply.text,
      partial: withText(reply.text),
    });

    if (reply.kind === "textThenError") {
      stream.push({
        type: "error",
        reason: "error",
        error: { ...withText(reply.text), stopReason: "error", errorMessage: "fetch failed" },
      });
      return stream;
    }

    const message: AssistantMessage =
      reply.kind === "truncated"
        ? { ...withText(reply.text), stopReason: "length", usage: { ...USAGE, output: 5 } }
        : withText(reply.text);

    if (reply.kind === "text" && reply.held != null) {
      // The text is out; the turn stays open until the case releases it.
      void reply.held.released.then(() => {
        stream.push({ type: "done", reason: "stop", message });
      });
      reply.held.enter();
      return stream;
    }

    stream.push({
      type: "done",
      reason: message.stopReason === "length" ? "length" : "stop",
      message,
    });
    return stream;
  };
};

const echoParameters = Type.Object({ text: Type.String() });

/** The session's one tool, so a case can put a real tool call between two texts. */
const echoTool: ToolDefinition<typeof echoParameters> = {
  name: "echo",
  label: "Echo",
  description: "Echoes its text back.",
  parameters: echoParameters,
  execute: async (_toolCallId, params) => ({
    content: [{ type: "text", text: `echo: ${params.text}` }],
    details: {},
  }),
};

/**
 * Answers pi's compaction hook with a ready-made summary, so no summary request reaches the
 * stand-in: the case is about the retry that follows the compaction, not the summary.
 */
const cannedCompaction: ExtensionFactory = (pi) => {
  pi.on("session_before_compact", (event: SessionBeforeCompactEvent) => ({
    compaction: {
      summary: "Earlier conversation.",
      firstKeptEntryId: event.preparation.firstKeptEntryId,
      tokensBefore: event.preparation.tokensBefore,
    },
  }));
};

interface SessionOptions {
  replies: readonly Reply[];
  settings?: SessionSettings;
  extensionFactories?: ExtensionFactory[];
}

let runtime: OfflineRuntime;
let model: Model<Api>;
let caseDir: string;
const openSessions: AgentSession[] = [];

/**
 * Open a session the way a main session is opened — a workspace and a pi agent dir of the case's
 * own, on in-memory settings — and install the provider stand-in before the session is used.
 */
const openSession = async (options: SessionOptions): Promise<AgentSession> => {
  const workDir = join(caseDir, "ws");
  const agentDir = join(caseDir, "agent");
  const sessionsDir = join(workDir, "sessions");
  await mkdir(agentDir, { recursive: true });
  await mkdir(sessionsDir, { recursive: true });

  // pi's turn auto-retry stays on, as it is for a main session; the backoff is 1 ms so a retried
  // request follows at once.
  const settings = SettingsManager.inMemory({ retry: { baseDelayMs: 1 }, ...options.settings });
  const loader = new DefaultResourceLoader({
    cwd: workDir,
    agentDir,
    settingsManager: settings,
    extensionFactories: options.extensionFactories ?? [],
    systemPromptOverride: () => "You are a test assistant.",
  });
  await loader.reload();

  const { session } = await createAgentSession({
    cwd: workDir,
    agentDir,
    model,
    tools: ["echo"],
    customTools: [echoTool],
    resourceLoader: loader,
    sessionManager: SessionManager.create(workDir, sessionsDir),
    settingsManager: settings,
    modelRuntime: runtime.runtime as ModelRuntime,
  });
  await session.bindExtensions({});

  session.agent.streamFunction = scriptedProvider(options.replies);
  openSessions.push(session);
  return session;
};

const collect = async (events: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> => {
  const all: AgentEvent[] = [];
  for await (const event of events) all.push(event);
  return all;
};

/**
 * Run one exchange to its end, steering a message once its first response has streamed text.
 * `held` is what keeps that response's request open (see `Hold`), so the steer lands inside the
 * running turn — pi polls for steering only after a turn ends, whatever the timing — and is
 * released once the steer is queued.
 */
const steeredExchange = async (
  session: AgentSession,
  steer: string,
  held: Hold,
): Promise<AgentEvent[]> => {
  const events: AgentEvent[] = [];
  const iterator = streamPrompt(session, "first message", log)[Symbol.asyncIterator]();

  for (let next = await iterator.next(); !next.done; next = await iterator.next()) {
    events.push(next.value);
    if (next.value.kind === "text") break;
  }

  await session.steer(steer);
  held.release();

  for (let next = await iterator.next(); !next.done; next = await iterator.next()) {
    events.push(next.value);
  }

  return events;
};

/**
 * What the Telegram channel does with an exchange's events, over an API that records each message.
 * A reduced copy of the event switch in `src/extensions/telegram/channel.ts` (`respond()`), which
 * is the source of truth; only the kinds these cases meet are here, and without the Bot scaffolding
 * its own suite needs.
 */
const render = async (events: readonly AgentEvent[]): Promise<string[]> => {
  const texts: string[] = [];
  const api = {
    sendMessage: async (_chat: number, text: string) => {
      texts.push(text);
      return { message_id: texts.length };
    },
    editMessageText: async (_chat: number, messageId: number, text: string) => {
      texts[messageId - 1] = text;
      return true;
    },
    deleteMessage: async () => true,
  } as unknown as ConstructorParameters<typeof StreamRenderer>[0];

  const renderer = new StreamRenderer(api, 1, log);
  for (const event of events) {
    if (event.kind === "text") await renderer.appendText(event.text);
    else if (event.kind === "turn-start") renderer.markBoundary({ retry: event.retry === true });
    else if (event.kind === "tool-start") await renderer.appendTool(event.toolName, event.args);
    else if (event.kind === "status") await renderer.showTransient(event.text);
  }
  await renderer.finalize();

  return texts;
};

/** The event kinds of an exchange, with the `text` deltas of one answer read as one. */
const outline = (events: readonly AgentEvent[]): AgentEvent["kind"][] =>
  events
    .map((event) => event.kind)
    .filter((kind, index, kinds) => kind !== "text" || kinds[index - 1] !== "text");

const turnStarts = (events: readonly AgentEvent[]): AgentEvent[] =>
  events.filter((event) => event.kind === "turn-start");

describe("streamPrompt on pi's session: turn boundaries inside one exchange", () => {
  beforeAll(async () => {
    // The credential on disk only satisfies `prompt()`'s auth preflight.
    runtime = await offlineRuntime({ anthropic: { type: "api_key", key: "test" } });
    const resolved = runtime.runtime.getModel(MODEL.provider, MODEL.id);
    if (resolved == null) {
      throw new Error(`pi's built-in catalog has no ${MODEL.provider}/${MODEL.id}`);
    }
    model = resolved;
  });

  afterAll(() => runtime.dispose());

  beforeEach(async () => {
    caseDir = await mkdtemp(join(runtime.dir, "case-"));
  });

  afterEach(async () => {
    for (const session of openSessions.splice(0)) session.dispose();
    await rm(caseDir, { recursive: true, force: true });
  });

  it("announces the turn a steered message opens, and its text starts on a new paragraph", async () => {
    const held = hold();
    const session = await openSession({
      replies: [
        { kind: "text", text: "End of the text before the steer.", held },
        { kind: "text", text: "Start of the text after it." },
      ],
    });

    const events = await steeredExchange(session, "a redirect while you work", held);

    // One turn after the exchange's first, announced between the two texts and as a plain boundary.
    expect(outline(events)).toEqual(["agent_start", "text", "turn-start", "text", "result"]);
    expect(turnStarts(events)).toEqual([{ kind: "turn-start" }]);
    // The two texts are separate paragraphs, not one run-on.
    expect(await render(events)).toEqual([
      "End of the text before the steer.\n\nStart of the text after it.",
    ]);
  });

  it("keeps the text before a steer when the steered turn fails before streaming text", async () => {
    const held = hold();
    const session = await openSession({
      replies: [
        { kind: "text", text: "End of the text before the steer.", held },
        { kind: "fails" },
        { kind: "text", text: "Start of the text after it." },
      ],
    });

    const events = await steeredExchange(session, "a redirect while you work", held);

    // The turn the steer opened is announced, dies before its first delta, and its replacement is
    // announced as a retry.
    expect(outline(events)).toEqual([
      "agent_start",
      "text",
      "turn-start",
      "status",
      "agent_start",
      "turn-start",
      "text",
      "result",
    ]);
    expect(turnStarts(events)).toEqual([
      { kind: "turn-start" },
      { kind: "turn-start", retry: true },
    ]);
    // The failed turn never showed anything, so the earlier answer is not what the retry replaces.
    expect(await render(events)).toEqual([
      "End of the text before the steer.\n\nStart of the text after it.",
    ]);
  });

  it("flags the turn that replaces a failed one after pi's auto-retry", async () => {
    const session = await openSession({
      replies: [
        { kind: "textThenError", text: "Partial answer th" },
        { kind: "text", text: "Partial answer that completes this time." },
      ],
    });

    const events = await collect(streamPrompt(session, "first message", log));

    expect(outline(events)).toEqual([
      "agent_start",
      "text",
      "status",
      "agent_start",
      "turn-start",
      "text",
      "result",
    ]);
    expect(turnStarts(events)).toEqual([{ kind: "turn-start", retry: true }]);
    expect(events.filter((event) => event.kind === "status")).toEqual([
      { kind: "status", text: "Provider hiccup — retrying…" },
    ]);
    // The regenerated answer replaces the failed turn's fragment instead of following it.
    expect(await render(events)).toEqual(["Partial answer that completes this time."]);
  });

  it("flags the turn that replaces a truncated response pi compacted away", async () => {
    const session = await openSession({
      replies: [
        { kind: "text", text: "First answer." },
        { kind: "truncated", text: "Truncated answer th" },
        { kind: "text", text: "Regenerated answer, complete." },
      ],
      // Compaction needs something to summarize: a tiny keep window, and an earlier exchange.
      settings: { compaction: { enabled: true, reserveTokens: 1, keepRecentTokens: 1 } },
      extensionFactories: [cannedCompaction],
    });
    await session.prompt("an earlier exchange");

    const events = await collect(streamPrompt(session, "second message", log));

    expect(outline(events)).toEqual([
      "agent_start",
      "text",
      "status",
      "agent_start",
      "turn-start",
      "text",
      "result",
    ]);
    expect(events.filter((event) => event.kind === "status")).toEqual([
      { kind: "status", text: "Compacting conversation…" },
    ]);
    expect(turnStarts(events)).toEqual([{ kind: "turn-start", retry: true }]);
    expect(await render(events)).toEqual(["Regenerated answer, complete."]);
  });

  it("keeps the marker separation of a tool-separated turn, which is announced too", async () => {
    const session = await openSession({
      replies: [{ kind: "toolCall" }, { kind: "text", text: "Start of the text after it." }],
    });

    const events = await collect(streamPrompt(session, "first message", log));

    // pi announces the turn that follows a tool result as well; the baked marker already separates
    // the texts, so the announcement adds nothing.
    expect(outline(events)).toEqual([
      "agent_start",
      "tool-start",
      "tool-end",
      "turn-start",
      "text",
      "result",
    ]);
    expect(await render(events)).toEqual(["🔧 Used Echo\n\nStart of the text after it."]);
  });
});
