import { describe, expect, it, vi } from "vitest";

import {
  type DisposableSession,
  disposeSession,
  disposeSessionQuietly,
} from "../../src/agent/dispose.ts";
import { fakeLogger } from "../git/helpers.ts";

describe("disposeSession", () => {
  it("awaits session_shutdown before calling session.dispose() (AC9)", async () => {
    const order: string[] = [];
    const session: DisposableSession = {
      dispose: vi.fn(() => {
        order.push("dispose");
      }),
      extensionRunner: {
        hasHandlers: () => true,
        emit: vi.fn(async (event) => {
          await Promise.resolve();
          order.push(`${event.type}:${event.reason}`);
        }),
      },
    };

    await disposeSession(session);

    expect(order).toEqual(["session_shutdown:quit", "dispose"]);
  });

  it("skips emitting when no extension handles session_shutdown", async () => {
    const emit = vi.fn();
    const dispose = vi.fn();

    await disposeSession({ dispose, extensionRunner: { hasHandlers: () => false, emit } });

    expect(emit).not.toHaveBeenCalled();
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("still calls session.dispose() when a session_shutdown handler throws", async () => {
    const dispose = vi.fn();
    const session: DisposableSession = {
      dispose,
      extensionRunner: {
        hasHandlers: () => true,
        emit: vi.fn().mockRejectedValue(new Error("shutdown failed")),
      },
    };

    await expect(disposeSession(session)).rejects.toThrow("shutdown failed");
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("handles structural test fakes without an extensionRunner", async () => {
    const dispose = vi.fn();
    await disposeSession({ dispose });
    expect(dispose).toHaveBeenCalledTimes(1);
  });
});

describe("disposeSessionQuietly", () => {
  const failingSession = (): DisposableSession => ({
    dispose: vi.fn(),
    extensionRunner: {
      hasHandlers: () => true,
      emit: vi.fn().mockRejectedValue(new Error("shutdown failed")),
    },
  });

  it("logs a failed teardown with its context instead of rejecting", async () => {
    const log = fakeLogger();
    const session = failingSession();

    await expect(
      disposeSessionQuietly(session, log, "failed to dispose run session", { tier: "main" }),
    ).resolves.toBeUndefined();

    expect(session.dispose).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(
      { err: new Error("shutdown failed"), tier: "main" },
      "failed to dispose run session",
    );
  });

  it("stays silent when teardown succeeds", async () => {
    const log = fakeLogger();

    await disposeSessionQuietly({ dispose: vi.fn() }, log, "failed to dispose run session");

    expect(log.warn).not.toHaveBeenCalled();
  });
});
