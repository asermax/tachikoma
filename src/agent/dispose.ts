import type { AgentSession } from "@earendil-works/pi-coding-agent";

/**
 * Minimal session shape needed for clean teardown — structural so test fakes that omit
 * `extensionRunner` work without casts (DES-002).
 */
export type DisposableSession = Pick<AgentSession, "dispose"> &
  Partial<Pick<AgentSession, "extensionRunner">>;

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
