import type { AgentSession, SessionShutdownEvent } from "@earendil-works/pi-coding-agent";

import type { Logger } from "../log.ts";

/**
 * Minimal session shape needed for clean teardown — structural, so test fakes work without casts
 * (DES-002): a `dispose`, plus a shutdown-emitting runner when the fake models one.
 */
export type DisposableSession = Pick<AgentSession, "dispose"> & {
  extensionRunner?: {
    hasHandlers(eventType: string): boolean;
    emit(event: SessionShutdownEvent): Promise<unknown>;
  };
};

/**
 * Tear down a pi `AgentSession` cleanly: emit `session_shutdown` (when any extension handles it)
 * before calling `session.dispose()`.
 *
 * pi's `AgentSession.dispose()` does not emit `session_shutdown` (only `AgentSessionRuntime.dispose()`
 * does, which Tachikoma does not use — see ADR-014). Without `session_shutdown`, built-in extensions
 * such as `builtin:mcp` never close stdio MCP child processes or HTTP streams.
 */
export const disposeSession = async (session: DisposableSession): Promise<void> => {
  try {
    if (session.extensionRunner?.hasHandlers("session_shutdown")) {
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    }
  } finally {
    session.dispose();
  }
};

/**
 * {@link disposeSession} for teardown that must not decide the caller's outcome (a `finally` after
 * a run, process shutdown): a rejection is logged as a warning instead of propagating. Never
 * throws — see DES-004 for the `err` key.
 *
 * @param context Additional log fields identifying the session being torn down.
 * @param message Warning message.
 */
export const disposeSessionQuietly = async (
  session: DisposableSession,
  log: Logger,
  message: string,
  context: Record<string, unknown> = {},
): Promise<void> => {
  await disposeSession(session).catch((err) => {
    log.warn({ err, ...context }, message);
  });
};
