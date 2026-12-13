import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";

import type { AgentManager } from "../src/agent/manager.ts";
import type { Channel, Exchange } from "../src/channels/types.ts";
import { DEFAULT_GENERATING_STATUSES } from "../src/config/schema.ts";
import { Coordinator, type CoordinatorOptions } from "../src/coordinator.ts";
import { type AppDatabase, createDatabase, runMigrations } from "../src/db/index.ts";
import { KeyValueState } from "../src/db/state.ts";
import type { InboundMessage } from "../src/domain/message.ts";
import { EventBus } from "../src/events.ts";
import { createRegistrations, type Registrations } from "../src/extensions/registrations.ts";
import type { Logger } from "../src/log.ts";
import { TrunkState } from "../src/sessions/trunk.ts";

const createFakeLog = () => {
  const log = {
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
  };

  return Object.assign(log, { child: () => log }) as unknown as Logger;
};

interface FakeSession {
  sessionFile: string | null;
  dispose: ReturnType<typeof vi.fn>;
  messages: unknown[];
  subscribe: ReturnType<typeof vi.fn>;
  prompt: ReturnType<typeof vi.fn>;
  steer: ReturnType<typeof vi.fn>;
  abort: ReturnType<typeof vi.fn>;
  getSteeringMessages: ReturnType<typeof vi.fn>;
  agent: { clearSteeringQueue: ReturnType<typeof vi.fn> };
  systemPrompt: string;
  sessionManager: {
    getEntries: () => unknown[];
    getLeafId: () => string | null;
    getBranch: (fromId?: string) => unknown[];
    getHeader: () => { timestamp: string } | null;
  };
}

const createSession = (overrides: Partial<FakeSession> = {}): FakeSession => ({
  sessionFile: "/tmp/trunk.jsonl",
  dispose: vi.fn(),
  messages: [],
  subscribe: vi.fn(() => () => {}),
  prompt: vi.fn().mockResolvedValue(undefined),
  steer: vi.fn().mockResolvedValue(undefined),
  abort: vi.fn().mockResolvedValue(undefined),
  // Defaults to "consumed": the rescue sees an empty pending queue and skips. Tests that
  // exercise the orphan path override this to return the still-pending steer texts.
  getSteeringMessages: vi.fn(() => []),
  agent: { clearSteeringQueue: vi.fn() },
  systemPrompt: "you are a helpful assistant",
  sessionManager: {
    getEntries: () => [],
    getLeafId: () => null,
    getBranch: () => [],
    getHeader: () => null,
  },
  ...overrides,
});

const createAgent = (session: FakeSession) =>
  ({
    open: vi.fn().mockResolvedValue(session),
  }) as unknown as AgentManager;

const textMsg = (text: string, extra: Partial<InboundMessage> = {}): InboundMessage => ({
  text,
  channel: "test",
  receivedAt: new Date(),
  media: [],
  metadata: {},
  ...extra,
});

const makeCoordinator = (
  db: AppDatabase,
  agent: AgentManager,
  regs: Registrations = createRegistrations(),
  now: () => Date = () => new Date(),
  timezone: string = "UTC",
  options?: CoordinatorOptions,
) => {
  const log = createFakeLog();
  const trunkState = new TrunkState(new KeyValueState(db, "trunk"));
  const events = new EventBus(log);
  const coordinator = new Coordinator(
    trunkState,
    agent,
    regs,
    events,
    log,
    timezone,
    now,
    undefined,
    undefined,
    options,
  );

  return { coordinator, trunkState, events, log };
};

const drainExchange = async (exchange: Exchange): Promise<void> => {
  for await (const _ of exchange.events) {
    // consume the stream to completion, like a real channel renderer
  }
};

const createChannel = (overrides: Partial<Channel> = {}): Channel => ({
  name: "test",
  start: vi.fn(),
  respond: vi.fn(drainExchange),
  deliver: vi.fn(async () => {}),
  stop: vi.fn(),
  ...overrides,
});

let db: AppDatabase;
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "tachi-coordinator-loop-"));
  db = createDatabase(join(dir, "test.db"));
  runMigrations(db);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Coordinator.submit normalization", () => {
  const captureMiddleware = (sink: InboundMessage[]): Registrations => {
    const regs = createRegistrations();
    regs.inboundMiddleware.push(async (message) => {
      sink.push(message);
      message.metadata.handled = true;
    });

    return regs;
  };

  it("strips the /queue prefix and flags the message as queued", async () => {
    const seen: InboundMessage[] = [];
    const { coordinator } = makeCoordinator(
      db,
      createAgent(createSession()),
      captureMiddleware(seen),
    );
    coordinator.attachChannel(createChannel());

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    coordinator.submit(textMsg("/queue do the thing"));

    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]).toMatchObject({ text: "do the thing", metadata: { queued: true } });

    controller.abort();
    await loop;
  });

  it("strips the /new prefix and flags the message as forceNew", async () => {
    const seen: InboundMessage[] = [];
    const { coordinator } = makeCoordinator(
      db,
      createAgent(createSession()),
      captureMiddleware(seen),
    );
    coordinator.attachChannel(createChannel());

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    coordinator.submit(textMsg("/new start over"));

    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]).toMatchObject({ text: "start over", metadata: { forceNew: true } });

    controller.abort();
    await loop;
  });

  it("passes a plain message through untouched", async () => {
    const seen: InboundMessage[] = [];
    const { coordinator } = makeCoordinator(
      db,
      createAgent(createSession()),
      captureMiddleware(seen),
    );
    coordinator.attachChannel(createChannel());

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    coordinator.submit(textMsg("hello"));

    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]?.text).toBe("hello");
    expect(seen[0]?.metadata.queued).toBeUndefined();

    controller.abort();
    await loop;
  });
});

describe("Coordinator.submit steering", () => {
  it("steers a mid-exchange message into the live run instead of queuing it", async () => {
    const session = createSession({
      prompt: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            setTimeout(resolve, 0);
          }),
      ),
    });
    const { coordinator } = makeCoordinator(db, createAgent(session));
    coordinator.attachChannel(
      createChannel({
        respond: vi.fn(async (exchange: Exchange) => {
          coordinator.submit(textMsg("steer me"));
          for await (const _ of exchange.events) {
            // drain
          }
        }),
      }),
    );

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    coordinator.submit(textMsg("first"));

    await vi.waitFor(() => expect(session.steer).toHaveBeenCalledTimes(1));
    expect(session.steer.mock.calls[0]?.[0]).toBe("steer me");

    controller.abort();
    await loop;
  });

  it("queues a non-command message arriving during a notification turn instead of steering it", async () => {
    const session = createSession();
    const { coordinator } = makeCoordinator(db, createAgent(session));
    let submitted = false;

    // The after-restart shape: a notice dispatched while no trunk is live opens the trunk as its
    // own turn.
    coordinator.deliver({ text: "Back online", tier: "low" });

    coordinator.attachChannel(
      createChannel({
        respond: vi.fn(async (exchange: Exchange) => {
          // The person's message lands while that notification turn is in flight.
          if (exchange.message.metadata.origin === "system" && !submitted) {
            submitted = true;
            coordinator.submit(textMsg("lol we were about to test saifu"));
          }
          await drainExchange(exchange);
        }),
      }),
    );

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    // The notification turn finishes on its own; the person's message is the next exchange.
    await vi.waitFor(() => expect(session.prompt).toHaveBeenCalledTimes(2), { interval: 1 });
    expect(session.steer).not.toHaveBeenCalled();
    expect(session.prompt.mock.calls[0]?.[0]).toContain("Back online");
    expect(session.prompt.mock.calls[1]?.[0]).toBe("lol we were about to test saifu");

    controller.abort();
    await loop;
  });

  it("does not steer a system-origin message even mid-exchange", async () => {
    const session = createSession({
      prompt: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            setTimeout(resolve, 0);
          }),
      ),
    });
    const { coordinator } = makeCoordinator(db, createAgent(session));
    coordinator.attachChannel(
      createChannel({
        respond: vi.fn(async (exchange: Exchange) => {
          coordinator.submit(textMsg("sys", { metadata: { origin: "system" } }));
          for await (const _ of exchange.events) {
            // drain
          }
        }),
      }),
    );

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    coordinator.submit(textMsg("first"));

    await vi.waitFor(() => expect(session.prompt).toHaveBeenCalled());
    controller.abort();
    await loop;

    expect(session.steer).not.toHaveBeenCalled();
  });

  it("queues a slash command mid-exchange instead of steering it (e.g. /rollback after /stop)", async () => {
    const session = createSession({
      prompt: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            setTimeout(resolve, 0);
          }),
      ),
    });
    const { coordinator } = makeCoordinator(db, createAgent(session));

    // Submit the command exactly once, from within the first exchange's respond (while
    // `exchanging` is true) — mirroring /rollback sent right after /stop aborts the run, in the
    // window before the aborted exchange unwinds.
    let submittedCommand = false;
    coordinator.attachChannel(
      createChannel({
        respond: vi.fn(async (exchange: Exchange) => {
          if (!submittedCommand) {
            submittedCommand = true;
            coordinator.submit(textMsg("/rollback"));
          }
          for await (const _ of exchange.events) {
            // drain
          }
        }),
      }),
    );

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    coordinator.submit(textMsg("first"));

    // Not steered into the live run; queued and run in order once the exchange unwinds, so it
    // reaches the inbound middleware (the boundary command handler) — evidenced by a 2nd prompt.
    await vi.waitFor(() => expect(session.prompt).toHaveBeenCalledTimes(2));
    expect(session.steer).not.toHaveBeenCalled();

    controller.abort();
    await loop;
  });
});

describe("Coordinator.submit steer orphan rescue", () => {
  // Drives one exchange ("first") that steers `steeredTexts` mid-run from inside the first
  // `respond` only, then returns what the run-end rescue did. `pendingAtRunEnd` is what the
  // fake session reports as still-pending steering at run-end — the orphan signal.
  const driveRescueExchange = async (
    pendingAtRunEnd: string[],
    steeredTexts: string[],
    sessionOverrides: Partial<FakeSession> = {},
  ) => {
    const session = createSession({
      prompt: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            setTimeout(resolve, 0);
          }),
      ),
      getSteeringMessages: vi.fn(() => pendingAtRunEnd),
      ...sessionOverrides,
    });
    const regs = createRegistrations();
    const processed: string[] = [];
    regs.exchangeProcessors.push({
      name: "rec",
      process: async (ctx) => {
        processed.push(ctx.userText);
      },
    });
    const { coordinator } = makeCoordinator(db, createAgent(session), regs);

    let steeredOnce = false;
    coordinator.attachChannel(
      createChannel({
        respond: vi.fn(async (exchange: Exchange) => {
          // Steer only during the first exchange so a rescued message (which becomes its
          // own exchange) doesn't re-steer and loop.
          if (!steeredOnce) {
            steeredOnce = true;
            for (const text of steeredTexts) coordinator.submit(textMsg(text));
          }
          for await (const _ of exchange.events) {
            // drain
          }
        }),
      }),
    );

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    coordinator.submit(textMsg("first"));

    return { session, processed, controller, loop };
  };

  it("rescues a steered message the run never consumed as the next exchange", async () => {
    const { session, processed, controller, loop } = await driveRescueExchange(
      ["rescue me"],
      ["rescue me"],
    );

    await vi.waitFor(() => expect(processed).toEqual(["first", "rescue me"]));
    expect(session.agent.clearSteeringQueue).toHaveBeenCalled();

    controller.abort();
    await loop;
  });

  it("does not rescue a steered message the run consumed", async () => {
    const { session, processed, controller, loop } = await driveRescueExchange(
      [], // pending empty at run-end ⇒ the run consumed the steer
      ["rescue me"],
    );

    await vi.waitFor(() => expect(session.steer).toHaveBeenCalledWith("rescue me"));
    // Let the first exchange and its run-end rescue fully settle, then confirm no second
    // exchange was spawned.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(session.prompt).toHaveBeenCalledTimes(1);
    expect(processed).toEqual(["first"]);

    controller.abort();
    await loop;
  });

  it("rescues multiple orphaned steers in arrival order", async () => {
    const { processed, controller, loop } = await driveRescueExchange(
      ["first orphan", "second orphan"],
      ["first orphan", "second orphan"],
    );

    await vi.waitFor(() => expect(processed).toEqual(["first", "first orphan", "second orphan"]));

    controller.abort();
    await loop;
  });

  it("rescues a steered message when steer() rejects", async () => {
    // A rejected steer never reaches pi's queue, so the run-end rescue sees nothing
    // pending; submit()'s catch-path enqueue lands it as the next exchange instead.
    const { processed, controller, loop } = await driveRescueExchange([], ["rescue me"], {
      steer: vi.fn().mockRejectedValue(new Error("extension command")),
    });

    await vi.waitFor(() => expect(processed).toEqual(["first", "rescue me"]));

    controller.abort();
    await loop;
  });
});

describe("Coordinator.handle full exchange", () => {
  it("opens a trunk, runs open hooks once, responds, and runs exchange processors", async () => {
    const session = createSession({
      messages: [{ role: "assistant", content: [{ type: "text", text: "hi there" }] }],
    });
    const regs = createRegistrations();

    const openHook = vi.fn();
    regs.sessionOpenHooks.push(openHook);

    const processed: { userText: string; assistantText: string }[] = [];
    regs.exchangeProcessors.push({
      name: "rolling",
      process: async (ctx) => {
        processed.push({ userText: ctx.userText, assistantText: ctx.assistantText });
      },
    });

    const { coordinator, events } = makeCoordinator(db, createAgent(session), regs);
    const opened = vi.fn();
    events.on("session:opened", opened);
    coordinator.attachChannel(createChannel());

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    coordinator.submit(textMsg("question"));
    await vi.waitFor(() => expect(processed).toHaveLength(1));
    coordinator.submit(textMsg("again"));
    await vi.waitFor(() => expect(processed).toHaveLength(2));

    // The trunk opens once for the day — its open hook fires exactly once across both turns.
    expect(openHook).toHaveBeenCalledTimes(1);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(processed[0]).toEqual({ userText: "question" });

    controller.abort();
    await loop;
  });

  it("isolates a failing session open hook and still completes the exchange", async () => {
    const regs = createRegistrations();
    regs.sessionOpenHooks.push(vi.fn().mockRejectedValue(new Error("hook boom")));

    const { coordinator, log } = makeCoordinator(db, createAgent(createSession()), regs);
    const respond = vi.fn(drainExchange);
    coordinator.attachChannel(createChannel({ respond }));

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    coordinator.submit(textMsg("hi"));

    await vi.waitFor(() => expect(respond).toHaveBeenCalled());
    expect(log.error).toHaveBeenCalledWith(expect.anything(), "session open hook failed");

    controller.abort();
    await loop;
  });

  it("skips the agent turn when a middleware marks the message handled", async () => {
    const regs = createRegistrations();
    const middleware = vi.fn(async (message: InboundMessage) => {
      message.metadata.handled = true;
    });
    regs.inboundMiddleware.push(middleware);

    const session = createSession();
    const { coordinator } = makeCoordinator(db, createAgent(session), regs);
    const respond = vi.fn(drainExchange);
    coordinator.attachChannel(createChannel({ respond }));

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    coordinator.submit(textMsg("/command"));

    await vi.waitFor(() => expect(middleware).toHaveBeenCalled());

    expect(respond).not.toHaveBeenCalled();
    expect(session.prompt).not.toHaveBeenCalled();

    controller.abort();
    await loop;
  });

  it("hands the inbound middleware the live trunk", async () => {
    const regs = createRegistrations();
    let sawTrunkFile: string | null | undefined;
    regs.inboundMiddleware.push(async (_m, context, next) => {
      sawTrunkFile = context.trunk?.sessionFile;
      await next();
    });

    const { coordinator } = makeCoordinator(db, createAgent(createSession()), regs);
    coordinator.attachChannel(createChannel());

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    coordinator.submit(textMsg("hi"));
    await vi.waitFor(() => expect(sawTrunkFile).toBe("/tmp/trunk.jsonl"));

    controller.abort();
    await loop;
  });

  it("runs the middleware chain in order before reaching the agent", async () => {
    const order: string[] = [];
    const regs = createRegistrations();
    regs.inboundMiddleware.push(async (_m, _c, next) => {
      order.push("a-before");
      await next();
      order.push("a-after");
    });
    regs.inboundMiddleware.push(async (_m, _c, next) => {
      order.push("b");
      await next();
    });

    const { coordinator } = makeCoordinator(db, createAgent(createSession()), regs);
    coordinator.attachChannel(createChannel());

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    coordinator.submit(textMsg("hi"));

    await vi.waitFor(() => expect(order).toContain("a-after"));
    expect(order).toEqual(["a-before", "b", "a-after"]);

    controller.abort();
    await loop;
  });

  it("logs and recovers when an exchange throws", async () => {
    const regs = createRegistrations();
    regs.inboundMiddleware.push(async () => {
      throw new Error("middleware boom");
    });

    const { coordinator, log } = makeCoordinator(db, createAgent(createSession()), regs);
    coordinator.attachChannel(createChannel());

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    coordinator.submit(textMsg("hi"));

    await vi.waitFor(() =>
      expect(log.error).toHaveBeenCalledWith(expect.anything(), "exchange failed"),
    );

    controller.abort();
    await loop;
  });

  it("reuses the already-open trunk instead of opening a new one", async () => {
    const session = createSession();
    const agent = createAgent(session);
    const { coordinator } = makeCoordinator(db, agent);
    coordinator.attachChannel(createChannel());

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    coordinator.submit(textMsg("one"));
    await vi.waitFor(() => expect(session.prompt).toHaveBeenCalledTimes(1));

    coordinator.submit(textMsg("two"));
    await vi.waitFor(() => expect(session.prompt).toHaveBeenCalledTimes(2));

    expect((agent.open as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);

    controller.abort();
    await loop;
  });
});

describe("Coordinator restart mid-day", () => {
  it("reopens from the active pointer and continues on the trunk", async () => {
    const file = join(dir, "trunk.jsonl");
    await import("node:fs/promises").then(({ writeFile }) => writeFile(file, ""));

    // Seed an active pointer for today (as a prior run would have left it).
    const trunkState = new TrunkState(new KeyValueState(db, "trunk"));
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "UTC" }).format(new Date());
    trunkState.promoteToActive({
      sessionFile: file,
      day: today,
      openedAt: new Date().toISOString(),
    });

    const branch = vi.fn();
    const session = createSession({
      sessionFile: file,
      sessionManager: {
        getEntries: () => [],
        getLeafId: () => null,
        getBranch: () => [],
        // biome-ignore lint/suspicious/noExplicitAny: re-seat probe
      } as any,
    });
    // biome-ignore lint/suspicious/noExplicitAny: attach a branch() spy for the re-seat path
    (session.sessionManager as any).branch = branch;

    const agent = createAgent(session);
    const { coordinator } = makeCoordinator(db, agent);
    coordinator.attachChannel(createChannel());

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    coordinator.submit(textMsg("continue please"));
    await vi.waitFor(() => expect(session.prompt).toHaveBeenCalled());

    // Reopened from the pointer (same-day) rather than creating a fresh trunk.
    expect((agent.open as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toEqual({
      sessionFile: file,
    });

    controller.abort();
    await loop;
  });
});

describe("Coordinator system-origin delivery placement", () => {
  it("appends a system-origin turn to the current branch without invoking the classifier", async () => {
    const regs = createRegistrations();
    const classified: InboundMessage[] = [];
    // A stand-in boundary middleware that "classifies" only non-skip messages.
    regs.inboundMiddleware.push(async (message, _context, next) => {
      if (message.metadata.boundary !== "skip") classified.push(message);
      await next();
    });

    const session = createSession();
    const { coordinator } = makeCoordinator(db, createAgent(session), regs);
    coordinator.attachChannel(createChannel());

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    coordinator.submit(
      textMsg("scheduled task fired", { metadata: { origin: "system", boundary: "skip" } }),
    );
    await vi.waitFor(() => expect(session.prompt).toHaveBeenCalled());

    // The turn streamed to the trunk, but the classifier middleware never saw it.
    expect(classified).toEqual([]);

    controller.abort();
    await loop;
  });
});

describe("Coordinator.status", () => {
  it("routes status through the channel during a normal exchange", () => {
    const { coordinator } = makeCoordinator(db, createAgent(createSession()));
    const status = vi.fn();
    coordinator.attachChannel(createChannel({ status }));

    coordinator.status("Gathering context…");

    expect(status).toHaveBeenCalledWith("Gathering context…");
  });
});

describe("Coordinator.abortExchange", () => {
  it("aborts the active session's run", async () => {
    const session = createSession();
    const { coordinator } = makeCoordinator(db, createAgent(session));

    // No active trunk yet: should be a no-op.
    await coordinator.abortExchange();
    expect(session.abort).not.toHaveBeenCalled();

    coordinator.attachChannel(createChannel());
    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);
    coordinator.submit(textMsg("hi"));
    await vi.waitFor(() => expect(coordinator.activeTrunkSession()).not.toBeNull());

    await coordinator.abortExchange();
    expect(session.abort).toHaveBeenCalledTimes(1);

    controller.abort();
    await loop;
  });
});

describe("Coordinator.run shutdown sequence", () => {
  it("announces wrap-up but leaves the trunk open across shutdown", async () => {
    const session = createSession();
    const regs = createRegistrations();
    const ppCalls: string[] = [];
    regs.postProcessors.push({
      name: "finalizer",
      process: async () => {
        ppCalls.push("finalizer");
      },
    });

    const { coordinator, trunkState } = makeCoordinator(db, createAgent(session), regs);
    const shutdownStatus = vi.fn(async () => {});
    coordinator.attachChannel(createChannel({ shutdownStatus }));

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);
    coordinator.submit(textMsg("hi"));
    await vi.waitFor(() => expect(coordinator.activeTrunkSession()).not.toBeNull());

    controller.abort();
    await loop;

    expect(shutdownStatus).toHaveBeenCalledWith("Wrapping up the conversation…");
    expect(shutdownStatus).toHaveBeenCalledWith("Done");
    // Nor does it ask the successor to hand work on: only a restart writes that record.
    expect(trunkState.takeRestart()).toBeNull();
    // The persisted trunk pointer survives shutdown with no close pipeline, while the in-memory
    // session is torn down via disposeSession so per-session MCP subprocesses do not orphan.
    expect(ppCalls).toEqual([]);
    expect(coordinator.activeTrunkSession()).toBe(session);
    expect(session.dispose).toHaveBeenCalledTimes(1);
  });

  it("emits session_shutdown before dispose on coordinator shutdown while keeping the trunk pointer open", async () => {
    const events: string[] = [];
    const session = createSession({
      dispose: vi.fn(() => {
        events.push("dispose");
      }),
    });
    (session as unknown as Record<string, unknown>).extensionRunner = {
      hasHandlers: (type: string) => type === "session_shutdown",
      emit: vi.fn(async (event: { type: string; reason?: string }) => {
        events.push(`${event.type}:${event.reason}`);
      }),
    };

    const { coordinator, trunkState } = makeCoordinator(db, createAgent(session));
    coordinator.attachChannel(createChannel());

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);
    coordinator.submit(textMsg("hi"));
    await vi.waitFor(() => expect(coordinator.activeTrunkSession()).not.toBeNull());

    controller.abort();
    await loop;

    expect(events).toEqual(["session_shutdown:quit", "dispose"]);
    expect(trunkState.getActive()).not.toBeNull();
  });

  it("skips the wrap-up announcement when there is no active trunk", async () => {
    const session = createSession();
    const { coordinator } = makeCoordinator(db, createAgent(session));
    const shutdownStatus = vi.fn(async () => {});
    coordinator.attachChannel(createChannel({ shutdownStatus }));

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);
    controller.abort();
    await loop;

    expect(shutdownStatus).not.toHaveBeenCalled();
  });

  it("isolates a failing shutdown hook", async () => {
    const regs = createRegistrations();
    regs.shutdownHooks.push({
      name: "bad",
      hook: vi.fn().mockRejectedValue(new Error("hook boom")),
    });

    const { coordinator, log } = makeCoordinator(db, createAgent(createSession()), regs);
    coordinator.attachChannel(createChannel());

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);
    controller.abort();
    await loop;

    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ hook: "bad" }),
      "shutdown hook failed",
    );
  });
});

describe("Coordinator.run post-processing on close", () => {
  it("runs processors by phase over the trunk context", async () => {
    const regs = createRegistrations();
    const calls: string[] = [];
    const transcriptPaths: (string | null)[] = [];

    regs.postProcessors.push({
      name: "memory",
      phase: "main",
      process: async (ctx) => {
        calls.push("memory");
        transcriptPaths.push(ctx.transcriptPath);
      },
    });
    regs.postProcessors.push({
      name: "archive",
      phase: "finalize",
      process: async () => {
        calls.push("archive");
      },
    });

    const { coordinator, events } = makeCoordinator(db, createAgent(createSession()), regs);
    const postProcessed = vi.fn();
    events.on("session:post-processed", postProcessed);
    coordinator.attachChannel(createChannel());

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);
    coordinator.submit(textMsg("hi"));
    await vi.waitFor(() => expect(coordinator.activeTrunkSession()).not.toBeNull());

    // The trunk no longer closes on shutdown; drive the close via the nightly trigger instead.
    await coordinator.closeTrunkIfDue();

    expect(calls.indexOf("memory")).toBeLessThan(calls.indexOf("archive"));
    expect(transcriptPaths[0]).toBe("/tmp/trunk.jsonl");
    expect(postProcessed).toHaveBeenCalledTimes(1);

    controller.abort();
    await loop;
  });
});

describe("Coordinator lifecycle close visibility", () => {
  it("ends the lifecycle message at 'Trunk close failed' when a post-processor fails", async () => {
    const regs = createRegistrations();
    regs.postProcessors.push({
      name: "memory",
      phase: "main",
      statusLabel: "Processing memories",
      process: async () => {
        throw new Error("partial extraction");
      },
    });

    const lifecycleStatus = vi.fn(async () => {});
    const { coordinator } = makeCoordinator(db, createAgent(createSession()), regs);
    coordinator.attachChannel(createChannel({ lifecycleStatus }));

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);
    coordinator.submit(textMsg("hi"));
    await vi.waitFor(() => expect(coordinator.activeTrunkSession()).not.toBeNull());

    await coordinator.closeTrunkIfDue();

    expect(lifecycleStatus.mock.calls.map((c) => c[0])).toEqual([
      "Processing memories…",
      "Trunk close failed",
    ]);

    controller.abort();
    await loop;
  });

  it("does not route a transient close (default) to the lifecycle message", async () => {
    const regs = createRegistrations();
    regs.postProcessors.push({
      name: "memory",
      phase: "main",
      statusLabel: "Processing memories",
      process: async () => {},
    });

    const lifecycleStatus = vi.fn(async () => {});
    const status = vi.fn();
    const { coordinator } = makeCoordinator(db, createAgent(createSession()), regs);
    coordinator.attachChannel(createChannel({ lifecycleStatus, status }));

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);
    coordinator.submit(textMsg("hi"));
    await vi.waitFor(() => expect(coordinator.activeTrunkSession()).not.toBeNull());

    // closeTrunk() defaults to transient — the lazy-backstop path, reclaimed by a following exchange.
    await coordinator.closeTrunk();

    expect(lifecycleStatus).not.toHaveBeenCalled();
    // Progress still surfaces via the reclaimable status lead-in.
    expect(status).toHaveBeenCalledWith("Processing memories…");

    controller.abort();
    await loop;
  });
});

describe("renderPrompt media rendering", () => {
  it("appends an attachments block when the message carries media", async () => {
    const session = createSession();
    const { coordinator } = makeCoordinator(db, createAgent(session));
    coordinator.attachChannel(createChannel());

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    coordinator.submit(
      textMsg("look at this", {
        media: [
          { kind: "photo", path: "/tmp/a.png", description: "a cat" },
          { kind: "document", path: "/tmp/b.pdf" },
        ],
      }),
    );

    await vi.waitFor(() => expect(session.prompt).toHaveBeenCalled());

    const prompt = session.prompt.mock.calls[0]?.[0] as string;
    expect(prompt).toContain("<attachments>");
    expect(prompt).toContain("photo at /tmp/a.png — a cat");
    expect(prompt).toContain("document at /tmp/b.pdf");

    controller.abort();
    await loop;
  });
});

describe("Coordinator new-day close surfaces pipeline progress to the channel", () => {
  it("shows the close lead-in then per-processor progress on the active channel, before the response", async () => {
    const staleFile = join(dir, "yesterday.jsonl");
    await writeFile(staleFile, "");

    // Stale session opens for yesterday's file; a fresh session opens for today's new trunk.
    const staleSession = createSession({ sessionFile: staleFile });
    const todaySession = createSession({
      sessionFile: "/tmp/today.jsonl",
      messages: [{ role: "assistant", content: [{ type: "text", text: "good morning" }] }],
    });
    const agent = {
      open: vi.fn(async (options?: { sessionFile?: string }) =>
        options?.sessionFile === staleFile ? staleSession : todaySession,
      ),
    } as unknown as AgentManager;

    const regs = createRegistrations();
    regs.postProcessors.push({
      name: "memory-trunk-close",
      phase: "main",
      statusLabel: "Processing memories",
      process: async () => {},
    });
    regs.postProcessors.push({
      name: "transcript-archive",
      phase: "finalize",
      statusLabel: "Archiving transcript",
      process: async () => {},
    });

    const now = () => new Date("2026-06-15T10:00:00Z");
    const { coordinator, trunkState } = makeCoordinator(db, agent, regs, now);

    // Active pointer left on the previous day → the first message of the new day closes it.
    trunkState.promoteToActive({
      sessionFile: staleFile,
      day: "2026-06-14",
      openedAt: "2026-06-14T10:00:00Z",
    });

    const status = vi.fn();
    const respond = vi.fn(drainExchange);
    coordinator.attachChannel(createChannel({ status, respond }));

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    coordinator.submit(textMsg("good morning"));

    // The close runs and surfaces its progress before the response streams.
    await vi.waitFor(() => expect(respond).toHaveBeenCalled());

    expect(status).toHaveBeenNthCalledWith(1, "Closing yesterday's trunk…");
    expect(status).toHaveBeenNthCalledWith(2, "Processing memories…");
    expect(status).toHaveBeenNthCalledWith(3, "Archiving transcript…");

    controller.abort();
    await loop;
  });

  it("degrades gracefully when the channel has no status() — no throw, response still proceeds", async () => {
    const staleFile = join(dir, "yesterday.jsonl");
    await writeFile(staleFile, "");

    const staleSession = createSession({ sessionFile: staleFile });
    const todaySession = createSession();
    const agent = {
      open: vi.fn(async (options?: { sessionFile?: string }) =>
        options?.sessionFile === staleFile ? staleSession : todaySession,
      ),
    } as unknown as AgentManager;

    const regs = createRegistrations();
    regs.postProcessors.push({
      name: "memory-trunk-close",
      phase: "main",
      statusLabel: "Processing memories",
      process: async () => {},
    });

    const now = () => new Date("2026-06-15T10:00:00Z");
    const { coordinator, trunkState } = makeCoordinator(db, agent, regs, now);
    trunkState.promoteToActive({
      sessionFile: staleFile,
      day: "2026-06-14",
      openedAt: "2026-06-14T10:00:00Z",
    });

    // createChannel() with no status override → channel.status is undefined.
    const respond = vi.fn(drainExchange);
    coordinator.attachChannel(createChannel({ respond }));

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    coordinator.submit(textMsg("hi"));

    // No throw despite no status(); the response still proceeds.
    await vi.waitFor(() => expect(respond).toHaveBeenCalled());

    controller.abort();
    await loop;
  });
});

describe("Coordinator.closeTrunkIfDue (nightly close trigger)", () => {
  it("closes the trunk when one is active and idle", async () => {
    const session = createSession();
    const { coordinator } = makeCoordinator(db, createAgent(session));
    coordinator.attachChannel(createChannel());

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    // Open the trunk via a normal exchange, then let the loop go idle.
    coordinator.submit(textMsg("hello"));
    await vi.waitFor(() => expect(session.prompt).toHaveBeenCalled());

    await coordinator.closeTrunkIfDue();

    expect(session.dispose).toHaveBeenCalledTimes(1);
    // A second trigger is a no-op — the trunk is already closed.
    await coordinator.closeTrunkIfDue();
    expect(session.dispose).toHaveBeenCalledTimes(1);

    controller.abort();
    await loop;
  });

  it("is a no-op when no trunk has been opened", async () => {
    const session = createSession();
    const { coordinator } = makeCoordinator(db, createAgent(session));
    coordinator.attachChannel(createChannel());

    await coordinator.closeTrunkIfDue();

    expect(session.dispose).not.toHaveBeenCalled();
  });

  it("skips the close while an exchange is in flight", async () => {
    const session = createSession();

    let release: (() => void) | null = null;
    const channel = createChannel({
      respond: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      ),
    });

    const { coordinator } = makeCoordinator(db, createAgent(session));
    coordinator.attachChannel(channel);

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    coordinator.submit(textMsg("hello"));
    // Wait until the exchange is streaming (respond entered, not yet resolved).
    await vi.waitFor(() => expect(channel.respond).toHaveBeenCalled());

    await coordinator.closeTrunkIfDue();
    expect(session.dispose).not.toHaveBeenCalled();

    release?.();
    controller.abort();
    await loop;
  });

  it("surfaces the idle close on a persistent lifecycle message (no following exchange to reclaim a lead-in)", async () => {
    const session = createSession();
    const regs = createRegistrations();
    regs.postProcessors.push({
      name: "memory-trunk-close",
      phase: "main",
      statusLabel: "Processing memories",
      process: async () => {},
    });

    const { coordinator } = makeCoordinator(db, createAgent(session), regs);
    const lifecycleStatus = vi.fn(async () => {});
    coordinator.attachChannel(createChannel({ lifecycleStatus }));

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    // Open the trunk via a normal exchange, then let the loop go idle.
    coordinator.submit(textMsg("hello"));
    await vi.waitFor(() => expect(session.prompt).toHaveBeenCalled());

    await coordinator.closeTrunkIfDue();

    // The idle close surfaces on a dedicated lifecycle message — there is no following exchange to
    // reclaim a lead-in — opening fresh then editing through phases to a final "Trunk closed".
    expect(lifecycleStatus.mock.calls.map((c) => c[0])).toEqual([
      "Processing memories…",
      "Trunk closed",
    ]);
    expect(lifecycleStatus.mock.calls[0]?.[1]).toBe(true);
    expect(lifecycleStatus.mock.calls[1]?.[1]).toBe(false);
    expect(session.dispose).toHaveBeenCalledTimes(1);

    controller.abort();
    await loop;
  });

  it("holds a message arriving mid-close until the close settles — one pipeline, pointer survives", async () => {
    // The trunk's session file must exist on disk: without the hold, ensureTrunk→closeStaleActivePointer
    // would re-close it, and that path checks existsSync before starting a second pipeline.
    const trunkFile = join(dir, "trunk.jsonl");
    await writeFile(trunkFile, "");

    const session = createSession({ sessionFile: trunkFile });
    const agent = createAgent(session);

    const regs = createRegistrations();
    const processed: string[] = [];
    regs.exchangeProcessors.push({
      name: "rec",
      process: async (ctx) => {
        processed.push(ctx.userText);
      },
    });

    // A close-pipeline post-processor gated on its FIRST call, so the close stays in-flight long
    // enough for messages to arrive mid-close. A second invocation (the duplicate the bug would
    // spawn) resolves immediately so the unpatched run settles rather than hanging.
    let release: ((value?: undefined) => void) | null = null;
    let closeCalls = 0;
    const closeProcess = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          closeCalls += 1;
          if (closeCalls === 1) release = resolve;
          else resolve();
        }),
    );
    regs.postProcessors.push({ name: "gated-close", phase: "main", process: closeProcess });

    const now = () => new Date("2026-06-15T10:00:00Z");
    const { coordinator, trunkState } = makeCoordinator(db, agent, regs, now);
    coordinator.attachChannel(createChannel());

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    // Open today's trunk with a first message.
    coordinator.submit(textMsg("hello"));
    await vi.waitFor(() => expect(session.prompt).toHaveBeenCalledTimes(1));

    // Rewind the active pointer's day to yesterday. This is load-bearing: closeStaleActivePointer
    // closes only when pointer.day < today, so without it the lazy backstop would no-op and the race
    // would never be exercised.
    trunkState.setActive({
      sessionFile: trunkFile,
      day: "2026-06-14",
      openedAt: "2026-06-14T10:00:00Z",
    });

    // Fire the nightly close fire-and-forget (as the cron does); wait for it to be in-flight.
    const closeP = coordinator.closeTrunkIfDue();
    await vi.waitFor(() => expect(closeProcess).toHaveBeenCalledTimes(1));

    // Two messages arrive while the close is in flight. They must be HELD — not processed, and not
    // triggering a second close pipeline.
    coordinator.submit(textMsg("second"));
    coordinator.submit(textMsg("third"));
    expect(session.prompt).toHaveBeenCalledTimes(1); // still only "hello"

    // Let the close finish (pipeline + clearActive). The held messages then open the new trunk and
    // process in arrival order.
    release?.();
    await closeP;

    await vi.waitFor(() => expect(processed).toEqual(["hello", "second", "third"]));

    // Exactly one close pipeline ran and the new trunk's active pointer survived. Without the hold,
    // closeStaleActivePointer would have spawned a second close (closeProcess twice) and the late
    // close's clearActive() would have wiped the new trunk's pointer.
    expect(closeProcess).toHaveBeenCalledTimes(1);
    expect(trunkState.getActive()).not.toBeNull();
    expect(trunkState.getActive()?.day).toBe("2026-06-15");

    controller.abort();
    await loop;
  });

  it("does not drop or deadlock a held message when the in-flight close rejects", async () => {
    const trunkFile = join(dir, "trunk.jsonl");
    await writeFile(trunkFile, "");

    // dispose throws once (the first close rejects) then succeeds (the lazy-backstop retry closes).
    // dispose is a real throw point inside closeTrunkSession; on an empty session the collapse is
    // skipped, so no collapse harness is needed.
    const session = createSession({
      sessionFile: trunkFile,
      dispose: vi
        .fn()
        .mockImplementationOnce(() => {
          throw new Error("dispose boom");
        })
        .mockImplementation(() => {}),
    });
    const agent = createAgent(session);

    const processed: string[] = [];
    const regs = createRegistrations();
    regs.exchangeProcessors.push({
      name: "rec",
      process: async (ctx) => {
        processed.push(ctx.userText);
      },
    });

    const now = () => new Date("2026-06-15T10:00:00Z");
    const { coordinator, trunkState } = makeCoordinator(db, agent, regs, now);
    coordinator.attachChannel(createChannel());

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    coordinator.submit(textMsg("hello"));
    await vi.waitFor(() => expect(session.prompt).toHaveBeenCalledTimes(1));

    // Stale-day pointer so the lazy backstop retries the failed close (pointer.day < today).
    trunkState.setActive({
      sessionFile: trunkFile,
      day: "2026-06-14",
      openedAt: "2026-06-14T10:00:00Z",
    });

    // Fire the close fire-and-forget (it rejects); submit a message around the rejection. Whether the
    // message's ensureTrunk observes the close still in-flight (the rejection is caught + logged) or
    // already settled (closeInFlight null), the lazy backstop retries the close and the message must
    // not be dropped or deadlock the loop.
    const closeP = coordinator.closeTrunkIfDue();
    coordinator.submit(textMsg("after the failed close"));
    await closeP.catch(() => {});

    await vi.waitFor(() => expect(processed).toContain("after the failed close"));
    expect(trunkState.getActive()?.day).toBe("2026-06-15");

    controller.abort();
    await loop;
  });

  describe("at most one close pipeline per local day", () => {
    const CORDOBA = "America/Argentina/Cordoba"; // UTC-3 year-round

    interface Trunk {
      file: string;
      session: FakeSession;
    }

    interface Night {
      coordinator: Coordinator;
      trunkState: TrunkState;
      /** The trunk left over from an earlier day, when the process starts with one. */
      stale: Trunk | null;
      /** Trunks this process opened, in order. */
      trunks: Trunk[];
      /** User texts of the exchanges that ran, in order. */
      processed: string[];
      /** The attached channel's lifecycle message; each close ends it with one "Trunk closed" line. */
      lifecycleStatus: Mock<NonNullable<Channel["lifecycleStatus"]>>;
      /** The coordinator's logger, faked structurally. */
      log: Logger;
      pipelineRuns: () => number;
      /** The trunk this process last used `file` for: one it opened, or one it reopened. */
      trunkAt: (file: string) => Trunk | undefined;
      setClock: (iso: string) => void;
    }

    const makeTrunk = (file: string): Trunk => ({
      file,
      session: createSession({ sessionFile: file }),
    });

    /**
     * One process over the shared temp database, its clock starting at `at`. Every trunk gets its own
     * fake session and its own file on disk: recovery, the lazy backstop, and a same-day reopen all
     * check `existsSync` first, and a missing file is retired without running the pipeline.
     */
    const createNight = async (options: {
      timezone: string;
      at: string;
      /** Leaves a trunk of that day active when the process starts. */
      staleDay?: string;
    }): Promise<Night> => {
      let current = new Date(options.at);

      const byFile = new Map<string, Trunk>();
      const opened: Trunk[] = [];

      const agent = {
        open: vi.fn(async (openedBy?: { sessionFile?: string }) => {
          // Opened by file: this trunk's session, made on first sight for a trunk the process did not
          // open itself (a stale one, or one reopened after a restart).
          const file = openedBy?.sessionFile;

          if (file != null) {
            const trunk = byFile.get(file) ?? makeTrunk(file);

            byFile.set(file, trunk);
            return trunk.session;
          }

          const trunk = makeTrunk(join(dir, `trunk-${opened.length + 1}.jsonl`));

          await writeFile(trunk.file, "");
          byFile.set(trunk.file, trunk);
          opened.push(trunk);

          return trunk.session;
        }),
      } as unknown as AgentManager;

      const processed: string[] = [];
      let pipelineRuns = 0;

      const regs = createRegistrations();
      regs.exchangeProcessors.push({
        name: "rec",
        process: async (ctx) => {
          processed.push(ctx.userText);
        },
      });
      regs.postProcessors.push({
        name: "count-close",
        phase: "main",
        process: async () => {
          pipelineRuns += 1;
        },
      });

      const lifecycleStatus = vi.fn<NonNullable<Channel["lifecycleStatus"]>>(async () => {});
      const { coordinator, trunkState, log } = makeCoordinator(
        db,
        agent,
        regs,
        () => current,
        options.timezone,
      );

      let stale: Trunk | null = null;

      if (options.staleDay != null) {
        stale = makeTrunk(join(dir, "yesterday.jsonl"));
        await writeFile(stale.file, "");
        byFile.set(stale.file, stale);
        trunkState.promoteToActive({
          sessionFile: stale.file,
          day: options.staleDay,
          openedAt: options.at,
        });
      }

      return {
        coordinator,
        trunkState,
        stale,
        trunks: opened,
        processed,
        lifecycleStatus,
        log,
        pipelineRuns: () => pipelineRuns,
        trunkAt: (file) => byFile.get(file),
        setClock: (iso) => {
          current = new Date(iso);
        },
      };
    };

    /** How many "Trunk closed" lines reached the channel's lifecycle message: one per close that ran. */
    const closedMessages = (night: Night): number =>
      night.lifecycleStatus.mock.calls.filter(([text]) => text === "Trunk closed").length;

    /**
     * Attach the channel with the observable lifecycle message and run the coordinator loop until the
     * returned stop aborts and awaits it.
     */
    const start = (night: Night): (() => Promise<void>) => {
      night.coordinator.attachChannel(createChannel({ lifecycleStatus: night.lifecycleStatus }));

      const controller = new AbortController();
      const loop = night.coordinator.run(controller.signal);

      return async () => {
        controller.abort();
        await loop;
      };
    };

    /**
     * Send a message and wait until its exchange has fully settled. `exchanging` clears a few
     * microtasks after the processors record the text; the macrotask wait makes that explicit instead
     * of relying on when the poll observed the record. A tick that lands first is skipped by the idle
     * guard, which would let a skip case pass with the once-a-day guard removed.
     */
    const say = async (night: Night, text: string): Promise<void> => {
      night.coordinator.submit(textMsg(text));
      // A fake exchange settles within a millisecond or so; the 50 ms default poll would only park
      // the case. Same wait for the same condition, same 1000 ms timeout.
      await vi.waitFor(() => expect(night.processed).toContain(text), { interval: 1 });
      await new Promise((resolve) => setTimeout(resolve, 0));
    };

    /** Move the clock to `at`, then fire the nightly cron. */
    const tick = async (night: Night, at: string): Promise<void> => {
      night.setClock(at);
      await night.coordinator.closeTrunkIfDue();
    };

    it("skips the close when a trunk already closed today — the trunk opened after it closes the next night", async () => {
      // The night of 2026-11-28 in Córdoba: an upgrade restart at 01:10 recovers yesterday's trunk,
      // a message at 01:26 opens today's, and the 04:00 cron must not close that one too.
      const night = await createNight({
        timezone: CORDOBA,
        at: "2026-11-28T04:10:00Z",
        staleDay: "2026-11-27",
      });

      // 01:10: startup recovery closes yesterday's trunk, before any channel is attached.
      await night.coordinator.recoverStaleTrunks();
      expect(night.stale?.session.dispose).toHaveBeenCalledTimes(1);

      const stop = start(night);

      // 01:26: the next message opens a fresh trunk for today.
      night.setClock("2026-11-28T04:26:00Z");
      await say(night, "still up");
      const live = night.trunks[0];
      expect(night.trunkState.getActive()?.sessionFile).toBe(live?.file);
      // The recovery's own lifecycle message, buffered until the channel attached.
      await vi.waitFor(() => expect(closedMessages(night)).toBe(1));

      // 04:00: skipped — today's pipeline already ran at 01:10.
      await tick(night, "2026-11-28T07:00:00Z");

      expect(live?.session.dispose).not.toHaveBeenCalled();
      expect(night.pipelineRuns()).toBe(1);
      expect(night.trunkState.getActive()?.sessionFile).toBe(live?.file);
      expect(closedMessages(night)).toBe(1);

      // 04:00 the next night: the trunk closes there, so its branches are extracted.
      await tick(night, "2026-11-29T07:00:00Z");

      expect(live?.session.dispose).toHaveBeenCalledTimes(1);
      expect(night.pipelineRuns()).toBe(2);
      expect(closedMessages(night)).toBe(2);
      expect(night.trunkState.getActive()).toBeNull();

      await stop();
    });

    it("keeps skipping at the nightly hour after a restart between the early close and the cron", async () => {
      // Process 1: the early close at 01:11, then the trunk opened after it at 01:26.
      const first = await createNight({
        timezone: "UTC",
        at: "2026-06-15T01:11:00Z",
        staleDay: "2026-06-14",
      });
      await first.coordinator.recoverStaleTrunks();
      const stopFirst = start(first);
      first.setClock("2026-06-15T01:26:00Z");
      await say(first, "before the restart");
      const live = first.trunks[0];
      await stopFirst();

      // Process 2 (02:00): nothing of process 1 is in memory, only the database is shared.
      const second = await createNight({ timezone: "UTC", at: "2026-06-15T02:00:00Z" });
      await second.coordinator.recoverStaleTrunks();
      const stopSecond = start(second);
      await say(second, "after the restart");

      // The same trunk reopened, on a session this process made for the file.
      const reopened = second.trunkAt(live?.file ?? "");
      expect(reopened).toBeDefined();
      expect(second.trunks).toEqual([]);

      await tick(second, "2026-06-15T04:00:00Z");

      expect(reopened?.session.dispose).not.toHaveBeenCalled();
      expect(second.pipelineRuns()).toBe(0);
      expect(second.trunkState.getActive()?.sessionFile).toBe(live?.file);

      await stopSecond();
    });

    it("closes a trunk opened earlier the same night when no trunk closed today", async () => {
      // After a quiet day the first message at 01:26 opens a trunk that the 04:00 cron closes that
      // same night: the rule is keyed on a recorded close, not on how old the trunk is.
      const night = await createNight({ timezone: "UTC", at: "2026-06-15T01:26:00Z" });
      const stop = start(night);
      await say(night, "first message of the day");
      const live = night.trunks[0];

      await tick(night, "2026-06-15T04:00:00Z");

      expect(live?.session.dispose).toHaveBeenCalledTimes(1);
      expect(night.pipelineRuns()).toBe(1);

      await stop();
    });

    it("closes at the nightly hour when the last close was on the previous day (recovery after downtime)", async () => {
      // Down over the 04:00 tick; started at 09:00, recovery closes yesterday's trunk then.
      const night = await createNight({
        timezone: "UTC",
        at: "2026-06-14T09:00:00Z",
        staleDay: "2026-06-13",
      });
      await night.coordinator.recoverStaleTrunks();
      const stop = start(night);
      night.setClock("2026-06-14T10:00:00Z");
      await say(night, "a full day of conversation");
      const live = night.trunks[0];

      // The next night's tick is the first one due for this trunk, 19 hours after the recovery close.
      await tick(night, "2026-06-15T04:00:00Z");

      expect(live?.session.dispose).toHaveBeenCalledTimes(1);
      expect(night.pipelineRuns()).toBe(2);

      await stop();
    });

    it("compares the close's local date in the configured timezone (an evening close is the previous day's at the next 04:00 tick)", async () => {
      // 21:00 on the 28th in Córdoba.
      const night = await createNight({ timezone: CORDOBA, at: "2026-11-29T00:00:00Z" });
      const stop = start(night);
      await say(night, "that evening");
      const evening = night.trunks[0];

      // 22:00 on the 28th locally is already 01:00 UTC on the 29th.
      night.setClock("2026-11-29T01:00:00Z");
      await night.coordinator.closeTrunk();
      expect(evening?.session.dispose).toHaveBeenCalledTimes(1);

      // 22:30: the conversation continues on a new trunk.
      night.setClock("2026-11-29T01:30:00Z");
      await say(night, "later that evening");
      const later = night.trunks[1];

      // 04:00 on the 29th locally (07:00 UTC). By UTC the 22:00 close is on the 29th, the tick's own
      // date; in the configured zone it is the 28th's close, and this tick is the first one due.
      await tick(night, "2026-11-29T07:00:00Z");

      expect(later?.session.dispose).toHaveBeenCalledTimes(1);
      expect(night.pipelineRuns()).toBe(2);

      await stop();
    });

    it("counts a lazy stale-day close — the same day's nightly cron is skipped", async () => {
      const night = await createNight({
        timezone: "UTC",
        at: "2026-06-15T02:00:00Z",
        staleDay: "2026-06-14",
      });
      const stop = start(night);

      // The first message finds yesterday's trunk still active and closes it lazily before opening
      // today's.
      await say(night, "hello");
      const live = night.trunks[0];
      expect(night.stale?.session.dispose).toHaveBeenCalledTimes(1);
      expect(night.pipelineRuns()).toBe(1);

      await tick(night, "2026-06-15T04:00:00Z");

      expect(live?.session.dispose).not.toHaveBeenCalled();
      expect(night.pipelineRuns()).toBe(1);
      expect(night.trunkState.getActive()?.sessionFile).toBe(live?.file);

      await stop();
    });

    it("treats a close record that cannot be read as a date as none — and the close overwrites it", async () => {
      const night = await createNight({ timezone: "UTC", at: "2026-06-15T04:00:00Z" });
      night.trunkState.recordClose("not a date");
      const stop = start(night);
      await say(night, "hello");
      const live = night.trunks[0];

      // Without the guard the tick throws: an invalid date cannot be formatted as a local day.
      await night.coordinator.closeTrunkIfDue();

      expect(live?.session.dispose).toHaveBeenCalledTimes(1);
      expect(night.pipelineRuns()).toBe(1);
      // Self-healing: the close wrote a readable record over the unreadable one.
      expect(night.trunkState.getLastCloseAt()).toBe("2026-06-15T04:00:00.000Z");
      // Never a silent fallback.
      expect(night.log.warn).toHaveBeenCalledTimes(1);
      expect(night.log.warn).toHaveBeenCalledWith(
        { lastCloseAt: "not a date" },
        "last trunk close record is unreadable — treated as none",
      );

      await stop();
    });
  });
});

describe("Coordinator decision-header forwarding (DLT-181)", () => {
  it("forwards a metadata decisionHeader to channel.respond (turn-scoped, read fresh)", async () => {
    const regs = createRegistrations();
    regs.inboundMiddleware.push(async (message, _context, next) => {
      message.metadata.decisionHeader = {
        label: "📌 Checkpoint set",
        note: "main line parked",
        rollbackable: true,
      };
      await next();
    });

    const session = createSession();
    const { coordinator } = makeCoordinator(db, createAgent(session), regs);
    const respond = vi.fn(drainExchange);
    coordinator.attachChannel(createChannel({ respond }));

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    coordinator.submit(textMsg("hi"));
    await vi.waitFor(() => expect(respond).toHaveBeenCalled());

    const exchange = respond.mock.calls[0]?.[0];
    expect(exchange.header).toEqual({
      label: "📌 Checkpoint set",
      note: "main line parked",
      rollbackable: true,
    });

    controller.abort();
    await loop;
  });

  it("passes no header when the middleware sets none", async () => {
    const regs = createRegistrations();
    regs.inboundMiddleware.push(async (_m, _c, next) => {
      await next();
    });

    const session = createSession();
    const { coordinator } = makeCoordinator(db, createAgent(session), regs);
    const respond = vi.fn(drainExchange);
    coordinator.attachChannel(createChannel({ respond }));

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    coordinator.submit(textMsg("hi"));
    await vi.waitFor(() => expect(respond).toHaveBeenCalled());

    expect(respond.mock.calls[0]?.[0].header).toBeUndefined();

    controller.abort();
    await loop;
  });

  it("drops a malformed decisionHeader rather than forwarding it", async () => {
    const regs = createRegistrations();
    regs.inboundMiddleware.push(async (message, _context, next) => {
      message.metadata.decisionHeader = { label: 123 }; // missing/invalid note
      await next();
    });

    const session = createSession();
    const { coordinator } = makeCoordinator(db, createAgent(session), regs);
    const respond = vi.fn(drainExchange);
    coordinator.attachChannel(createChannel({ respond }));

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    coordinator.submit(textMsg("hi"));
    await vi.waitFor(() => expect(respond).toHaveBeenCalled());

    expect(respond.mock.calls[0]?.[0].header).toBeUndefined();

    controller.abort();
    await loop;
  });
});

describe("Coordinator deferred restart (restart_self / upgrade_self)", () => {
  it("completes the exchange, runs held deliveries as one notification turn, then exits without re-execing mid-exchange", async () => {
    const session = createSession();
    const regs = createRegistrations();
    const processed: string[] = [];
    regs.exchangeProcessors.push({
      name: "rolling",
      process: async (ctx) => {
        processed.push(ctx.userText);
      },
    });

    const { coordinator } = makeCoordinator(db, createAgent(session), regs);
    const deliver = vi.fn(async () => {});
    const shutdownStatus = vi.fn(async () => {});
    // A stand-in for the Restarter thunk — the coordinator must NOT call it (app.ts does, after
    // teardown). Throwing lets a test confirm it was never reached during the exchange.
    const restart = vi.fn(() => {
      throw new Error("__restart__");
    });
    // A shutdown hook (as the notifications router registers) pushes what it is still holding.
    regs.shutdownHooks.push({
      name: "flush",
      hook: () => {
        coordinator.deliver({ text: "hooked notice", tier: "low" });
      },
    });

    const turns: InboundMessage[] = [];
    coordinator.attachChannel(
      createChannel({
        deliver,
        shutdownStatus,
        respond: vi.fn(async (exchange: Exchange) => {
          if (turns.length === 0) {
            // The agent's restart_self/upgrade_self tool runs during the exchange and requests a
            // deferred restart (as app.requestRestart → coordinator.requestRestart would).
            coordinator.requestRestart(restart);
            // A held delivery arriving mid-exchange is held (exchanging=true gates the queue flush).
            coordinator.deliver({ text: "a held notification" });
          }
          turns.push(exchange.message);
          for await (const _ of exchange.events) {
            // drain the streamed response to completion
          }
        }),
      }),
    );

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    coordinator.submit(textMsg("restart please"));

    // The requesting exchange completed, the queue ran as the loop's second and last turn, and
    // the loop exited for the deferred restart.
    await loop;

    // The restarter was NOT invoked by the coordinator — only app.ts consumes it after teardown.
    expect(restart).not.toHaveBeenCalled();
    expect(coordinator.consumeRestartRequest()).toBe(restart);

    // The whole queue reached the agent as one system-origin turn, tier-ordered — the exchange
    // processors saw it too — and nothing was rendered to the channel.
    expect(turns).toHaveLength(2);
    expect(turns[1]?.metadata).toMatchObject({ origin: "system", boundary: "skip" });
    expect(processed).toHaveLength(2);
    const digest = String(processed[1]);
    expect(digest.indexOf("a held notification")).toBeGreaterThanOrEqual(0);
    expect(digest.indexOf("a held notification")).toBeLessThan(digest.indexOf("hooked notice"));
    expect(deliver).not.toHaveBeenCalled();

    // The restart was announced on the shutdown surface (vs the plain-shutdown wording).
    expect(shutdownStatus).toHaveBeenCalledWith("Restarting Tachikoma…");
    expect(shutdownStatus).toHaveBeenCalledWith("Restarting now…");
  });

  it("steers a user message into the final turn", async () => {
    const session = createSession();
    const { coordinator } = makeCoordinator(db, createAgent(session));
    const restart = vi.fn(() => {
      throw new Error("__restart__");
    });
    let exchanges = 0;

    coordinator.attachChannel(
      createChannel({
        respond: vi.fn(async (exchange: Exchange) => {
          exchanges += 1;
          if (exchanges === 1) {
            coordinator.requestRestart(restart);
            coordinator.deliver({ text: "a held notification" });
          } else {
            // The person types while the final turn runs: it is their last chance before the
            // process is replaced, so the message is folded in rather than dropped with the inbox.
            coordinator.submit(textMsg("one more thing"));
          }
          await drainExchange(exchange);
        }),
      }),
    );

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);
    coordinator.submit(textMsg("restart please"));
    await loop;

    expect(exchanges).toBe(2);
    expect(session.steer).toHaveBeenCalledWith("one more thing");
  });

  it("records the live trunk for the successor before the re-exec", async () => {
    const session = createSession({ sessionFile: "/tmp/live.jsonl" });
    const { coordinator, trunkState, log } = makeCoordinator(
      db,
      createAgent(session),
      createRegistrations(),
      () => new Date("2026-12-10T01:53:40Z"),
    );
    coordinator.attachChannel(
      createChannel({
        respond: vi.fn(async (exchange: Exchange) => {
          // restart_self / upgrade_self ran during the exchange.
          coordinator.requestRestart(() => {
            throw new Error("__restart__");
          });
          await drainExchange(exchange);
        }),
      }),
    );

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);
    coordinator.submit(textMsg("restart please"));
    await loop;

    // The drain records the trunk the restart leaves live, for the successor's recovery to consume.
    expect(trunkState.takeRestart()).toEqual({
      sessionFile: "/tmp/live.jsonl",
      requestedAt: "2026-12-10T01:53:40.000Z",
    });
    expect(log.info).toHaveBeenCalledWith(
      { sessionFile: "/tmp/live.jsonl", day: "2026-12-10" },
      "restart requested with a live trunk",
    );
    // The pointer is left in place as before: the trunk is not closed here.
    expect(trunkState.getActive()?.sessionFile).toBe("/tmp/live.jsonl");
  });

  it("records no restart when no trunk is live at the drain", async () => {
    const { coordinator, trunkState } = makeCoordinator(db, createAgent(createSession()));
    const restart = vi.fn(() => {
      throw new Error("__restart__");
    });
    coordinator.requestRestart(restart);
    coordinator.attachChannel(createChannel());

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);
    controller.abort();
    await loop;

    // Nothing was under way, so there is nothing to hand on; the restart itself still goes ahead.
    expect(trunkState.takeRestart()).toBeNull();
    expect(coordinator.consumeRestartRequest()).toBe(restart);
  });

  it("does not process a later message once a restart is pending", async () => {
    const session = createSession();
    const regs = createRegistrations();
    const processed: string[] = [];
    regs.exchangeProcessors.push({
      name: "rolling",
      process: async (ctx) => {
        processed.push(ctx.userText);
      },
    });

    const { coordinator } = makeCoordinator(db, createAgent(session), regs);
    const restart = vi.fn(() => {
      throw new Error("__restart__");
    });
    coordinator.attachChannel(
      createChannel({
        respond: vi.fn(async (exchange: Exchange) => {
          coordinator.requestRestart(restart);
          // A message arriving after the restart was requested (system origin → enqueued, not steered).
          coordinator.submit(textMsg("too late", { metadata: { origin: "system" } }));
          for await (const _ of exchange.events) {
            // drain
          }
        }),
      }),
    );

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    coordinator.submit(textMsg("first"));
    await loop;

    // Only the first exchange ran; "too late" was dropped (the restart broke the loop).
    expect(processed).toEqual(["first"]);
    expect(coordinator.consumeRestartRequest()).toBe(restart);
  });
});

/**
 * Fake session whose `prompt()` drives `subscribe` listeners through a scripted sequence of raw
 * pi session events (e.g. `agent_start`, retries, text deltas) before resolving or rejecting.
 */
const scriptedSession = (
  script: (emit: (event: unknown) => void, promptText: string) => Promise<void> | void,
  overrides: Partial<FakeSession> = {},
): FakeSession => {
  const listeners = new Set<(event: unknown) => void>();

  return createSession({
    subscribe: vi.fn((listener: (event: unknown) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
    prompt: vi.fn(async (promptText: string) => {
      await script((event) => {
        for (const listener of listeners) listener(event);
      }, promptText);
    }),
    ...overrides,
  });
};

describe("generation status", () => {
  it("always emits a generation status via Coordinator.status() on agent_start even with no prior preparation status", async () => {
    const session = scriptedSession((emit) => {
      emit({ type: "agent_start" });
      emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "hi" } });
    });

    const { coordinator, events } = makeCoordinator(
      db,
      createAgent(session),
      createRegistrations(),
      () => new Date(),
      "UTC",
      { random: () => 0 },
    );

    const busStatuses: string[] = [];
    events.on<{ text: string }>("status", ({ text }) => {
      busStatuses.push(text);
    });

    const channelStatuses: string[] = [];
    let finished = false;
    coordinator.attachChannel(
      createChannel({
        status: vi.fn((text: string) => {
          channelStatuses.push(text);
        }),
        respond: vi.fn(async (exchange: Exchange) => {
          await drainExchange(exchange);
          finished = true;
        }),
      }),
    );

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    coordinator.submit(textMsg("hello"));
    await vi.waitFor(() => expect(finished).toBe(true), { interval: 1 });

    // Even without boundary/skill preparation, the first entry of DEFAULT_GENERATING_STATUSES fires
    // through both the EventBus and channel.status().
    expect(channelStatuses).toEqual([DEFAULT_GENERATING_STATUSES[0]]);
    expect(busStatuses).toEqual([DEFAULT_GENERATING_STATUSES[0]]);

    controller.abort();
    await loop;
  });

  it("emits the generation status after prior preparation statuses including middleware and stale-trunk close", async () => {
    const staleFile = join(dir, "stale-gen.jsonl");
    await writeFile(staleFile, "");

    const staleSession = createSession({ sessionFile: staleFile });
    const todaySession = scriptedSession(
      (emit) => {
        emit({ type: "agent_start" });
      },
      { sessionFile: "/tmp/today-gen.jsonl" },
    );
    const agent = {
      open: vi.fn(async (options?: { sessionFile?: string }) =>
        options?.sessionFile === staleFile ? staleSession : todaySession,
      ),
    } as unknown as AgentManager;

    const regs = createRegistrations();
    const statuses: string[] = [];
    regs.inboundMiddleware.push(async (_message, _ctx, next) => {
      coordinator.status("Starting a new topic");
      await next();
    });

    const { coordinator, trunkState } = makeCoordinator(
      db,
      agent,
      regs,
      () => new Date("2026-06-15T10:00:00Z"),
      "UTC",
      { generatingStatuses: ["Crafting reply…"], random: () => 0 },
    );
    trunkState.promoteToActive({
      sessionFile: staleFile,
      day: "2026-06-14",
      openedAt: "2026-06-14T10:00:00Z",
    });

    let finished = false;
    coordinator.attachChannel(
      createChannel({
        status: vi.fn((text: string) => {
          statuses.push(text);
        }),
        respond: vi.fn(async (exchange: Exchange) => {
          await drainExchange(exchange);
          finished = true;
        }),
      }),
    );

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    coordinator.submit(textMsg("good morning"));
    await vi.waitFor(() => expect(finished).toBe(true), { interval: 1 });

    expect(statuses).toEqual([
      "Closing yesterday's trunk…",
      "Starting a new topic",
      "Crafting reply…",
    ]);

    controller.abort();
    await loop;
  });

  it("picks from configured custom statuses via random, trims entries, drops blanks, and clamps random() === 1", async () => {
    const picks = [0, 0.5, 1];
    let pickIndex = 0;
    const session = scriptedSession((emit) => {
      emit({ type: "agent_start" });
    });

    const { coordinator, log } = makeCoordinator(
      db,
      createAgent(session),
      createRegistrations(),
      () => new Date(),
      "UTC",
      {
        generatingStatuses: ["  Alpha_1…  ", "", "   ", "Beta *2*…", "Gamma…"],
        random: () => picks[pickIndex++] ?? 0,
      },
    );

    const statuses: string[] = [];
    let exchanges = 0;
    coordinator.attachChannel(
      createChannel({
        status: vi.fn((text: string) => {
          statuses.push(text);
        }),
        respond: vi.fn(async (exchange: Exchange) => {
          await drainExchange(exchange);
          exchanges += 1;
        }),
      }),
    );

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    coordinator.submit(textMsg("one"));
    coordinator.submit(textMsg("two"));
    coordinator.submit(textMsg("three"));
    await vi.waitFor(() => expect(exchanges).toBe(3), { interval: 1 });

    // 0 → first entry, 0.5 → middle entry, 1 → clamped to last entry (never undefined).
    expect(statuses).toEqual(["Alpha_1…", "Beta *2*…", "Gamma…"]);
    expect(log.warn).not.toHaveBeenCalled();

    controller.abort();
    await loop;
  });

  it("warns at construction and falls back to defaults when generatingStatuses is empty or all blank", async () => {
    for (const configured of [[], ["", "   "]]) {
      const session = scriptedSession((emit) => {
        emit({ type: "agent_start" });
      });

      const { coordinator, log } = makeCoordinator(
        db,
        createAgent(session),
        createRegistrations(),
        () => new Date(),
        "UTC",
        { generatingStatuses: configured, random: () => 0 },
      );

      expect(log.warn).toHaveBeenCalledWith(
        { configured },
        "no usable generating status line — using the defaults",
      );

      const statuses: string[] = [];
      let finished = false;
      coordinator.attachChannel(
        createChannel({
          status: vi.fn((text: string) => {
            statuses.push(text);
          }),
          respond: vi.fn(async (exchange: Exchange) => {
            await drainExchange(exchange);
            finished = true;
          }),
        }),
      );

      const controller = new AbortController();
      const loop = coordinator.run(controller.signal);

      coordinator.submit(textMsg("hi"));
      await vi.waitFor(() => expect(finished).toBe(true), { interval: 1 });

      expect(statuses).toEqual([DEFAULT_GENERATING_STATUSES[0]]);

      controller.abort();
      await loop;
    }
  });

  it("emits once per exchange and does not re-emit on a continued run's second agent_start", async () => {
    const session = scriptedSession((emit) => {
      emit({ type: "agent_start" });
      emit({ type: "turn_start" });
      emit({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: "Partial" },
      });
      emit({ type: "auto_retry_start" });
      // pi continues the run after a retry with a second agent_start.
      emit({ type: "agent_start" });
      emit({ type: "turn_start" });
      emit({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", delta: "Complete" },
      });
    });

    const { coordinator } = makeCoordinator(
      db,
      createAgent(session),
      createRegistrations(),
      () => new Date(),
      "UTC",
      { generatingStatuses: ["Generating response…"] },
    );

    const statuses: string[] = [];
    let finished = false;
    coordinator.attachChannel(
      createChannel({
        status: vi.fn((text: string) => {
          statuses.push(text);
        }),
        respond: vi.fn(async (exchange: Exchange) => {
          await drainExchange(exchange);
          finished = true;
        }),
      }),
    );

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    coordinator.submit(textMsg("hi"));
    await vi.waitFor(() => expect(finished).toBe(true), { interval: 1 });

    expect(statuses).toEqual(["Generating response…"]);

    controller.abort();
    await loop;
  });

  it("does not emit a generation status when prompt rejects or ends before agent_start", async () => {
    const rejectingSession = scriptedSession(() => {
      throw new Error("no API key");
    });
    const commandSession = scriptedSession(() => {
      // Handled pi extension command (e.g. /reload): resolves with no agent_start.
    });

    for (const session of [rejectingSession, commandSession]) {
      const { coordinator } = makeCoordinator(
        db,
        createAgent(session),
        createRegistrations(),
        () => new Date(),
        "UTC",
        { generatingStatuses: ["Generating response…"] },
      );

      const status = vi.fn();
      let finished = false;
      coordinator.attachChannel(
        createChannel({
          status,
          respond: vi.fn(async (exchange: Exchange) => {
            await drainExchange(exchange);
            finished = true;
          }),
        }),
      );

      const controller = new AbortController();
      const loop = coordinator.run(controller.signal);

      coordinator.submit(textMsg("hi"));
      await vi.waitFor(() => expect(finished).toBe(true), { interval: 1 });

      expect(status).not.toHaveBeenCalled();

      controller.abort();
      await loop;
    }
  });

  it("does not emit a generation status for handled commands, bare pending-input prompts, or steered messages", async () => {
    const gate = Promise.withResolvers<void>();
    const session = scriptedSession(async (emit) => {
      emit({ type: "agent_start" });
      await gate.promise;
    });

    const regs = createRegistrations();
    regs.inboundMiddleware.push(async (message, _ctx, next) => {
      if (message.text === "/handled") {
        message.metadata.handled = true;
        return;
      }
      await next();
    });

    const { coordinator } = makeCoordinator(
      db,
      createAgent(session),
      regs,
      () => new Date(),
      "UTC",
      { generatingStatuses: ["Generating response…"] },
    );

    const status = vi.fn();
    const deliver = vi.fn(async () => {});
    const exchangeStarted = Promise.withResolvers<void>();
    let finished = false;
    coordinator.attachChannel(
      createChannel({
        status,
        deliver,
        respond: vi.fn(async (exchange: Exchange) => {
          exchangeStarted.resolve();
          await drainExchange(exchange);
          finished = true;
        }),
      }),
    );

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    // 1. Bare /new enters pending-input (never reaches handle() → no generation status).
    coordinator.submit(textMsg("/new"));
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ immediate: true }));
    // Cancel pending-input with a handled slash command (short-circuits before streamPrompt).
    coordinator.submit(textMsg("/handled"));
    // 2. Real exchange: emits once; a mid-exchange steered message must not emit a second one.
    coordinator.submit(textMsg("real turn"));
    await exchangeStarted.promise;
    coordinator.submit(textMsg("steered redirect"));
    expect(session.steer).toHaveBeenCalledWith("steered redirect");
    gate.resolve();
    await vi.waitFor(() => expect(finished).toBe(true), { interval: 1 });

    expect(status).toHaveBeenCalledTimes(1);
    expect(status).toHaveBeenCalledWith("Generating response…");

    controller.abort();
    await loop;
  });

  it("routes the generation status to channel.status() (not shutdownStatus()) for system-origin digests and the final restart turn", async () => {
    const session = scriptedSession((emit) => {
      emit({ type: "agent_start" });
    });

    const { coordinator } = makeCoordinator(
      db,
      createAgent(session),
      createRegistrations(),
      () => new Date("2026-06-15T10:00:00Z"),
      "UTC",
      { generatingStatuses: ["Generating response…"] },
    );
    const restart = vi.fn(() => {
      throw new Error("__restart__");
    });

    const status = vi.fn();
    const shutdownStatus = vi.fn(async () => {});
    let exchanges = 0;

    coordinator.attachChannel(
      createChannel({
        status,
        shutdownStatus,
        respond: vi.fn(async (exchange: Exchange) => {
          exchanges += 1;
          if (exchanges === 1) {
            // Queue a normal notification for the final turn before the restart.
            coordinator.requestRestart(restart);
            coordinator.deliver({ text: "digest before restart", tier: "normal" });
          }
          await drainExchange(exchange);
        }),
      }),
    );

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    // System-origin digest turn (exchange 1) triggers restart + final notification turn (exchange 2).
    coordinator.submit(
      textMsg("system digest", { metadata: { origin: "system", boundary: "skip" } }),
    );
    await loop;

    expect(exchanges).toBe(2);
    expect(status).toHaveBeenCalledTimes(2);
    expect(status).toHaveBeenNthCalledWith(1, "Generating response…");
    expect(status).toHaveBeenNthCalledWith(2, "Generating response…");
    expect(shutdownStatus).not.toHaveBeenCalledWith("Generating response…");
  });
});
