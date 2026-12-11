import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentManager } from "../src/agent/manager.ts";
import type { Channel, Delivery, Exchange } from "../src/channels/types.ts";
import { Coordinator } from "../src/coordinator.ts";
import { type AppDatabase, createDatabase, runMigrations } from "../src/db/index.ts";
import { KeyValueState } from "../src/db/state.ts";
import type { InboundMessage } from "../src/domain/message.ts";
import { EventBus } from "../src/events.ts";
import { createRegistrations, type Registrations } from "../src/extensions/registrations.ts";
import type { Logger } from "../src/log.ts";
import { TrunkState } from "../src/sessions/trunk.ts";

const createFakeLog = () => {
  const log = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() };
  return Object.assign(log, { child: () => log }) as unknown as Logger;
};

const createChannel = (delivered: Delivery[]): Channel => ({
  name: "test",
  start: vi.fn(),
  respond: vi.fn(async (exchange: Exchange) => {
    for await (const _ of exchange.events) {
      // drain
    }
  }),
  deliver: vi.fn(async (delivery: Delivery) => {
    delivered.push(delivery);
  }),
  stop: vi.fn(),
});

const fakeSession = () => ({
  sessionFile: "/tmp/trunk.jsonl",
  dispose: vi.fn(),
  messages: [],
  subscribe: () => () => {},
  prompt: vi.fn().mockResolvedValue(undefined),
  sessionManager: { getEntries: () => [], getLeafId: () => null, getBranch: () => [] },
});

const noopAgent = { open: vi.fn() } as unknown as AgentManager;

const createRunnableAgent = () =>
  ({
    open: vi.fn().mockResolvedValue(fakeSession()),
  }) as unknown as AgentManager;

const agentOver = (session: ReturnType<typeof fakeSession>) =>
  ({ open: vi.fn().mockResolvedValue(session) }) as unknown as AgentManager;

const makeCoordinator = (
  db: AppDatabase,
  agent: AgentManager,
  regs: Registrations = createRegistrations(),
  now: () => Date = () => new Date(),
  finalTurnTimeoutMs?: number,
) => {
  const log = createFakeLog();
  const trunkState = new TrunkState(new KeyValueState(db, "trunk"));
  const coordinator = new Coordinator(
    trunkState,
    agent,
    regs,
    new EventBus(log),
    log,
    "UTC",
    now,
    undefined,
    finalTurnTimeoutMs,
  );

  return { coordinator, trunkState, log };
};

let db: AppDatabase;
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "tachi-coordinator-delivery-"));
  db = createDatabase(join(dir, "test.db"));
  runMigrations(db);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Coordinator background delivery", () => {
  it("renders an immediate command ack straight to the channel, bypassing the queue", () => {
    const { coordinator } = makeCoordinator(db, noopAgent);

    const delivered: Delivery[] = [];
    coordinator.attachChannel(createChannel(delivered));
    const submitSpy = vi.spyOn(coordinator, "submit");

    coordinator.deliver({ text: "🆕 Started a fresh topic.", immediate: true });

    expect(delivered).toEqual([{ text: "🆕 Started a fresh topic.", immediate: true }]);
    expect(submitSpy).not.toHaveBeenCalled();
  });

  it("holds a delivery while no trunk is live, then drains once a trunk opens", async () => {
    const { coordinator } = makeCoordinator(db, createRunnableAgent());
    coordinator.attachChannel(createChannel([]));
    const submitSpy = vi.spyOn(coordinator, "submit");

    // No run loop started → no trunk live yet. The delivery must be held, not flushed.
    coordinator.deliver({ text: "task done", tier: "normal" });
    expect(submitSpy).not.toHaveBeenCalled();

    // Start the loop: the first delivery is itself the first event of the day → opens a trunk and
    // drains as one system-origin turn.
    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    await vi.waitFor(() => expect(submitSpy).toHaveBeenCalledTimes(1));
    const message = submitSpy.mock.calls[0]?.[0];
    expect(message?.metadata).toMatchObject({ origin: "system", boundary: "skip" });
    expect(message?.text).toContain("task done");

    controller.abort();
    await loop;
  });

  it("opens a new trunk for a background delivery arriving after a close", async () => {
    const agent = createRunnableAgent();
    const { coordinator } = makeCoordinator(db, agent);
    coordinator.attachChannel(createChannel([]));

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);

    // First delivery opens the trunk and drains.
    coordinator.deliver({ text: "first", tier: "normal" });
    await vi.waitFor(() =>
      expect((agent.open as ReturnType<typeof vi.fn>).mock.calls.length).toBeGreaterThanOrEqual(1),
    );

    controller.abort();
    await loop;

    // Shutdown does not close the trunk — it persists for the next process to reopen.
    expect(coordinator.activeTrunkSession()).not.toBeNull();
  });

  it("drains items queued during shutdown to the channel as one tier-ordered digest", async () => {
    const regs = createRegistrations();
    const { coordinator } = makeCoordinator(db, noopAgent, regs);

    const delivered: Delivery[] = [];
    coordinator.attachChannel(createChannel(delivered));
    const submitSpy = vi.spyOn(coordinator, "submit");

    regs.shutdownHooks.push({
      name: "emit",
      hook: () => {
        coordinator.deliver({ text: "info notice", tier: "low" });
        coordinator.deliver({ text: "urgent notice", tier: "urgent" });
        coordinator.deliver({ text: "warning notice", tier: "normal" });
      },
    });

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);
    controller.abort();
    await loop;

    expect(submitSpy).not.toHaveBeenCalled();
    expect(delivered).toHaveLength(1);

    const digest = delivered[0]?.text ?? "";
    expect(digest.indexOf("urgent notice")).toBeLessThan(digest.indexOf("warning notice"));
    expect(digest.indexOf("warning notice")).toBeLessThan(digest.indexOf("info notice"));
  });
});

describe("Coordinator restart drain", () => {
  /** A stand-in for the Restarter thunk — app.ts consumes it after teardown, never the coordinator. */
  const restartThunk = () =>
    vi.fn(() => {
      throw new Error("__restart__");
    });

  const message = (text: string): InboundMessage => ({
    text,
    channel: "test",
    receivedAt: new Date(),
    media: [],
    metadata: {},
  });

  /** Where a case stands in a restart: `call` is the 1-based number of the exchange being rendered. */
  interface RestartStep {
    exchange: Exchange;
    call: number;
    coordinator: Coordinator;
    controller: AbortController;
  }

  /**
   * Runs one deferred restart to the end: the exchange numbered `requestOn` asks for it, and every
   * later exchange is the queue's final turn. `step` runs inside each `respond`, before its stream
   * is drained, so a case can deliver, submit or raise a status line at that point.
   */
  const runRestart = async (
    step: (context: RestartStep) => void | Promise<void> = () => {},
    options: {
      requestOn?: number;
      session?: ReturnType<typeof fakeSession>;
      now?: () => Date;
      finalTurnTimeoutMs?: number;
      channel?: Partial<Channel>;
      /** The exchange whose rendering throws. */
      failOn?: number;
      /** Registers a shutdown hook, which runs once the loop is already shutting down. */
      onShutdown?: (coordinator: Coordinator) => void;
    } = {},
  ) => {
    const controller = new AbortController();
    const session = options.session ?? fakeSession();
    const regs = createRegistrations();
    const { coordinator, log } = makeCoordinator(
      db,
      agentOver(session),
      regs,
      options.now,
      options.finalTurnTimeoutMs,
    );
    const restart = restartThunk();
    const delivered: Delivery[] = [];
    const turns: Exchange[] = [];

    coordinator.attachChannel({
      ...options.channel,
      name: "test",
      start: vi.fn(),
      stop: vi.fn(),
      respond: vi.fn(async (exchange: Exchange) => {
        const call = turns.length + 1;
        if (call === (options.requestOn ?? 1)) coordinator.requestRestart(restart);
        await step({ exchange, call, coordinator, controller });
        turns.push(exchange);
        if (call === options.failOn) throw new Error("renderer down");
        for await (const _ of exchange.events) {
          // drain
        }
      }),
      deliver: vi.fn(async (delivery: Delivery) => {
        delivered.push(delivery);
      }),
    } satisfies Channel);

    if (options.onShutdown != null) {
      const register = options.onShutdown;
      regs.shutdownHooks.push({ name: "case", hook: () => register(coordinator) });
    }

    const loop = coordinator.run(controller.signal);
    coordinator.submit(message("restart please"));
    await loop;

    return { coordinator, session, delivered, turns, restart, log };
  };

  it("runs no extra turn and renders no queue content when a restart finds nothing undelivered", async () => {
    const { session, delivered } = await runRestart();

    expect(session.prompt).toHaveBeenCalledTimes(1);
    expect(delivered).toEqual([]);
  });

  it("carries an item the queue flushed at the end of the exchange that requested the restart into the final turn", async () => {
    let current = new Date("2026-12-10T01:50:00Z");

    const { session, delivered, turns } = await runRestart(
      ({ call, coordinator }) => {
        if (call !== 1) return;
        coordinator.deliver({ text: "urgent notice", tier: "urgent" });
        // The exchange outlasts the Urgent tier's max-hold, so the queue flushes just as it ends —
        // a digest that used to sit in an inbox the restart never read again.
        current = new Date("2026-12-10T01:52:01Z");
      },
      { now: () => current },
    );

    expect(session.prompt).toHaveBeenCalledTimes(2);
    expect(session.prompt.mock.calls[1]?.[0]).toContain("urgent notice");
    expect(turns[1]?.message.metadata).toMatchObject({ origin: "system", boundary: "skip" });
    expect(delivered).toEqual([]);
  });

  it("carries a digest waiting in the inbox behind the exchange that requested the restart", async () => {
    let current = new Date("2026-12-10T01:50:00Z");

    const { session, delivered } = await runRestart(
      ({ call, coordinator }) => {
        if (call !== 1) return;
        // A message that waits for the next exchange, then an overdue notice flushed as this one
        // ends: the digest lands behind the message, whose own exchange asks for the restart.
        coordinator.submit(message("/queue later"));
        coordinator.deliver({ text: "urgent notice", tier: "urgent" });
        current = new Date("2026-12-10T01:52:01Z");
      },
      { requestOn: 2, now: () => current },
    );

    expect(session.prompt.mock.calls.map(([prompt]) => prompt)).toEqual([
      "restart please",
      "later",
      expect.stringContaining("urgent notice"),
    ]);
    expect(delivered).toEqual([]);
  });

  it("renders a delivery that arrives during the final turn and runs no second turn", async () => {
    const { session, delivered, turns } = await runRestart(({ call, coordinator }) => {
      if (call === 1) coordinator.deliver({ text: "first notice", tier: "low" });
      if (call === 2) coordinator.deliver({ text: "late notice", tier: "low" });
    });

    expect(turns).toHaveLength(2);
    expect(session.prompt.mock.calls[1]?.[0]).toContain("first notice");
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.text).toContain("late notice");
  });

  it("aborts a final turn that exceeds the bound and renders its items to the channel", async () => {
    let release: (() => void) | undefined;
    // The final turn's run never finishes on its own; only an abort ends it.
    const session = {
      ...fakeSession(),
      prompt: vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              release = resolve;
            }),
        ),
      abort: vi.fn(() => {
        release?.();
        return Promise.resolve();
      }),
    };

    const { delivered, log } = await runRestart(
      ({ call, coordinator }) => {
        if (call === 1) coordinator.deliver({ text: "a slow notice", tier: "low" });
      },
      { session, finalTurnTimeoutMs: 20 },
    );

    expect(session.abort).toHaveBeenCalledTimes(1);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.text).toContain("a slow notice");
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ timeoutMs: 20 }),
      expect.stringContaining("timed out"),
    );
  });

  it("stops waiting at the bound even when the aborted run never settles", async () => {
    const session = {
      ...fakeSession(),
      prompt: vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockImplementationOnce(() => new Promise<void>(() => undefined)),
      // A run that ignores its abort: neither the prompt nor the abort itself ever settles, and
      // the restart must still go ahead.
      abort: vi.fn(() => new Promise<void>(() => undefined)),
    };

    const { delivered } = await runRestart(
      ({ call, coordinator }) => {
        if (call === 1) coordinator.deliver({ text: "a wedged notice", tier: "low" });
      },
      { session, finalTurnTimeoutMs: 20 },
    );

    expect(session.abort).toHaveBeenCalledTimes(1);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.text).toContain("a wedged notice");
  });

  it("logs the failure of a final turn abandoned at the bound", async () => {
    const session = {
      ...fakeSession(),
      prompt: vi
        .fn()
        .mockResolvedValueOnce(undefined)
        .mockImplementationOnce(() => new Promise<void>(() => undefined)),
      abort: vi.fn(() => new Promise<void>(() => undefined)),
    };

    const { log } = await runRestart(
      async ({ call, coordinator }) => {
        if (call === 1) coordinator.deliver({ text: "a held notice", tier: "low" });
        if (call === 2) {
          // The abandoned turn fails only once the bound has already passed.
          await new Promise<void>((_resolve, reject) => {
            setTimeout(() => reject(new Error("late failure")), 60);
          });
        }
      },
      { session, finalTurnTimeoutMs: 20 },
    );

    // Its items were rendered at the bound; the late failure itself must not vanish silently.
    await vi.waitFor(() =>
      expect(log.warn).toHaveBeenCalledWith(
        expect.anything(),
        "final turn before the restart failed after it was abandoned",
      ),
    );
  });

  it("renders the queue when the final turn fails and still hands over the restart", async () => {
    const { coordinator, delivered, restart, log } = await runRestart(
      ({ call, coordinator }) => {
        if (call === 1) coordinator.deliver({ text: "a held notice", tier: "low" });
      },
      { failOn: 2 },
    );

    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.text).toContain("a held notice");
    expect(coordinator.consumeRestartRequest()).toBe(restart);
    expect(log.error).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining("final turn before the restart failed"),
    );
  });

  it("renders an immediate delivery held at a restart instead of running it as a turn", async () => {
    const { session, delivered } = await runRestart(
      ({ call, coordinator }) => {
        if (call === 1) coordinator.deliver({ text: "a held notice", tier: "low" });
      },
      {
        onShutdown: (coordinator) => {
          // Command UI that arrives once the loop is already shutting down is held with the queue.
          coordinator.deliver({ text: "🆕 Started a fresh topic.", immediate: true });
        },
      },
    );

    expect(session.prompt).toHaveBeenCalledTimes(2);
    expect(session.prompt.mock.calls[1]?.[0]).toContain("a held notice");
    expect(session.prompt.mock.calls[1]?.[0]).not.toContain("Started a fresh topic");
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.text).toContain("Started a fresh topic");
  });

  it("keeps status on the channel's status surface during the final turn", async () => {
    const status = vi.fn();
    const shutdownStatus = vi.fn(async (_text: string) => {});

    await runRestart(
      ({ call, coordinator }) => {
        if (call === 1) coordinator.deliver({ text: "a held notice", tier: "low" });
        if (call === 2) coordinator.status("Gathering context…");
      },
      // Both surfaces exist, as on Telegram: without `shutdownStatus` the line would reach
      // `status()` even with the routing fix removed.
      { channel: { status, shutdownStatus } },
    );

    expect(status).toHaveBeenCalledWith("Gathering context…");
    expect(shutdownStatus.mock.calls.map(([text]) => text)).toEqual([
      "Restarting Tachikoma…",
      "Restarting now…",
    ]);
  });

  it("does not render a digest that already ran", async () => {
    const session = fakeSession();
    const { coordinator } = makeCoordinator(db, agentOver(session));
    const delivered: Delivery[] = [];
    coordinator.attachChannel(createChannel(delivered));

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);
    coordinator.deliver({ text: "a notice", tier: "low" });

    // With no exchange yet the queue is idle: the notice opened the trunk and ran as its own turn.
    await vi.waitFor(() => expect(session.prompt).toHaveBeenCalledTimes(1));

    controller.abort();
    await loop;

    expect(delivered).toEqual([]);
  });

  it("renders a dispatched-but-unrun digest at a plain shutdown instead of dropping it", async () => {
    let current = new Date("2026-12-10T01:50:00Z");
    const session = fakeSession();
    const { coordinator } = makeCoordinator(
      db,
      agentOver(session),
      createRegistrations(),
      () => current,
    );
    const delivered: Delivery[] = [];
    const controller = new AbortController();

    coordinator.attachChannel({
      ...createChannel(delivered),
      respond: vi.fn(async () => {
        coordinator.deliver({ text: "urgent notice", tier: "urgent" });
        current = new Date("2026-12-10T01:52:01Z");
        // The shutdown lands before the exchange unwinds: its end flushes a digest that the
        // exiting loop never gets to run.
        controller.abort();
      }),
    });

    const loop = coordinator.run(controller.signal);
    coordinator.submit(message("hi"));
    await loop;

    expect(session.prompt).toHaveBeenCalledTimes(1);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.text).toContain("urgent notice");
  });

  it("renders the queue without a turn when no trunk is live at a restart", async () => {
    const session = fakeSession();
    const { coordinator } = makeCoordinator(db, agentOver(session));
    const delivered: Delivery[] = [];
    coordinator.attachChannel(createChannel(delivered));

    const controller = new AbortController();
    const loop = coordinator.run(controller.signal);
    // No exchange ever ran, so no trunk is live when the restart takes the loop down. Nothing may
    // await between these three calls: the parked loop has to exit before it opens a trunk for
    // the delivery.
    coordinator.requestRestart(restartThunk());
    coordinator.deliver({ text: "a held notice", tier: "low" });
    controller.abort();
    await loop;

    expect(session.prompt).not.toHaveBeenCalled();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.text).toContain("a held notice");
  });
});
