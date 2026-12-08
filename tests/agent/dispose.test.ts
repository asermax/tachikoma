import { describe, expect, it, vi } from "vitest";

import { type DisposableSession, disposeSession } from "../../src/agent/dispose.ts";

describe("disposeSession", () => {
  it("awaits session_shutdown before calling session.dispose() (AC9)", async () => {
    const order: string[] = [];
    const emit = vi.fn(async (event: { type: string; reason?: string }) => {
      await Promise.resolve();
      order.push(`${event.type}:${event.reason}`);
    });
    const dispose = vi.fn(() => {
      order.push("dispose");
    });

    const session = {
      dispose,
      extensionRunner: {
        hasHandlers: (type: string) => type === "session_shutdown",
        emit,
      },
    } as unknown as DisposableSession;

    await disposeSession(session);

    expect(order).toEqual(["session_shutdown:quit", "dispose"]);
  });

  it("skips emitting when no extension handles session_shutdown", async () => {
    const emit = vi.fn();
    const dispose = vi.fn();

    const session = {
      dispose,
      extensionRunner: {
        hasHandlers: () => false,
        emit,
      },
    } as unknown as DisposableSession;

    await disposeSession(session);

    expect(emit).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("still calls session.dispose() when a session_shutdown handler throws", async () => {
    const dispose = vi.fn();
    const session = {
      dispose,
      extensionRunner: {
        hasHandlers: () => true,
        emit: vi.fn().mockRejectedValue(new Error("shutdown failed")),
      },
    } as unknown as DisposableSession;

    await expect(disposeSession(session)).rejects.toThrow("shutdown failed");
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("handles structural test fakes without an extensionRunner", async () => {
    const dispose = vi.fn();
    await disposeSession({ dispose });
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});
