import type { Usage } from "@earendil-works/pi-ai";

export const ERROR_KINDS = {
  auth: "auth",
  billing: "billing",
  encoding: "encoding",
  provider: "provider",
  unknown: "unknown",
} as const;

export type ErrorKind = keyof typeof ERROR_KINDS;

/** Cost and token totals for a completed exchange, as reported by the provider. */
export interface ResultUsage {
  /** Total USD cost of the exchange's final assistant turn. */
  costUsd: number;
  usage: Usage;
}

export type AgentEvent =
  | { kind: "agent_start" }
  /**
   * A further assistant turn begins in this exchange (pi's `turn_start`, except the exchange's first):
   * the text that follows is a new segment — a steered or queued message was consumed, a tool result
   * returned, or the previous turn is being replaced. `retry` is true when pi discarded the previous
   * turn and regenerates it (its auto-retry, or the compact-and-retry after a truncated response), so
   * text already streamed for that turn is superseded.
   */
  | { kind: "turn-start"; retry?: boolean }
  | { kind: "text"; text: string }
  | { kind: "thinking"; text: string }
  | { kind: "tool-start"; toolCallId: string; toolName: string; args: Record<string, unknown> }
  | { kind: "tool-end"; toolCallId: string; toolName: string; isError: boolean }
  | { kind: "status"; text: string }
  | {
      kind: "result";
      stopReason: "done" | "aborted" | "error";
      sessionId?: string;
      result?: ResultUsage;
    }
  | { kind: "error"; message: string; recoverable: boolean; errorKind: ErrorKind };
