import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";

import {
  type NotificationSink,
  notificationLevel,
  serversNeedingSignIn,
  withNotificationSink,
} from "../../src/agent/extension-notifications.ts";
import { recordingPi } from "./helpers.ts";

/**
 * A `ctx` stand-in built the way pi's runner builds one: its members are getters and closures
 * over state, read on each access rather than copied. `notify` and `setStatus` are pi's own.
 */
const recordingCtx = () => {
  const state = { hasUI: false, idle: true };
  const notify = vi.fn();
  const setStatus = vi.fn();
  const ui = { notify, setStatus };
  const ctx = {
    get hasUI() {
      return state.hasUI;
    },
    get ui() {
      return ui;
    },
    cwd: "/ws",
    isIdle: () => state.idle,
  };
  return { ctx: ctx as unknown as ExtensionContext, notify, setStatus, state };
};

type Capture = (ctx: ExtensionContext) => void;

/** A factory whose `session_start` handler hands its `ctx` to `capture`. */
const ctxOnSessionStart =
  (capture: Capture): ExtensionFactory =>
  (api) => {
    api.on("session_start", (_event, ctx) => {
      capture(ctx);
    });
  };

/** A factory whose `turn_start` handler hands its `ctx` to `capture`. */
const ctxOnTurnStart =
  (capture: Capture): ExtensionFactory =>
  (api) => {
    api.on("turn_start", (_event, ctx) => {
      capture(ctx);
    });
  };

/**
 * A factory's `event` handler, run once under the sink on a recording pi: the `ctx` it saw, and
 * the stand-in pi was given.
 */
const ctxUnderSink = (event: "session_start" | "turn_start", sink: NotificationSink = vi.fn()) => {
  const { pi, handlers } = recordingPi();
  const source = recordingCtx();
  let seen: ExtensionContext | undefined;
  const capture: Capture = (ctx) => {
    seen = ctx;
  };
  const factory = event === "session_start" ? ctxOnSessionStart(capture) : ctxOnTurnStart(capture);
  withNotificationSink(factory, sink)(pi);

  const handler = handlers.get(event);
  if (handler == null) throw new Error(`no handler registered for ${event}`);
  handler({ type: event }, source.ctx);
  if (seen == null) throw new Error(`the ${event} handler did not run`);
  return { wrapped: seen, source };
};

describe("notificationLevel", () => {
  it("maps pi's severities onto logger methods", () => {
    expect(notificationLevel("error")).toBe("error");
    expect(notificationLevel("warning")).toBe("warn");
    expect(notificationLevel("info")).toBe("info");
  });
});

describe("serversNeedingSignIn", () => {
  it("names each server a report lists as waiting for a sign-in, in report order", () => {
    const report =
      "MCP servers need attention:\n  linear: needs sign-in\n  saifu: needs sign-in\n  broken: failed: connect ECONNREFUSED\nRun /mcp to fix.";
    expect(serversNeedingSignIn(report)).toEqual(["linear", "saifu"]);
  });

  it("names nothing for a report of failures only, for pi's other report lines, or for other text", () => {
    expect(
      serversNeedingSignIn(
        "MCP servers need attention:\n  broken: failed: fetch failed\nRun /mcp to fix.",
      ),
    ).toEqual([]);
    expect(
      serversNeedingSignIn(
        "MCP servers need attention:\n  docs: get_doc only reachable from codemode (parameter names providers reject)\nRun /mcp to fix.",
      ),
    ).toEqual([]);
    expect(
      serversNeedingSignIn(
        "MCP servers are still connecting; their tools become available once connected.",
      ),
    ).toEqual([]);
    expect(serversNeedingSignIn("")).toEqual([]);
  });
});

describe("withNotificationSink", () => {
  it("gives a handler registered through on a ctx whose ui.notify reports to the sink beside pi's", () => {
    const sink = vi.fn<NotificationSink>();
    const { wrapped, source } = ctxUnderSink("session_start", sink);

    wrapped.ui.notify("MCP servers need attention", "warning");
    wrapped.ui.notify("still connecting");

    // pi's own notify ran both times, and the sink heard each message, an omitted type as `info`.
    expect(source.notify).toHaveBeenCalledTimes(2);
    expect(sink.mock.calls).toEqual([
      ["MCP servers need attention", "warning"],
      ["still connecting", "info"],
    ]);
  });

  it("leaves every other member of ctx and ctx.ui to pi, read on each access", () => {
    const { wrapped, source } = ctxUnderSink("turn_start");

    expect(wrapped.hasUI).toBe(false);
    expect(wrapped.cwd).toBe("/ws");
    expect(wrapped.isIdle()).toBe(true);
    expect(wrapped.ui.setStatus).toBe(source.setStatus);

    // pi's values are read through, not frozen at the wrap: a change is seen on the next read.
    source.state.hasUI = true;
    source.state.idle = false;
    expect(wrapped.hasUI).toBe(true);
    expect(wrapped.isIdle()).toBe(false);
  });

  it("passes the event through to the handler and hands back what pi's on returns", () => {
    const { pi, handlers, unsubscribe } = recordingPi();
    const received: unknown[] = [];
    let fromOn: unknown;
    withNotificationSink((api) => {
      fromOn = api.on("session_shutdown", (event) => {
        received.push(event);
      });
    }, vi.fn())(pi);

    expect(fromOn).toBe(unsubscribe);
    const event = { type: "session_shutdown", reason: "quit" } as const;
    handlers.get("session_shutdown")?.(event, {} as ExtensionContext);
    expect(received).toEqual([event]);
  });

  it("wraps only on: every other member of the pi the factory receives is the original", () => {
    const { pi, sendMessage } = recordingPi();
    let received: ExtensionAPI | undefined;
    withNotificationSink((api) => {
      received = api;
    }, vi.fn())(pi);

    expect(received?.sendMessage).toBe(sendMessage);
    expect(received?.on).not.toBe(pi.on);
  });

  it("leaves the ctx pi passed as it was, so a handler of another extension sharing it sees pi's own ui", () => {
    const sink = vi.fn<NotificationSink>();
    const { wrapped, source } = ctxUnderSink("session_start", sink);

    wrapped.ui.notify("MCP servers need attention", "warning");
    expect(source.notify).toHaveBeenCalledTimes(1);
    expect(sink).toHaveBeenCalledTimes(1);

    // pi builds one `ctx` per event and hands it to every extension's handler.
    source.ctx.ui.notify("another extension's report");
    expect(source.notify).toHaveBeenCalledTimes(2);
    expect(sink).toHaveBeenCalledTimes(1);
  });
});
