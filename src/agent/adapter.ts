import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";

import type { AgentEvent, ResultUsage } from "../domain/agent-events.ts";
import type { Logger } from "../log.ts";
import { classifyError } from "./errors.ts";
import { sanitizeText } from "./sanitize.ts";

// The `willRetry`/`messages` shape this adapter needs lives only on the session-level
// AgentSessionEvent union's `agent_end` member, not the core AgentEndEvent type.
type SessionEvent = AgentSessionEvent;

type AgentEndEvent = Extract<SessionEvent, { type: "agent_end" }>;

const EMPTY_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const isAssistantMessage = (message: unknown): message is AssistantMessage =>
  typeof message === "object" &&
  message != null &&
  (message as { role?: string }).role === "assistant";

/** Sum token and cost usage across the assistant turns produced in one run. */
const collectUsage = (messages: AgentEndEvent["messages"]): ResultUsage => {
  const usage: Usage = structuredClone(EMPTY_USAGE);

  for (const message of messages) {
    if (!isAssistantMessage(message)) continue;

    const turn = message.usage;
    usage.input += turn.input;
    usage.output += turn.output;
    usage.cacheRead += turn.cacheRead;
    usage.cacheWrite += turn.cacheWrite;
    usage.totalTokens += turn.totalTokens;
    usage.cost.input += turn.cost.input;
    usage.cost.output += turn.cost.output;
    usage.cost.cacheRead += turn.cost.cacheRead;
    usage.cost.cacheWrite += turn.cost.cacheWrite;
    usage.cost.total += turn.cost.total;
  }

  return { costUsd: usage.cost.total, usage };
};

/** Usage/cost log bindings for a finished exchange (empty when pi surfaced no totals). */
const usageBindings = (result: ResultUsage | null) =>
  result != null ? { usage: result.usage, costUsd: result.costUsd } : {};

/**
 * What one exchange's mapping remembers between pi events. One prompt can hold several assistant
 * turns: pi drains steered messages between turns and continues a run after a retry, each behind a
 * `turn_start`.
 */
interface ExchangeProgress {
  /** Whether pi already started a turn in this exchange. The first `turn_start` has nothing before it. */
  turnStarted: boolean;
  /** Whether pi announced that the next turn regenerates the one that just ended; consumed by it. */
  retrying: boolean;
}

const mapSessionEvent = (event: SessionEvent, progress: ExchangeProgress): AgentEvent | null => {
  switch (event.type) {
    case "agent_start":
      return { kind: "agent_start" };

    case "turn_start": {
      const first = !progress.turnStarted;
      const retry = progress.retrying;
      progress.turnStarted = true;
      progress.retrying = false;
      if (first) return null;

      return { kind: "turn-start", ...(retry ? { retry: true } : {}) };
    }

    case "message_update": {
      const update = event.assistantMessageEvent;

      if (update.type === "text_delta") return { kind: "text", text: sanitizeText(update.delta) };
      if (update.type === "thinking_delta")
        return { kind: "thinking", text: sanitizeText(update.delta) };

      return null;
    }

    case "tool_execution_start":
      return {
        kind: "tool-start",
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        args: (event.args ?? {}) as Record<string, unknown>,
      };

    case "tool_execution_end":
      return {
        kind: "tool-end",
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        isError: event.isError,
      };

    case "compaction_start":
      return { kind: "status", text: "Compacting conversation…" };

    case "compaction_end":
      // pi omits a response that overflowed or was truncated and retries the turn once compaction
      // succeeds (`willRetry`), so the next turn replaces the one that just ended.
      if (event.willRetry) progress.retrying = true;
      return null;

    case "auto_retry_start":
      progress.retrying = true;
      return { kind: "status", text: "Provider hiccup — retrying…" };

    default:
      return null;
  }
};

/**
 * Run one prompt against a pi session, exposing the stream as domain AgentEvents.
 * The iterator completes only after pi's prompt() promise settles, so consumers
 * can treat iteration end as exchange end. Each assistant turn after the
 * exchange's first is announced with a `turn-start` event before its text.
 */
export const streamPrompt = (
  session: AgentSession,
  text: string,
  log: Logger,
): AsyncIterable<AgentEvent> => {
  const queue: AgentEvent[] = [];
  const progress: ExchangeProgress = { turnStarted: false, retrying: false };
  let wake: (() => void) | null = null;
  let finished = false;
  let failure: unknown = null;
  let lastResult: ResultUsage | null = null;

  const startedAt = Date.now();

  log.debug({ sessionId: session.sessionId }, "agent exchange starting");

  const push = (event: AgentEvent | null) => {
    if (event != null) queue.push(event);
    wake?.();
    wake = null;
  };

  const unsubscribe = session.subscribe((event) => {
    // The final agent_end of a run (not a retry boundary) carries the run's
    // messages, the only place pi surfaces per-exchange token/cost totals.
    if (event.type === "agent_end" && !event.willRetry) {
      lastResult = collectUsage(event.messages);
    }

    push(mapSessionEvent(event, progress));
  });

  const run = session
    .prompt(text)
    .catch((error) => {
      log.error(
        {
          err: error instanceof Error ? error.message : String(error),
          sessionId: session.sessionId,
        },
        "agent prompt failed",
      );

      failure = error;
    })
    .finally(() => {
      finished = true;
      push(null);
    });

  return (async function* () {
    try {
      while (true) {
        while (queue.length > 0) yield queue.shift() as AgentEvent;

        if (finished) break;

        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }

      if (failure != null) {
        const message = sanitizeText(failure instanceof Error ? failure.message : String(failure));

        yield { kind: "error", message, ...classifyError(message) };
      } else {
        log.info(
          {
            sessionId: session.sessionId,
            durationMs: Date.now() - startedAt,
            ...usageBindings(lastResult),
          },
          "agent exchange finished",
        );

        yield {
          kind: "result",
          stopReason: "done",
          sessionId: session.sessionId,
          ...(lastResult != null ? { result: lastResult } : {}),
        };
      }
    } finally {
      unsubscribe();
      await run;
    }
  })();
};
