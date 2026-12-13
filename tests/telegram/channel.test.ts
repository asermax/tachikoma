import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Bot, GrammyError, HttpError } from "grammy";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ChannelRuntime } from "../../src/channels/types.ts";
import type { AgentEvent } from "../../src/domain/agent-events.ts";
import { textMessage } from "../../src/domain/message.ts";
import { packCallbackData } from "../../src/extensions/telegram/buttons.ts";
import {
  BOT_COMMANDS,
  type RecordDetails,
  STOP_ACKNOWLEDGEMENT,
  STOP_COMMAND,
  TelegramChannel,
  type TelegramChannelOptions,
  UNRESOLVED_REACTION_NOTICE,
  UNRESOLVED_REPLY_HINT,
} from "../../src/extensions/telegram/channel.ts";
import { toTelegramEntities } from "../../src/extensions/telegram/entities.ts";
import { MultiSelectRegistry } from "../../src/extensions/telegram/multiselect.ts";
import type { Logger } from "../../src/log.ts";

/** The literal display text the channel produces for a given markdown input. */
const rendered = (markdown: string): string => toTelegramEntities(markdown).text;

const fakeLog = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  child: vi.fn(),
} as unknown as Logger;

interface ApiCall {
  type: "send" | "edit" | "delete" | "copy" | "action";
  messageId?: number;
  text?: string;
}

type UpdateHandler = (ctx: unknown) => Promise<void> | void;

interface MessageRouting {
  treeEntryId: string;
  branchId: string;
}

/**
 * A ledger row the fake store serves — routing plus the quote-recovery metadata seeds (R18/R19).
 * Omitted flags default the way the real store does: in-conversation, bottom of its direction
 * (tests that seed a bare routing behave like the pre-ledger bottom-of-conversation row).
 */
interface LedgerRow extends MessageRouting {
  label?: string | null;
  inConversation?: boolean;
  isLatestInConversation?: boolean;
}

interface RecordedMessage {
  messageId: string;
  routing: MessageRouting;
  direction: "incoming" | "outgoing";
  details?: RecordDetails;
}

const makeChannel = (overrides: Partial<TelegramChannelOptions> = {}) => {
  const handlers = new Map<string, UpdateHandler>();
  const calls: ApiCall[] = [];
  let next = 0;

  const recorded: RecordedMessage[] = [];
  const mappings = new Map<string, LedgerRow>();
  // The trunk routing for the message being produced/received: live leaf entry + live branch id.
  const routing = {
    current: { treeEntryId: "entry-1", branchId: "topic-1" } as MessageRouting | null,
  };

  const store = {
    record: vi.fn(
      (
        messageId: string,
        value: MessageRouting,
        direction: "incoming" | "outgoing",
        details?: RecordDetails,
      ) => {
        recorded.push({ messageId, routing: value, direction, details });
        mappings.set(messageId, { ...value, ...details });
      },
    ),
    resolve: vi.fn((messageId: string) => {
      const row = mappings.get(messageId);
      if (row == null) return null;

      return { treeEntryId: row.treeEntryId, branchId: row.branchId, label: row.label ?? null };
    }),
    // Store semantics: an unrecorded row is never the bottom; seeded flags default to
    // in-conversation and bottom-of-direction (a bare routing = the pre-ledger bottom row).
    isConversationBottom: vi.fn((messageId: string) => {
      const row = mappings.get(messageId);
      return row != null && (row.inConversation ?? true) && (row.isLatestInConversation ?? true);
    }),
  };

  const api = {
    sendMessage: vi.fn(async (_chat: number, text: string, _other?: unknown) => {
      calls.push({ type: "send", text });
      next += 1;
      return { message_id: next };
    }),
    copyMessage: vi.fn(async (_chat: number, _fromChat: number, messageId: number) => {
      calls.push({ type: "copy", messageId });
      next += 1;
      return { message_id: next };
    }),
    editMessageText: vi.fn(
      async (_chat: number, messageId: number, text: string, _other?: unknown) => {
        calls.push({ type: "edit", messageId, text });
        return true;
      },
    ),
    deleteMessage: vi.fn(async (_chat: number, messageId: number) => {
      calls.push({ type: "delete", messageId });
      return true;
    }),
    sendChatAction: vi.fn(async () => {
      calls.push({ type: "action" });
      return true;
    }),
    setMyCommands: vi.fn(async () => true),
    getFile: vi.fn(async () => ({ file_path: "documents/file.bin" })),
    editMessageReplyMarkup: vi.fn(async () => true),
    pinChatMessage: vi.fn(async () => true),
    unpinChatMessage: vi.fn(async () => true),
    setMessageReaction: vi.fn(async () => true),
  };

  let errorHandler: (boundary: { error: unknown }) => void = () => {};
  let running = false;
  const startCalls: unknown[] = [];

  const bot = {
    api,
    token: "token",
    on: (event: string, handler: UpdateHandler) => handlers.set(event, handler),
    catch: (handler: (boundary: { error: unknown }) => void) => {
      errorHandler = handler;
    },
    init: async () => {},
    start: async (opts: unknown) => {
      startCalls.push(opts);
    },
    isRunning: () => running,
    stop: vi.fn(async () => {
      running = false;
    }),
  } as unknown as Bot;

  const stop = vi.fn(async () => {});
  const submit = vi.fn();
  const runtime: ChannelRuntime = { log: fakeLog, submit };
  const multiSelects = new MultiSelectRegistry();

  const channel = new TelegramChannel(bot, {
    chatId: 42,
    allowMedia: false,
    pushNotifications: false,
    pushNotificationMinSeconds: 0,
    mediaDir: join(tmpdir(), "media-test"),
    stop,
    store,
    multiSelects,
    currentRouting: () => routing.current,
    ...overrides,
  });

  const dispatchText = async (
    text: string,
    messageId = 1,
    replyTo?: { message_id: number; text?: string },
  ) => {
    const handler = handlers.get("message");
    if (handler == null) throw new Error("message handler not registered");

    await handler({
      chat: { id: 42 },
      message: { message_id: messageId, text, reply_to_message: replyTo },
    });
  };

  const dispatchReaction = async (
    messageId: number,
    emoji: string,
    userId = 42,
    chatId = 42,
    oldEmoji: string | null = null,
  ) => {
    const handler = handlers.get("message_reaction");
    if (handler == null) throw new Error("message_reaction handler not registered");

    await handler({
      chat: { id: chatId },
      messageReaction: {
        message_id: messageId,
        user: { id: userId },
        new_reaction: [{ type: "emoji", emoji }],
        old_reaction: oldEmoji == null ? [] : [{ type: "emoji", emoji: oldEmoji }],
      },
    });
  };

  const dispatchMessage = async (message: Record<string, unknown>, chatId = 42) => {
    const handler = handlers.get("message");
    if (handler == null) throw new Error("message handler not registered");

    await handler({ chat: { id: chatId }, message });
  };

  const dispatchCallback = async (
    overrides: {
      data?: string;
      fromId?: number;
      messageId?: number | null;
      answer?: () => Promise<unknown>;
    } = {},
  ) => {
    const handler = handlers.get("callback_query:data");
    if (handler == null) throw new Error("callback_query:data handler not registered");

    await handler({
      answerCallbackQuery: overrides.answer ?? (async () => true),
      callbackQuery: {
        from: { id: overrides.fromId ?? 42 },
        data: overrides.data ?? "",
        message:
          overrides.messageId === null ? undefined : { message_id: overrides.messageId ?? 5 },
      },
    });
  };

  return {
    channel,
    api,
    calls,
    stop,
    submit,
    runtime,
    multiSelects,
    dispatchText,
    dispatchReaction,
    dispatchMessage,
    dispatchCallback,
    store,
    recorded,
    mappings,
    routing,
    triggerError: (error: unknown) => errorHandler({ error }),
    startCalls,
    setRunning: (value: boolean) => {
      running = value;
    },
    botStop: bot.stop,
  };
};

async function* stream(events: AgentEvent[]): AsyncGenerator<AgentEvent> {
  // agent_start is always the first event — it signals that before_agent_start
  // handlers have settled and the renderer should be initialized.
  yield { kind: "agent_start" };
  for (const event of events) yield event;
}

const pushableStream = () => {
  const queue: AgentEvent[] = [{ kind: "agent_start" }];
  let closed = false;
  let notify: (() => void) | null = null;

  const wake = () => {
    notify?.();
    notify = null;
  };

  const events = (async function* () {
    while (true) {
      const event = queue.shift();

      if (event != null) {
        yield event;
        continue;
      }

      if (closed) return;

      await new Promise<void>((resolve) => {
        notify = resolve;
      });
    }
  })();

  return {
    events,
    push: (event: AgentEvent) => {
      queue.push(event);
      wake();
    },
    end: () => {
      closed = true;
      wake();
    },
  };
};

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("/stop interception", () => {
  it("aborts the exchange and acknowledges without submitting", async () => {
    const { channel, stop, submit, runtime, dispatchText, calls } = makeChannel();
    await channel.start(runtime);

    await dispatchText(STOP_COMMAND);

    expect(stop).toHaveBeenCalledTimes(1);
    expect(submit).not.toHaveBeenCalled();
    expect(calls).toEqual([{ type: "send", text: STOP_ACKNOWLEDGEMENT }]);
  });

  it("matches /stop after trimming but not as a prefix", async () => {
    const { channel, stop, submit, runtime, dispatchText } = makeChannel();
    await channel.start(runtime);

    await dispatchText("  /stop  ");
    expect(stop).toHaveBeenCalledTimes(1);

    await dispatchText("/stop everything please");
    expect(stop).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({ text: "/stop everything please" }),
    );
  });

  it("still acknowledges when the abort call fails", async () => {
    const { channel, runtime, dispatchText, calls } = makeChannel({
      stop: vi.fn(async () => {
        throw new Error("no run in flight");
      }),
    });
    await channel.start(runtime);

    await dispatchText(STOP_COMMAND);

    expect(calls).toEqual([{ type: "send", text: STOP_ACKNOWLEDGEMENT }]);
  });
});

describe("respond streaming", () => {
  it("bakes a tool marker between text segments and finalizes the full content", async () => {
    const { channel, runtime, calls } = makeChannel();
    await channel.start(runtime);

    await channel.respond({
      message: textMessage("telegram", "hi"),
      events: stream([
        { kind: "text", text: "Hello." },
        {
          kind: "tool-start",
          toolCallId: "t1",
          toolName: "read",
          args: { path: "/a/b/notes.md" },
        },
        { kind: "text", text: "Done." },
        { kind: "result", stopReason: "done" },
      ]),
    });

    const messageCalls = calls.filter((call) => call.type !== "action");
    expect(messageCalls).toEqual([
      { type: "send", text: rendered("Hello.\n\n_🔧 Reading /a/b/notes.md_") },
      {
        type: "edit",
        messageId: 1,
        text: rendered("Hello.\n\n_🔧 Reading `notes.md`_\n\nDone."),
      },
    ]);
    expect(channel.lastOutboundMessageId).toBe(1);
  });

  it("starts the text after a further turn on a new paragraph, in one message", async () => {
    const { channel, runtime, calls } = makeChannel();
    await channel.start(runtime);

    // A steered message was consumed mid-exchange: the adapter announces the turn it opened.
    await channel.respond({
      message: textMessage("telegram", "hi"),
      events: stream([
        { kind: "text", text: "Before the steer." },
        { kind: "turn-start" },
        { kind: "text", text: "After it." },
        { kind: "result", stopReason: "done" },
      ]),
    });

    const messageCalls = calls.filter((call) => call.type !== "action");
    expect(messageCalls).toEqual([
      { type: "send", text: rendered("Before the steer.\n\nAfter it.") },
    ]);
    expect(channel.lastOutboundMessageId).toBe(1);
  });

  it("shows only the retried answer when pi regenerates a turn", async () => {
    const { channel, runtime, calls } = makeChannel();
    await channel.start(runtime);

    await channel.respond({
      message: textMessage("telegram", "hi"),
      events: stream([
        { kind: "text", text: "Partial an" },
        { kind: "status", text: "Provider hiccup — retrying…" },
        { kind: "turn-start", retry: true },
        { kind: "text", text: "Complete answer." },
        { kind: "result", stopReason: "done" },
      ]),
    });

    const messageCalls = calls.filter((call) => call.type !== "action");
    expect(messageCalls).toEqual([
      { type: "send", text: rendered("Partial an\n\n_Provider hiccup — retrying…_") },
      { type: "edit", messageId: 1, text: "Complete answer." },
    ]);
  });

  it("renders a tool-separated turn exactly as before when its turn-start arrives", async () => {
    const { channel, runtime, calls } = makeChannel();
    await channel.start(runtime);

    // pi announces the turn that follows a tool result too; the baked marker already separates it.
    await channel.respond({
      message: textMessage("telegram", "hi"),
      events: stream([
        { kind: "text", text: "Hello." },
        {
          kind: "tool-start",
          toolCallId: "t1",
          toolName: "read",
          args: { path: "/a/b/notes.md" },
        },
        { kind: "turn-start" },
        { kind: "text", text: "Done." },
        { kind: "result", stopReason: "done" },
      ]),
    });

    const messageCalls = calls.filter((call) => call.type !== "action");
    expect(messageCalls).toEqual([
      { type: "send", text: rendered("Hello.\n\n_🔧 Reading /a/b/notes.md_") },
      {
        type: "edit",
        messageId: 1,
        text: rendered("Hello.\n\n_🔧 Reading `notes.md`_\n\nDone."),
      },
    ]);
  });

  it("keeps the header above both texts and fires one push when a turn boundary follows", async () => {
    const { channel, runtime, calls } = makeChannel({ pushNotifications: true });
    await channel.start(runtime);

    await channel.respond({
      message: textMessage("telegram", "hi"),
      events: stream([
        { kind: "text", text: "Before." },
        { kind: "turn-start" },
        { kind: "text", text: "After." },
        { kind: "result", stopReason: "done" },
      ]),
      header: { label: "📌 Checkpoint set", note: "parked", rollbackable: true },
    });

    // The header surfaces first, the finalized message holds it above both separated texts, and the
    // completion push copies that one message (id 2) and deletes the streamed original.
    const messageCalls = calls.filter((call) => call.type !== "action");
    expect(messageCalls).toEqual([
      { type: "send", text: rendered("_📌 Checkpoint set — parked_") },
      {
        type: "edit",
        messageId: 1,
        text: rendered("_📌 Checkpoint set — parked_\n\nBefore.\n\nAfter."),
      },
      { type: "copy", messageId: 1 },
      { type: "delete", messageId: 1 },
    ]);
    expect(channel.lastOutboundMessageId).toBe(2);
  });

  it("keeps submitting inbound messages while a response is streaming", async () => {
    const { channel, runtime, submit, dispatchText } = makeChannel();
    await channel.start(runtime);

    const { events, push, end } = pushableStream();
    const responding = channel.respond({ message: textMessage("telegram", "hi"), events });

    push({ kind: "text", text: "Working…" });
    await settle();

    await dispatchText("actually, focus on the tests");
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({ text: "actually, focus on the tests" }),
    );

    end();
    await responding;
  });
});

describe("respond push notification", () => {
  it("copy-deletes the finalized message to fire one push when pushNotifications is on", async () => {
    const { channel, runtime, calls } = makeChannel({ pushNotifications: true });
    await channel.start(runtime);

    await channel.respond({
      message: textMessage("telegram", "hi"),
      events: stream([
        { kind: "text", text: "Hello." },
        { kind: "result", stopReason: "done" },
      ]),
    });

    // The streamed message (id 1) is finalized, then copied (id 2) and deleted,
    // so the fresh copy fires the push the in-place edit never could.
    expect(calls).toContainEqual({ type: "copy", messageId: 1 });
    expect(calls).toContainEqual({ type: "delete", messageId: 1 });
    expect(channel.lastOutboundMessageId).toBe(2);
  });

  it("does not copy-delete when pushNotifications is off", async () => {
    const { channel, runtime, calls } = makeChannel({ pushNotifications: false });
    await channel.start(runtime);

    await channel.respond({
      message: textMessage("telegram", "hi"),
      events: stream([
        { kind: "text", text: "Hello." },
        { kind: "result", stopReason: "done" },
      ]),
    });

    expect(calls.filter((call) => call.type === "copy")).toEqual([]);
    expect(channel.lastOutboundMessageId).toBe(1);
  });

  it("records the copied outbound id (the streamed id leaves no ledger row)", async () => {
    const { channel, runtime, recorded } = makeChannel({ pushNotifications: true });
    await channel.start(runtime);

    await channel.respond({
      message: inboundWith("hi", 7),
      events: stream([
        { kind: "text", text: "Hello" },
        { kind: "result", stopReason: "done" },
      ]),
    });

    // The push copy (id 2) replaces the streamed final chunk (id 1, deleted): the ledger
    // records the surviving copy under the chunk's text, and the deleted id leaves no row.
    expect(recorded).toContainEqual({
      messageId: "2",
      routing: { treeEntryId: "entry-1", branchId: "topic-1" },
      direction: "outgoing",
      details: { label: "Hello" },
    });
    expect(recorded.find((row) => row.messageId === "1")).toBeUndefined();
  });

  it("records both ids when the copy succeeds but the delete fails", async () => {
    const { channel, runtime, recorded, api } = makeChannel({ pushNotifications: true });
    await channel.start(runtime);
    api.deleteMessage.mockRejectedValueOnce(new Error("message to delete not found"));

    await channel.respond({
      message: inboundWith("hi", 7),
      events: stream([
        { kind: "text", text: "Hello" },
        { kind: "result", stopReason: "done" },
      ]),
    });

    // The delete failed: the streamed original (id 1) and the push copy (id 2) are both
    // live in the chat, so the ledger records both under the chunk's text (the copy last
    // — it is the conversation's bottom) and a reaction on either resolves.
    expect(recorded).toContainEqual({
      messageId: "1",
      routing: { treeEntryId: "entry-1", branchId: "topic-1" },
      direction: "outgoing",
      details: { label: "Hello" },
    });
    expect(recorded).toContainEqual({
      messageId: "2",
      routing: { treeEntryId: "entry-1", branchId: "topic-1" },
      direction: "outgoing",
      details: { label: "Hello" },
    });
  });

  it("keeps the streamed message when the copy fails", async () => {
    const { channel, runtime, api, calls } = makeChannel({ pushNotifications: true });
    await channel.start(runtime);
    api.copyMessage.mockRejectedValue(new Error("copy not allowed"));

    await channel.respond({
      message: textMessage("telegram", "hi"),
      events: stream([
        { kind: "text", text: "Hello." },
        { kind: "result", stopReason: "done" },
      ]),
    });

    // Copy failed: no delete, the streamed message (id 1) stands, no push.
    expect(calls.filter((call) => call.type === "delete")).toEqual([]);
    expect(channel.lastOutboundMessageId).toBe(1);
  });

  it("skips the push for a quick turn under the duration threshold", async () => {
    const { channel, runtime, calls } = makeChannel({
      pushNotifications: true,
      pushNotificationMinSeconds: 60,
    });
    await channel.start(runtime);

    await channel.respond({
      message: textMessage("telegram", "hi"),
      events: stream([
        { kind: "text", text: "Hello." },
        { kind: "result", stopReason: "done" },
      ]),
    });

    expect(calls.filter((call) => call.type === "copy")).toEqual([]);
    expect(channel.lastOutboundMessageId).toBe(1);
  });

  it("skips the push when a notifying tool (file/pin/buttons) already delivered one", async () => {
    const { channel, runtime, calls } = makeChannel({ pushNotifications: true });
    await channel.start(runtime);

    await channel.respond({
      message: textMessage("telegram", "hi"),
      events: stream([
        { kind: "text", text: "Here is the file." },
        { kind: "tool-start", toolCallId: "t1", toolName: "send_telegram_file", args: {} },
        { kind: "tool-end", toolCallId: "t1", toolName: "send_telegram_file", isError: false },
        { kind: "result", stopReason: "done" },
      ]),
    });

    // The file tool already pushed; the streamed response is left in place.
    expect(calls.filter((call) => call.type === "copy")).toEqual([]);
    expect(calls.filter((call) => call.type === "delete")).toEqual([]);
    expect(channel.lastOutboundMessageId).toBe(1);
  });

  it("copies only the last message of a multi-chunk response", async () => {
    const { channel, runtime, calls } = makeChannel({ pushNotifications: true });
    await channel.start(runtime);

    const big = "a".repeat(4200);
    await channel.respond({
      message: textMessage("telegram", "hi"),
      events: stream([
        { kind: "text", text: big },
        { kind: "result", stopReason: "done" },
      ]),
    });

    // Two chunks are sent (ids 1 and 2); only the final one (id 2) is copied and
    // deleted — the first chunk stands untouched.
    const copies = calls.filter((call) => call.type === "copy");
    expect(copies).toEqual([{ type: "copy", messageId: 2 }]);
    expect(calls).toContainEqual({ type: "delete", messageId: 2 });
    expect(calls).not.toContainEqual({ type: "delete", messageId: 1 });
    expect(channel.lastOutboundMessageId).toBe(3);
  });

  it("records the streamed id (not a copied one) when the push is skipped", async () => {
    const { channel, runtime, recorded } = makeChannel({
      pushNotifications: true,
      pushNotificationMinSeconds: 60,
    });
    await channel.start(runtime);

    await channel.respond({
      message: inboundWith("hi", 7),
      events: stream([
        { kind: "text", text: "Hello" },
        { kind: "result", stopReason: "done" },
      ]),
    });

    expect(recorded).toContainEqual({
      messageId: "1",
      routing: { treeEntryId: "entry-1", branchId: "topic-1" },
      direction: "outgoing",
      details: { label: "Hello" },
    });
  });
});

describe("boundary reactions", () => {
  it("reacts to the finalized response when the decision header carries a reaction", async () => {
    const { channel, runtime, api, calls } = makeChannel();
    await channel.start(runtime);

    await channel.respond({
      message: textMessage("telegram", "hi"),
      events: stream([
        { kind: "text", text: "Hello." },
        { kind: "result", stopReason: "done" },
      ]),
      header: { label: "🆕 New topic", note: "fresh topic", rollbackable: true, reaction: "🔥" },
    });

    // The finalized message (id 1) gets the boundary reaction.
    expect(api.setMessageReaction).toHaveBeenCalledWith(42, 1, [{ type: "emoji", emoji: "🔥" }]);
    // No italic header text is rendered — the body streams without the label prefix.
    const sendTexts = calls.filter((c) => c.type === "send").map((c) => c.text);
    expect(sendTexts).toEqual([rendered("Hello.")]);
  });

  it("falls back to the header label as text on an empty turn (no message to react to)", async () => {
    const { channel, runtime, api, calls } = makeChannel();
    await channel.start(runtime);

    await channel.respond({
      message: textMessage("telegram", "hi"),
      events: stream([{ kind: "result", stopReason: "done" }]),
      header: { label: "🆕 New topic", note: "fresh topic", rollbackable: true, reaction: "🔥" },
    });

    // No outbound message was produced, so no reaction — the label surfaces as text instead.
    expect(api.setMessageReaction).not.toHaveBeenCalled();
    expect(calls.some((c) => c.type === "send" && c.text?.includes("🆕 New topic"))).toBe(true);
  });

  it("swallows a reaction API rejection (best-effort — the decision still took effect)", async () => {
    const { channel, runtime, api } = makeChannel();
    await channel.start(runtime);
    api.setMessageReaction.mockRejectedValueOnce(new Error("MESSAGE_REACTION_INVALID"));

    await expect(
      channel.respond({
        message: textMessage("telegram", "hi"),
        events: stream([
          { kind: "text", text: "Hello." },
          { kind: "result", stopReason: "done" },
        ]),
        header: { label: "🆕 New topic", note: "x", rollbackable: true, reaction: "🔥" },
      }),
    ).resolves.toBeUndefined();
    expect(api.setMessageReaction).toHaveBeenCalled();
  });

  it("reacts to the previous bot message for a reaction-bearing delivery", async () => {
    const { channel, runtime, api, calls } = makeChannel();
    await channel.start(runtime);
    // Produce a prior bot message so lastOutboundId is set.
    await channel.respond({
      message: textMessage("telegram", "hi"),
      events: stream([
        { kind: "text", text: "Hi." },
        { kind: "result", stopReason: "done" },
      ]),
    });
    expect(channel.lastOutboundMessageId).toBe(1);
    api.setMessageReaction.mockClear();
    const sentBefore = calls.length;

    await channel.deliver({ text: "📌 Checkpoint set — main line parked here.", reaction: "💔" });

    expect(api.setMessageReaction).toHaveBeenCalledWith(42, 1, [{ type: "emoji", emoji: "💔" }]);
    // No text message is sent for a reaction delivery.
    expect(calls.length).toBe(sentBefore);
  });

  it("falls back to the ack text when there is no previous bot message to react to", async () => {
    const { channel, runtime, api, calls } = makeChannel();
    await channel.start(runtime);

    await channel.deliver({ text: "📌 Checkpoint set — main line parked here.", reaction: "💔" });

    expect(api.setMessageReaction).not.toHaveBeenCalled();
    expect(calls.some((c) => c.type === "send" && c.text?.includes("Checkpoint set"))).toBe(true);
  });
});

describe("inline pin (pin_message)", () => {
  // pin_message pins the in-flight response inline at its own tool-start — the moment the held
  // response text is revealed and the message id is known — and resolves requestPin() with that
  // id so the tool can return it. These tests drive the pin via a pin_message tool-start event.
  it("pins the in-flight response when the pin_message tool runs mid-turn", async () => {
    const { channel, runtime, api } = makeChannel();
    await channel.start(runtime);

    const { events, push, end } = pushableStream();
    const responding = channel.respond({ message: textMessage("telegram", "hi"), events });
    push({ kind: "text", text: "Here are your recommendations." });
    await settle();
    push({ kind: "tool-start", toolCallId: "p1", toolName: "pin_message", args: {} });
    end();
    await responding;

    // The streamed response is message id 1; with a pin in the turn there is no copy-delete, so the
    // pin targets that id — not a previous exchange's message.
    expect(api.pinChatMessage).toHaveBeenCalledWith(42, 1, { disable_notification: false });
    expect(channel.lastOutboundMessageId).toBe(1);
    // And the tool would learn that id.
    expect(await channel.requestPin()).toBe(1);
  });

  it("pins the current response, not a previous exchange's stale id", async () => {
    const { channel, runtime, api } = makeChannel();
    await channel.start(runtime);

    // A first exchange leaves lastOutboundId pointing at message id 1.
    await channel.respond({
      message: textMessage("telegram", "hi"),
      events: stream([
        { kind: "text", text: "Earlier response." },
        { kind: "result", stopReason: "done" },
      ]),
    });
    expect(channel.lastOutboundMessageId).toBe(1);
    expect(api.pinChatMessage).not.toHaveBeenCalled();

    // The next exchange streams a new response (id 2) and pin_message runs mid-turn.
    const { events, push, end } = pushableStream();
    const responding = channel.respond({ message: textMessage("telegram", "more"), events });
    push({ kind: "text", text: "Recommendations." });
    await settle();
    push({ kind: "tool-start", toolCallId: "p1", toolName: "pin_message", args: {} });
    end();
    await responding;

    // The pin targets the current response (2), not the stale id (1).
    expect(api.pinChatMessage).toHaveBeenCalledTimes(1);
    expect(api.pinChatMessage).toHaveBeenCalledWith(42, 2, { disable_notification: false });
  });

  it("does not pin when pin_message is not used", async () => {
    const { channel, runtime, api } = makeChannel();
    await channel.start(runtime);

    await channel.respond({
      message: textMessage("telegram", "hi"),
      events: stream([
        { kind: "text", text: "Hello." },
        { kind: "result", stopReason: "done" },
      ]),
    });

    expect(api.pinChatMessage).not.toHaveBeenCalled();
  });

  it("does not pin when the exchange yields no response text", async () => {
    const { channel, runtime, api } = makeChannel();
    await channel.start(runtime);

    const { events, push, end } = pushableStream();
    const responding = channel.respond({ message: textMessage("telegram", "hi"), events });
    push({ kind: "tool-start", toolCallId: "p1", toolName: "pin_message", args: {} });
    end();
    await expect(responding).resolves.toBeUndefined();

    // No response text ⇒ nothing to pin; requestPin resolves null (the tool throws upstream).
    expect(api.pinChatMessage).not.toHaveBeenCalled();
    expect(await channel.requestPin()).toBeNull();
  });

  it("still delivers the response and warns when the inline pin fails", async () => {
    const { channel, runtime, api } = makeChannel();
    await channel.start(runtime);
    api.pinChatMessage.mockRejectedValueOnce(new Error("not authorized to pin"));

    const { events, push, end } = pushableStream();
    const responding = channel.respond({ message: textMessage("telegram", "hi"), events });
    push({ kind: "text", text: "Hello." });
    await settle();
    push({ kind: "tool-start", toolCallId: "p1", toolName: "pin_message", args: {} });
    end();
    await expect(responding).resolves.toBeUndefined();

    // The response was delivered (its id tracked) despite the pin failure, and the failure is logged.
    expect(channel.lastOutboundMessageId).toBe(1);
    expect(fakeLog.warn).toHaveBeenCalledWith(expect.anything(), "inline pin failed");
  });

  it("does not carry a pin across exchanges", async () => {
    const { channel, runtime, api } = makeChannel();
    await channel.start(runtime);

    // First exchange: pin_message runs and pins inline.
    const first = pushableStream();
    const firstRespond = channel.respond({
      message: textMessage("telegram", "hi"),
      events: first.events,
    });
    first.push({ kind: "text", text: "First." });
    await settle();
    first.push({ kind: "tool-start", toolCallId: "p1", toolName: "pin_message", args: {} });
    first.end();
    await firstRespond;
    expect(api.pinChatMessage).toHaveBeenCalledTimes(1);

    // A second exchange without pin_message must not pin again.
    await channel.respond({
      message: textMessage("telegram", "more"),
      events: stream([
        { kind: "text", text: "Second." },
        { kind: "result", stopReason: "done" },
      ]),
    });

    expect(api.pinChatMessage).toHaveBeenCalledTimes(1);
  });
});

describe("status", () => {
  it("surfaces a preparation status on a lead-in message while keeping typing alive", async () => {
    const { channel, runtime, api, calls } = makeChannel();
    await channel.start(runtime);

    channel.status("Gathering context…");
    await settle();

    expect(api.sendChatAction).toHaveBeenCalledWith(42, "typing");
    expect(calls).toContainEqual({
      type: "send",
      text: rendered("_Gathering context…_"),
    });
  });

  it("edits the lead-in message in place on a follow-up preparation status", async () => {
    const { channel, runtime, calls } = makeChannel();
    await channel.start(runtime);

    channel.status("Checking conversation topic…");
    await settle();
    channel.status("Resuming a previous conversation");
    await settle();

    expect(calls).toContainEqual({
      type: "send",
      text: rendered("_Checking conversation topic…_"),
    });
    expect(calls).toContainEqual({
      type: "edit",
      messageId: 1,
      text: rendered("_Resuming a previous conversation_"),
    });
  });

  it("renders through the streaming message while a response is active", async () => {
    const { channel, runtime, calls } = makeChannel();
    await channel.start(runtime);

    const { events, push, end } = pushableStream();
    const responding = channel.respond({ message: textMessage("telegram", "hi"), events });
    await settle();

    channel.status("Pondering…");
    await settle();

    expect(calls.filter((call) => call.type === "send")).toEqual([
      { type: "send", text: rendered("_Pondering…_") },
    ]);

    push({ kind: "text", text: "Answer" });
    end();
    await responding;

    expect(calls.at(-1)).toEqual({
      type: "edit",
      messageId: 1,
      text: rendered("Answer"),
    });
  });
});

describe("preparation lead-in handoff", () => {
  it("reclaims the lead-in so streamed text edits it in place instead of sending a new message", async () => {
    const { channel, runtime, calls } = makeChannel();
    await channel.start(runtime);

    channel.status("Checking conversation topic…");
    await settle();

    await channel.respond({
      message: textMessage("telegram", "hi"),
      events: stream([
        { kind: "text", text: "Hello paragraph one.\n\nParagraph two." },
        { kind: "result", stopReason: "done" },
      ]),
    });

    const sends = calls.filter((call) => call.type === "send");
    expect(sends).toEqual([{ type: "send", text: rendered("_Checking conversation topic…_") }]);
    const edits = calls.filter((call) => call.type === "edit");
    expect(edits.length).toBeGreaterThan(0);
    expect(edits.every((call) => call.messageId === 1)).toBe(true);
  });

  it("deletes the lead-in message when the exchange yields no text", async () => {
    const { channel, runtime, calls } = makeChannel();
    await channel.start(runtime);

    channel.status("Checking conversation topic…");
    await settle();

    await channel.respond({
      message: textMessage("telegram", "hi"),
      events: stream([{ kind: "result", stopReason: "done" }]),
    });

    expect(calls.filter((call) => call.type === "send")).toEqual([
      { type: "send", text: rendered("_Checking conversation topic…_") },
    ]);
    expect(calls).toContainEqual({ type: "delete", messageId: 1 });
  });

  it("sends a fresh message when no lead-in was created (no preparation status)", async () => {
    const { channel, runtime, calls } = makeChannel();
    await channel.start(runtime);

    await channel.respond({
      message: textMessage("telegram", "hi"),
      events: stream([
        { kind: "text", text: "Hello paragraph one.\n\nParagraph two." },
        { kind: "result", stopReason: "done" },
      ]),
    });

    // Text is held while it streams; finalize reveals the whole turn in one go as a
    // fresh message (no lead-in was created to reclaim).
    expect(calls.filter((call) => call.type === "send")).toEqual([
      { type: "send", text: rendered("Hello paragraph one.\n\nParagraph two.") },
    ]);
  });

  // Reproduces the race where status() sends the lead-in fire-and-forget: with no settle()
  // between status and respond the lead-in send is still pending when agent_start is consumed,
  // so the seed must be claimed under the send mutex or the lead-in orphans after the response.
  it("reclaims the lead-in even when its send is still in flight when the response starts", async () => {
    const { channel, runtime, calls } = makeChannel();
    await channel.start(runtime);

    channel.status("Checking for relevant skills…");
    await channel.respond({
      message: textMessage("telegram", "hi"),
      events: stream([
        { kind: "text", text: "Hello paragraph one.\n\nParagraph two." },
        { kind: "result", stopReason: "done" },
      ]),
    });

    const sends = calls.filter((call) => call.type === "send");
    expect(sends).toEqual([{ type: "send", text: rendered("_Checking for relevant skills…_") }]);
    const edits = calls.filter((call) => call.type === "edit");
    expect(edits.length).toBeGreaterThan(0);
    expect(edits.every((call) => call.messageId === 1)).toBe(true);
  });

  it("deletes the in-flight lead-in when the response yields no text", async () => {
    const { channel, runtime, calls } = makeChannel();
    await channel.start(runtime);

    channel.status("Checking for relevant skills…");
    await channel.respond({
      message: textMessage("telegram", "hi"),
      events: stream([{ kind: "result", stopReason: "done" }]),
    });

    const sends = calls.filter((call) => call.type === "send");
    expect(sends).toEqual([{ type: "send", text: rendered("_Checking for relevant skills…_") }]);
    expect(calls).toContainEqual({ type: "delete", messageId: 1 });
  });
});

describe("receipt typing", () => {
  it("fires a typing action before submitting an inbound text message", async () => {
    const { channel, runtime, api, submit, dispatchText } = makeChannel();
    await channel.start(runtime);

    await dispatchText("hello");

    expect(api.sendChatAction).toHaveBeenCalledWith(42, "typing");
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ text: "hello" }));
  });

  it("does not fire typing for a /stop message", async () => {
    const { channel, runtime, api, dispatchText } = makeChannel();
    await channel.start(runtime);

    await dispatchText(STOP_COMMAND);

    expect(api.sendChatAction).not.toHaveBeenCalled();
  });
});

describe("shutdownStatus", () => {
  it("sends a dedicated italic message and edits it in place across calls", async () => {
    const { channel, runtime, calls } = makeChannel();
    await channel.start(runtime);

    await channel.shutdownStatus("Wrapping up the conversation…");
    await channel.shutdownStatus("Post-processing: memory…");
    await channel.shutdownStatus("Done");

    expect(calls).toEqual([
      { type: "send", text: rendered("_Wrapping up the conversation…_") },
      { type: "edit", messageId: 1, text: rendered("_Post-processing: memory…_") },
      { type: "edit", messageId: 1, text: rendered("_Done_") },
    ]);
  });
});

describe("lifecycleStatus", () => {
  it("sends a dedicated italic message and edits it in place across calls", async () => {
    const { channel, runtime, calls } = makeChannel();
    await channel.start(runtime);

    await channel.lifecycleStatus("Post-processing: memory…");
    await channel.lifecycleStatus("Post-processing: git…");
    await channel.lifecycleStatus("Trunk closed");

    expect(calls).toEqual([
      { type: "send", text: rendered("_Post-processing: memory…_") },
      { type: "edit", messageId: 1, text: rendered("_Post-processing: git…_") },
      { type: "edit", messageId: 1, text: rendered("_Trunk closed_") },
    ]);
  });

  it("starts a fresh message when fresh=true (one message per lifecycle event)", async () => {
    const { channel, runtime, calls } = makeChannel();
    await channel.start(runtime);

    // A prior lifecycle message exists (id 1).
    await channel.lifecycleStatus("Post-processing: memory…");
    // fresh=true opens a new message (id 2) instead of editing the prior one.
    await channel.lifecycleStatus("Post-processing: memory…", true);
    await channel.lifecycleStatus("Trunk closed");

    expect(calls).toEqual([
      { type: "send", text: rendered("_Post-processing: memory…_") },
      { type: "send", text: rendered("_Post-processing: memory…_") },
      { type: "edit", messageId: 2, text: rendered("_Trunk closed_") },
    ]);
  });

  it("is not reclaimed or deleted by a later streamed response", async () => {
    const { channel, runtime, calls } = makeChannel();
    await channel.start(runtime);

    // A lifecycle message exists (id 1).
    await channel.lifecycleStatus("Post-processing: memory…", true);
    const lifecycleCalls = calls.length;

    // A subsequent exchange streams a response. The renderer is never seeded with the lifecycle
    // message id, so it must not edit or delete it.
    await channel.respond({
      message: inboundWith("hi", 7),
      events: stream([
        { kind: "text", text: "Hello" },
        { kind: "result", stopReason: "done" },
      ]),
    });

    expect(calls.slice(lifecycleCalls).filter((c) => c.messageId === 1)).toEqual([]);
  });
});

const inboundWith = (text: string, messageId: number) => ({
  text,
  channel: "telegram",
  receivedAt: new Date(),
  media: [] as never[],
  metadata: { messageId },
});

describe("message recording", () => {
  it("records the exchange in the ledger: every chunk plus the inbound, with labels", async () => {
    const { channel, runtime, recorded } = makeChannel();
    await channel.start(runtime);

    await channel.respond({
      message: inboundWith("hi", 7),
      events: stream([
        { kind: "text", text: "Hello" },
        { kind: "result", stopReason: "done" },
      ]),
    });

    // Routing has settled at finalize: each chunk is recorded outgoing with its final text as
    // the label, then the user's message incoming with its own text.
    expect(recorded).toEqual([
      {
        messageId: "1",
        routing: { treeEntryId: "entry-1", branchId: "topic-1" },
        direction: "outgoing",
        details: { label: "Hello" },
      },
      {
        messageId: "7",
        routing: { treeEntryId: "entry-1", branchId: "topic-1" },
        direction: "incoming",
        details: { label: "hi" },
      },
    ]);
  });

  it("records every chunk of a multi-chunk response, each with its own text", async () => {
    const { channel, runtime, recorded } = makeChannel();
    await channel.start(runtime);

    const big = "a".repeat(4200);
    await channel.respond({
      message: inboundWith("hi", 7),
      events: stream([
        { kind: "text", text: big },
        { kind: "result", stopReason: "done" },
      ]),
    });

    expect(recorded).toEqual([
      {
        messageId: "1",
        routing: { treeEntryId: "entry-1", branchId: "topic-1" },
        direction: "outgoing",
        details: { label: "a".repeat(4096) },
      },
      {
        messageId: "2",
        routing: { treeEntryId: "entry-1", branchId: "topic-1" },
        direction: "outgoing",
        details: { label: "a".repeat(104) },
      },
      {
        messageId: "7",
        routing: { treeEntryId: "entry-1", branchId: "topic-1" },
        direction: "incoming",
        details: { label: "hi" },
      },
    ]);
  });

  it("records no inbound row for a button-tap turn (the button message keeps its row)", async () => {
    const { channel, runtime, recorded } = makeChannel();
    await channel.start(runtime);

    // A tap's metadata points at the tapped button message (id 5, already recorded outgoing
    // when the prompt was sent) — re-recording it inbound would clobber that row.
    await channel.respond({
      message: {
        text: "The user tapped the option `yes` out of the options you displayed.",
        channel: "telegram",
        receivedAt: new Date(),
        media: [],
        metadata: { messageId: 5, buttonValue: "yes" },
      },
      events: stream([
        { kind: "text", text: "Done." },
        { kind: "result", stopReason: "done" },
      ]),
    });

    expect(recorded.map((row) => [row.messageId, row.direction])).toEqual([["1", "outgoing"]]);
  });

  it("skips recording when no trunk is active", async () => {
    const { channel, runtime, recorded, routing } = makeChannel();
    routing.current = null;
    await channel.start(runtime);

    await channel.respond({
      message: inboundWith("hi", 7),
      events: stream([
        { kind: "text", text: "Hello" },
        { kind: "result", stopReason: "done" },
      ]),
    });

    expect(recorded).toEqual([]);
  });
});

describe("out-of-band recording (deliveries and notices)", () => {
  it("records a delivery out-of-conversation with its text as the label", async () => {
    const { channel, runtime, recorded } = makeChannel({ pushNotifications: false });
    await channel.start(runtime);

    await channel.deliver({ text: "scheduled reminder" });

    expect(recorded).toEqual([
      {
        messageId: "1",
        routing: { treeEntryId: "entry-1", branchId: "topic-1" },
        direction: "outgoing",
        details: { label: "scheduled reminder", inConversation: false },
      },
    ]);
  });

  it("skips delivery recording when no trunk is active", async () => {
    const { channel, runtime, recorded, routing } = makeChannel();
    routing.current = null;
    await channel.start(runtime);

    await channel.deliver({ text: "orphan delivery" });

    expect(recorded).toEqual([]);
  });

  it("records the /stop acknowledgement out-of-conversation", async () => {
    const { channel, runtime, recorded, dispatchText } = makeChannel();
    await channel.start(runtime);

    await dispatchText(STOP_COMMAND);

    expect(recorded).toEqual([
      {
        messageId: "1",
        routing: { treeEntryId: "entry-1", branchId: "topic-1" },
        direction: "outgoing",
        details: { label: STOP_ACKNOWLEDGEMENT, inConversation: false },
      },
    ]);
  });

  it("records the unresolved-reaction notice out-of-conversation", async () => {
    const { channel, runtime, recorded, dispatchReaction } = makeChannel();
    await channel.start(runtime);

    await dispatchReaction(404, "👍");

    expect(recorded).toEqual([
      {
        messageId: "1",
        routing: { treeEntryId: "entry-1", branchId: "topic-1" },
        direction: "outgoing",
        details: { label: UNRESOLVED_REACTION_NOTICE, inConversation: false },
      },
    ]);
  });

  it("records a notice only when its send succeeds (no id on failure)", async () => {
    const { channel, runtime, api, recorded, dispatchText } = makeChannel();
    api.sendMessage.mockRejectedValueOnce(new Error("send failed"));
    await channel.start(runtime);

    await dispatchText(STOP_COMMAND);

    expect(recorded).toEqual([]);
  });

  it("records the header-label fallback of an empty reaction turn out-of-conversation", async () => {
    const { channel, runtime, recorded } = makeChannel({ pushNotifications: false });
    await channel.start(runtime);

    // An empty turn with a reaction-bearing header surfaces the label as a one-off message;
    // that fallback send is ledger-recorded like any other out-of-band message.
    await channel.respond({
      message: textMessage("telegram", "hi"),
      events: stream([{ kind: "result", stopReason: "done" }]),
      header: { label: "🆕 New topic", note: "fresh topic", rollbackable: true, reaction: "🔥" },
    });

    expect(recorded).toEqual([
      {
        messageId: "1",
        routing: { treeEntryId: "entry-1", branchId: "topic-1" },
        direction: "outgoing",
        details: { label: rendered("_🆕 New topic — fresh topic_"), inConversation: false },
      },
    ]);
  });
});

describe("reply-to branch routing", () => {
  it("stamps the referenced branch when replying to a known message", async () => {
    const { channel, runtime, submit, mappings, dispatchText } = makeChannel();
    await channel.start(runtime);

    mappings.set("3", { treeEntryId: "entry-9", branchId: "topic-2" });

    await dispatchText("follow-up", 9, { message_id: 3 });

    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          forcedBranchId: "topic-2",
          forcedTreeEntryId: "entry-9",
        }),
      }),
    );
  });

  it("annotates an unresolved reply with a hint while falling back to normal routing", async () => {
    const { channel, runtime, submit, dispatchText } = makeChannel();
    await channel.start(runtime);

    await dispatchText("follow-up", 9, { message_id: 999 });

    const submitted = submit.mock.calls[0]?.[0];
    expect(submitted.metadata.forcedBranchId).toBeUndefined();
    expect(submitted.metadata.replyToMessageId).toBe("999");
    expect(submitted.text).toBe(`follow-up${UNRESOLVED_REPLY_HINT}`);
  });

  it("omits the reply quote when replying to the live branch's most recent message", async () => {
    const { channel, runtime, submit, mappings, dispatchText } = makeChannel();
    await channel.start(runtime);

    // Target is the live branch's tip (entry-1, the current routing leaf): already at the bottom of
    // the conversation, so the identifying quote is suppressed.
    mappings.set("3", { treeEntryId: "entry-1", branchId: "topic-1" });

    await dispatchText("follow-up", 9, { message_id: 3, text: "the plan is ready" });

    const submitted = submit.mock.calls[0]?.[0];
    expect(submitted.text).toBe("follow-up");
    expect(submitted.metadata.replyToMessageId).toBe("3");
    expect(submitted.metadata.forcedBranchId).toBe("topic-1");
  });

  it("keeps the reply quote for an older message on the live branch", async () => {
    const { channel, runtime, submit, mappings, dispatchText } = makeChannel();
    await channel.start(runtime);

    // An older live-branch message (entry-3, not the live leaf entry-1): the quote identifies it.
    mappings.set("3", { treeEntryId: "entry-3", branchId: "topic-1" });

    await dispatchText("follow-up", 9, { message_id: 3, text: "the plan is ready" });

    const submitted = submit.mock.calls[0]?.[0];
    expect(submitted.text).toBe("Replied to:\n> the plan is ready\n\nfollow-up");
    expect(submitted.metadata.forcedBranchId).toBe("topic-1");
  });

  it("keeps the reply quote for a message on an earlier branch", async () => {
    const { channel, runtime, submit, mappings, dispatchText } = makeChannel();
    await channel.start(runtime);

    // Target on an earlier branch (topic-2, not the live topic-1): the quote is kept for context.
    mappings.set("3", { treeEntryId: "entry-3", branchId: "topic-2" });

    await dispatchText("follow-up", 9, { message_id: 3, text: "the plan is ready" });

    const submitted = submit.mock.calls[0]?.[0];
    expect(submitted.text).toBe("Replied to:\n> the plan is ready\n\nfollow-up");
  });

  it("keeps the reply quote for a non-final chunk of the bottom exchange", async () => {
    const { channel, runtime, submit, mappings, dispatchText } = makeChannel();
    await channel.start(runtime);

    // Routing matches the live tip, but the row is not the newest of its direction on the entry
    // (an earlier chunk of the last exchange): only the final chunk is the conversation's bottom.
    mappings.set("3", {
      treeEntryId: "entry-1",
      branchId: "topic-1",
      isLatestInConversation: false,
    });

    await dispatchText("follow-up", 9, { message_id: 3, text: "the plan is ready" });

    const submitted = submit.mock.calls[0]?.[0];
    expect(submitted.text).toBe("Replied to:\n> the plan is ready\n\nfollow-up");
  });

  it("keeps the reply quote for an out-of-conversation delivery at the live tip", async () => {
    const { channel, runtime, submit, mappings, dispatchText } = makeChannel();
    await channel.start(runtime);

    // A delivery recorded between exchanges shares the live leaf's routing but sits outside the
    // conversation surface: it still gets its identifying quote.
    mappings.set("3", { treeEntryId: "entry-1", branchId: "topic-1", inConversation: false });

    await dispatchText("follow-up", 9, { message_id: 3, text: "the plan is ready" });

    const submitted = submit.mock.calls[0]?.[0];
    expect(submitted.text).toBe("Replied to:\n> the plan is ready\n\nfollow-up");
  });
});

describe("inbound reactions", () => {
  it("surfaces an authorized reaction to the agent, naming the target's message id", async () => {
    const { channel, runtime, submit, mappings, dispatchReaction } = makeChannel();
    await channel.start(runtime);

    mappings.set("12", { treeEntryId: "entry-12", branchId: "topic-1" });

    await dispatchReaction(12, "👍");

    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "The user reacted 👍 to a previous message (message_id: 12).",
        metadata: expect.objectContaining({ reaction: true, replyToMessageId: "12" }),
      }),
    );
  });

  it("routes a reaction to the branch that owns the reacted-to message", async () => {
    const { channel, runtime, submit, mappings, dispatchReaction } = makeChannel();
    await channel.start(runtime);

    mappings.set("12", { treeEntryId: "entry-12", branchId: "topic-2" });

    await dispatchReaction(12, "👍");

    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          forcedBranchId: "topic-2",
          forcedTreeEntryId: "entry-12",
        }),
      }),
    );
  });

  it("drops reactions from an unauthorized user", async () => {
    const { channel, runtime, submit, dispatchReaction } = makeChannel();
    await channel.start(runtime);

    await dispatchReaction(12, "👍", 999);

    expect(submit).not.toHaveBeenCalled();
  });

  it("ignores reactions from a different chat", async () => {
    const { channel, runtime, submit, dispatchReaction } = makeChannel();
    await channel.start(runtime);

    await dispatchReaction(12, "👍", 42, 999);

    expect(submit).not.toHaveBeenCalled();
  });

  it("drops a reaction that nets to no change", async () => {
    const { channel, runtime, submit, dispatchReaction } = makeChannel();
    await channel.start(runtime);

    await dispatchReaction(12, "👍", 42, 42, "👍");

    expect(submit).not.toHaveBeenCalled();
  });

  it("quotes the ledger label when reacting to a message on an earlier branch", async () => {
    const { channel, runtime, submit, mappings, dispatchReaction } = makeChannel();
    await channel.start(runtime);

    // Reaction targets a message on an earlier branch (topic-2, not the live topic-1); its
    // content label comes from the ledger row the branch recorded at send time.
    mappings.set("10", {
      treeEntryId: "entry-10",
      branchId: "topic-2",
      label: "ship the fix tonight",
    });

    await dispatchReaction(10, "👍");

    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Reacted to:\n> ship the fix tonight\n\nThe user reacted 👍 to a previous message (message_id: 10). Interpret it in context and respond accordingly.",
      }),
    );
  });

  it("omits the quote when reacting to the conversation's bottom message (already visible)", async () => {
    const { channel, runtime, submit, mappings, dispatchReaction } = makeChannel();
    await channel.start(runtime);

    // The live branch's bottom row (entry-1, the current routing leaf, newest of its direction):
    // already visible to the agent in full, so the id alone suffices — no quote.
    mappings.set("11", {
      treeEntryId: "entry-1",
      branchId: "topic-1",
      label: "ship the fix tonight",
    });

    await dispatchReaction(11, "👍");

    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "The user reacted 👍 to a previous message (message_id: 11).",
      }),
    );
  });

  it("quotes the ledger label for an older message on the live branch", async () => {
    const { channel, runtime, submit, mappings, dispatchReaction } = makeChannel();
    await channel.start(runtime);

    // An older live-branch message (entry-11, not the live leaf entry-1): the quote identifies it.
    mappings.set("11", {
      treeEntryId: "entry-11",
      branchId: "topic-1",
      label: "ship the fix tonight",
    });

    await dispatchReaction(11, "👍");

    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Reacted to:\n> ship the fix tonight\n\nThe user reacted 👍 to a previous message (message_id: 11). Interpret it in context and respond accordingly.",
      }),
    );
  });

  it("quotes the label for a non-final chunk of the bottom exchange", async () => {
    const { channel, runtime, submit, mappings, dispatchReaction } = makeChannel();
    await channel.start(runtime);

    // Routing matches the live tip, but the row is an earlier chunk of the last exchange (not
    // the newest of its direction): the agent can't be assumed to know which chunk was meant.
    mappings.set("11", {
      treeEntryId: "entry-1",
      branchId: "topic-1",
      label: "chunk one of the answer",
      isLatestInConversation: false,
    });

    await dispatchReaction(11, "👍");

    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Reacted to:\n> chunk one of the answer\n\nThe user reacted 👍 to a previous message (message_id: 11). Interpret it in context and respond accordingly.",
      }),
    );
  });

  it("quotes the label for an out-of-conversation delivery at the live tip", async () => {
    const { channel, runtime, submit, mappings, dispatchReaction } = makeChannel();
    await channel.start(runtime);

    // A delivery recorded between exchanges shares the live leaf's routing but sits outside the
    // conversation surface: its content still needs the quote to be identifiable.
    mappings.set("11", {
      treeEntryId: "entry-1",
      branchId: "topic-1",
      label: "scheduled reminder",
      inConversation: false,
    });

    await dispatchReaction(11, "👍");

    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Reacted to:\n> scheduled reminder\n\nThe user reacted 👍 to a previous message (message_id: 11). Interpret it in context and respond accordingly.",
      }),
    );
  });

  it("omits the quote for a pre-ledger row (no label) but still names the message id", async () => {
    const { channel, runtime, submit, mappings, dispatchReaction } = makeChannel();
    await channel.start(runtime);

    // Rows written before the ledger existed (or with a blank label) carry null: nothing to
    // quote, but the prose still names the id so the agent can ask or look it up.
    mappings.set("11", { treeEntryId: "entry-11", branchId: "topic-2", label: null });

    await dispatchReaction(11, "👍");

    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "The user reacted 👍 to a previous message (message_id: 11).",
      }),
    );
  });

  it("drops a reaction to an unrecorded message and notifies the user", async () => {
    const { channel, runtime, submit, calls, dispatchReaction } = makeChannel();
    await channel.start(runtime);

    await dispatchReaction(404, "👍");

    expect(submit).not.toHaveBeenCalled();
    expect(calls).toContainEqual({ type: "send", text: UNRESOLVED_REACTION_NOTICE });
  });

  it("warns and drops a reaction when the unresolved-reaction notice fails to send", async () => {
    const { channel, runtime, api, submit, dispatchReaction } = makeChannel();
    api.sendMessage.mockRejectedValueOnce(new Error("send failed"));
    await channel.start(runtime);

    await dispatchReaction(404, "👍");

    expect(submit).not.toHaveBeenCalled();
    expect(fakeLog.warn).toHaveBeenCalledWith(
      expect.anything(),
      "unresolved reaction notice failed",
    );
  });
});

describe("inbound chat filtering", () => {
  it("ignores text messages from a different chat", async () => {
    const { channel, runtime, submit, dispatchMessage } = makeChannel();
    await channel.start(runtime);

    await dispatchMessage({ message_id: 1, text: "hello" }, 999);

    expect(submit).not.toHaveBeenCalled();
  });
});

describe("callback queries", () => {
  it("submits an authorized button tap and removes a single-use keyboard", async () => {
    const { channel, runtime, submit, api, dispatchCallback } = makeChannel();
    await channel.start(runtime);

    await dispatchCallback({ data: packCallbackData("approve", true), messageId: 8 });

    expect(api.editMessageReplyMarkup).toHaveBeenCalledWith(42, 8);
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ buttonValue: "approve" }) }),
    );
  });

  it("keeps a multi-use keyboard in place", async () => {
    const { channel, runtime, submit, api, dispatchCallback } = makeChannel();
    await channel.start(runtime);

    await dispatchCallback({ data: packCallbackData("more", false), messageId: 8 });

    expect(api.editMessageReplyMarkup).not.toHaveBeenCalled();
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ buttonValue: "more" }) }),
    );
  });

  it("does not attempt keyboard removal when the message id is absent", async () => {
    const { channel, runtime, submit, api, dispatchCallback } = makeChannel();
    await channel.start(runtime);

    await dispatchCallback({ data: packCallbackData("approve", true), messageId: null });

    expect(api.editMessageReplyMarkup).not.toHaveBeenCalled();
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ buttonValue: "approve" }) }),
    );
  });

  it("drops taps from an unauthorized user", async () => {
    const { channel, runtime, submit, dispatchCallback } = makeChannel();
    await channel.start(runtime);

    await dispatchCallback({ data: packCallbackData("approve", true), fromId: 999 });

    expect(submit).not.toHaveBeenCalled();
  });

  it("ignores unrecognized callback data", async () => {
    const { channel, runtime, submit, dispatchCallback } = makeChannel();
    await channel.start(runtime);

    await dispatchCallback({ data: "garbage" });

    expect(submit).not.toHaveBeenCalled();
  });

  it("warns but proceeds when answering the callback fails", async () => {
    const { channel, runtime, submit, dispatchCallback } = makeChannel();
    await channel.start(runtime);

    await dispatchCallback({
      data: packCallbackData("approve", false),
      messageId: 8,
      answer: async () => {
        throw new Error("answer failed");
      },
    });

    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ buttonValue: "approve" }) }),
    );
  });

  it("warns when single-use keyboard removal fails", async () => {
    const { channel, runtime, submit, api, dispatchCallback } = makeChannel();
    api.editMessageReplyMarkup.mockRejectedValueOnce(new Error("removal failed"));
    await channel.start(runtime);

    await dispatchCallback({ data: packCallbackData("approve", true), messageId: 8 });
    await settle();

    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ buttonValue: "approve" }) }),
    );
  });

  it("forces the referenced branch when tapping a button on an earlier branch", async () => {
    const { channel, runtime, submit, mappings, dispatchCallback } = makeChannel();
    await channel.start(runtime);

    mappings.set("5", { treeEntryId: "entry-5", branchId: "topic-2" });

    await dispatchCallback({ data: packCallbackData("yes", false), messageId: 5 });

    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({
          buttonValue: "yes",
          forcedBranchId: "topic-2",
          forcedTreeEntryId: "entry-5",
        }),
      }),
    );
  });

  it("carries no forced routing when tapping an unrecorded button message", async () => {
    const { channel, runtime, submit, dispatchCallback } = makeChannel();
    await channel.start(runtime);

    await dispatchCallback({ data: packCallbackData("yes", false), messageId: 5 });

    const submitted = submit.mock.calls[0]?.[0];
    expect(submitted.metadata.buttonValue).toBe("yes");
    expect(submitted.metadata.forcedBranchId).toBeUndefined();
  });
});

describe("multi-select button taps", () => {
  const rows = [
    [
      { label: "Yes", value: "yes" },
      { label: "No", value: "no" },
    ],
    [{ label: "Maybe", value: "maybe" }],
  ];

  const notModified = () =>
    Object.assign(new Error("not modified"), {
      description: "Bad Request: message is not modified",
    });

  it("toggles a selection and re-renders the keyboard without submitting", async () => {
    const { channel, runtime, submit, api, multiSelects, dispatchCallback } = makeChannel();
    multiSelects.seed(5, rows);
    await channel.start(runtime);

    await dispatchCallback({ data: "btnM:yes", messageId: 5 });

    expect(submit).not.toHaveBeenCalled();
    expect(api.editMessageReplyMarkup).toHaveBeenCalledWith(42, 5, {
      reply_markup: {
        inline_keyboard: [
          [
            { text: "✅ Yes", callback_data: "btnM:yes" },
            { text: "No", callback_data: "btnM:no" },
          ],
          [{ text: "Maybe", callback_data: "btnM:maybe" }],
          [{ text: "Done (1)", callback_data: "btnD:" }],
        ],
      },
    });
  });

  it("accumulates rapid toggles — each render reflects the settled state", async () => {
    const { channel, runtime, api, multiSelects, dispatchCallback } = makeChannel();
    multiSelects.seed(5, rows);
    await channel.start(runtime);

    await dispatchCallback({ data: "btnM:yes", messageId: 5 });
    await dispatchCallback({ data: "btnM:maybe", messageId: 5 });

    expect(api.editMessageReplyMarkup).toHaveBeenLastCalledWith(42, 5, {
      reply_markup: {
        inline_keyboard: [
          [
            { text: "✅ Yes", callback_data: "btnM:yes" },
            { text: "No", callback_data: "btnM:no" },
          ],
          [{ text: "✅ Maybe", callback_data: "btnM:maybe" }],
          [{ text: "Done (2)", callback_data: "btnD:" }],
        ],
      },
    });
  });

  it("swallows the benign not-modified rejection when a toggle reproduces the prior markup", async () => {
    const { channel, runtime, submit, api, multiSelects, dispatchCallback } = makeChannel();
    multiSelects.seed(5, rows);
    await channel.start(runtime);

    await dispatchCallback({ data: "btnM:yes", messageId: 5 });
    // Toggling back off rebuilds the original markup — Telegram answers "message is not
    // modified". The toggle still stands: the following Done submits an empty selection.
    api.editMessageReplyMarkup.mockRejectedValueOnce(notModified());
    await dispatchCallback({ data: "btnM:yes", messageId: 5 });
    await dispatchCallback({ data: "btnD:", messageId: 5 });

    expect(fakeLog.warn).not.toHaveBeenCalledWith(
      expect.anything(),
      "multi-select keyboard re-render failed",
    );
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls[0]?.[0]?.text).toContain("without selecting any option");
  });

  it("submits the whole selection as one turn on Done, routed to the owning branch, and clears the keyboard", async () => {
    const { channel, runtime, submit, api, multiSelects, mappings, dispatchCallback } =
      makeChannel();
    multiSelects.seed(5, rows);
    mappings.set("5", { treeEntryId: "entry-5", branchId: "topic-2" });
    await channel.start(runtime);

    await dispatchCallback({ data: "btnM:yes", messageId: 5 });
    await dispatchCallback({ data: "btnM:maybe", messageId: 5 });
    await dispatchCallback({ data: "btnD:", messageId: 5 });
    await settle();

    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "The user finished the multi-select prompt you displayed, selecting: `yes`, `maybe`.",
        metadata: expect.objectContaining({
          buttonValues: ["yes", "maybe"],
          messageId: 5,
          forcedBranchId: "topic-2",
          forcedTreeEntryId: "entry-5",
        }),
      }),
    );
    // The keyboard removal is the last markup edit — enqueued through the send mutex so it
    // orders after any queued re-render.
    expect(api.editMessageReplyMarkup).toHaveBeenLastCalledWith(42, 5);
  });

  it("submits an explicit empty selection when nothing is selected", async () => {
    const { channel, runtime, submit, multiSelects, dispatchCallback } = makeChannel();
    multiSelects.seed(5, rows);
    await channel.start(runtime);

    await dispatchCallback({ data: "btnD:", messageId: 5 });

    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "The user finished the multi-select prompt you displayed, without selecting any option.",
        metadata: expect.objectContaining({ buttonValues: [] }),
      }),
    );
  });

  it("drops a repeated Done tap and later option taps instead of submitting twice", async () => {
    const { channel, runtime, submit, multiSelects, dispatchCallback } = makeChannel();
    multiSelects.seed(5, rows);
    await channel.start(runtime);

    await dispatchCallback({ data: "btnM:yes", messageId: 5 });
    await dispatchCallback({ data: "btnD:", messageId: 5 });
    await dispatchCallback({ data: "btnD:", messageId: 5 });
    await dispatchCallback({ data: "btnM:no", messageId: 5 });

    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("degrades an option tap when the selection state is lost", async () => {
    const { channel, runtime, submit, api, dispatchCallback } = makeChannel();

    await channel.start(runtime);

    await dispatchCallback({ data: "btnM:yes", messageId: 5 });
    await settle();
    // A second tap on the (now cleared) prompt is recognized as a duplicate, not another turn.
    await dispatchCallback({ data: "btnM:no", messageId: 5 });

    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining("selection state was lost"),
        metadata: expect.objectContaining({ buttonValue: "yes", messageId: 5 }),
      }),
    );
    expect(api.editMessageReplyMarkup).toHaveBeenCalledWith(42, 5);
  });

  it("degrades a Done tap when the selection state is lost", async () => {
    const { channel, runtime, submit, mappings, dispatchCallback } = makeChannel();
    mappings.set("5", { treeEntryId: "entry-5", branchId: "topic-2" });
    await channel.start(runtime);

    await dispatchCallback({ data: "btnD:", messageId: 5 });
    await settle();

    expect(submit).toHaveBeenCalledTimes(1);
    // Degraded turns force-route to the owning branch like any tap when the ledger resolves.
    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining("nothing was recorded"),
        metadata: expect.objectContaining({
          buttonValues: [],
          messageId: 5,
          forcedBranchId: "topic-2",
          forcedTreeEntryId: "entry-5",
        }),
      }),
    );
  });

  it("submits a bare degraded Done turn when the message id is absent", async () => {
    const { channel, runtime, submit, api, dispatchCallback } = makeChannel();
    await channel.start(runtime);

    await dispatchCallback({ data: "btnD:", messageId: null });

    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls[0]?.[0]?.metadata).toEqual({ buttonValues: [] });
    expect(api.editMessageReplyMarkup).not.toHaveBeenCalled();
  });

  it("drops a toggle without a message id", async () => {
    const { channel, runtime, submit, api, dispatchCallback } = makeChannel();
    await channel.start(runtime);

    await dispatchCallback({ data: "btnM:yes", messageId: null });

    expect(submit).not.toHaveBeenCalled();
    expect(api.editMessageReplyMarkup).not.toHaveBeenCalled();
  });

  it("drops multi-select taps from an unauthorized user", async () => {
    const { channel, runtime, submit, api, multiSelects, dispatchCallback } = makeChannel();
    multiSelects.seed(5, rows);
    await channel.start(runtime);

    await dispatchCallback({ data: "btnM:yes", messageId: 5, fromId: 999 });
    await dispatchCallback({ data: "btnD:", messageId: 5, fromId: 999 });

    expect(submit).not.toHaveBeenCalled();
    expect(api.editMessageReplyMarkup).not.toHaveBeenCalled();
  });

  it("does not re-add the keyboard when a toggle render is queued behind a Done", async () => {
    const { channel, runtime, submit, api, multiSelects, dispatchCallback } = makeChannel();
    multiSelects.seed(5, rows);
    await channel.start(runtime);

    // Occupy the send mutex so the toggle's re-render waits in the queue.
    let release: (() => void) | null = null;
    api.sendMessage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ message_id: 99 });
        }),
    );
    const holding = channel.shutdownStatus("holding…");
    await settle();

    // The toggle mutates state synchronously, then queues its render behind the mutex; the
    // Done tap finishes while that render is still queued.
    const toggling = dispatchCallback({ data: "btnM:yes", messageId: 5 });
    const finishing = dispatchCallback({ data: "btnD:", messageId: 5 });
    await settle();
    release?.();
    await Promise.all([holding, toggling, finishing]);
    await settle();

    // The queued render must not run: only the Done removal ever edits the markup.
    expect(api.editMessageReplyMarkup).toHaveBeenCalledTimes(1);
    expect(api.editMessageReplyMarkup).toHaveBeenCalledWith(42, 5);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls[0]?.[0]?.metadata).toEqual(
      expect.objectContaining({ buttonValues: ["yes"], messageId: 5 }),
    );
  });

  it("records no inbound row for a multi-select Done turn (the button message keeps its row)", async () => {
    const { channel, runtime, recorded } = makeChannel();
    await channel.start(runtime);

    await channel.respond({
      message: {
        text: "The user finished the multi-select prompt you displayed, selecting: `yes`.",
        channel: "telegram",
        receivedAt: new Date(),
        media: [],
        metadata: { messageId: 5, buttonValues: ["yes"] },
      },
      events: stream([
        { kind: "text", text: "Saved." },
        { kind: "result", stopReason: "done" },
      ]),
    });

    expect(recorded.map((row) => [row.messageId, row.direction])).toEqual([["1", "outgoing"]]);
  });
});

describe("error boundary", () => {
  it("logs grammy api errors", async () => {
    const { channel, runtime, triggerError } = makeChannel();
    await channel.start(runtime);

    const error = Object.create(GrammyError.prototype) as GrammyError;
    Object.assign(error, { error_code: 400, description: "bad request" });

    triggerError(error);

    expect(fakeLog.error).toHaveBeenCalledWith(
      expect.objectContaining({ errorCode: 400, description: "bad request" }),
      "telegram api rejected request",
    );
  });

  it("logs http errors", async () => {
    const { channel, runtime, triggerError } = makeChannel();
    await channel.start(runtime);

    const error = Object.create(HttpError.prototype) as HttpError;

    triggerError(error);

    expect(fakeLog.error).toHaveBeenCalledWith(expect.anything(), "could not reach telegram");
  });

  it("logs unknown errors", async () => {
    const { channel, runtime, triggerError } = makeChannel();
    await channel.start(runtime);

    triggerError(new Error("boom"));

    expect(fakeLog.error).toHaveBeenCalledWith(
      expect.anything(),
      "telegram update handling failed",
    );
  });
});

describe("respond error and result events", () => {
  it("sends a recoverable error notice", async () => {
    const { channel, runtime, calls } = makeChannel();
    await channel.start(runtime);

    await channel.respond({
      message: textMessage("telegram", "hi"),
      events: stream([{ kind: "error", message: "transient", recoverable: true }]),
    });

    expect(calls).toContainEqual({ type: "send", text: "⚠️ Error: transient" });
  });

  it("sends an unrecoverable error notice with a follow-up hint", async () => {
    const { channel, runtime, calls } = makeChannel();
    await channel.start(runtime);

    await channel.respond({
      message: textMessage("telegram", "hi"),
      events: stream([{ kind: "error", message: "fatal", recoverable: false }]),
    });

    const notice = calls.find((call) => call.text?.startsWith("⚠️ Error: fatal"));
    expect(notice?.text).toContain("needs your attention");
  });

  it("logs a result event that carries usage data", async () => {
    const { channel, runtime } = makeChannel();
    await channel.start(runtime);

    await channel.respond({
      message: textMessage("telegram", "hi"),
      events: stream([
        {
          kind: "result",
          stopReason: "done",
          sessionId: 100,
          result: { costUsd: 0.01, usage: { totalTokens: 42 } },
        } as unknown as AgentEvent,
      ]),
    });

    expect(fakeLog.info).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 100, costUsd: 0.01, tokens: 42 }),
      "exchange complete",
    );
  });
});

describe("status error handling", () => {
  it("swallows a typing action failure when no response is streaming", async () => {
    const { channel, runtime, api } = makeChannel();
    api.sendChatAction.mockRejectedValueOnce(new Error("nope"));
    await channel.start(runtime);

    channel.status("Gathering…");
    await settle();

    expect(api.sendChatAction).toHaveBeenCalled();
  });
});

describe("shutdownStatus error handling", () => {
  it("warns when the shutdown status update fails", async () => {
    const { channel, runtime, api } = makeChannel();
    api.sendMessage.mockRejectedValueOnce(new Error("send failed"));
    await channel.start(runtime);

    await channel.shutdownStatus("Wrapping up…");

    expect(fakeLog.warn).toHaveBeenCalledWith(expect.anything(), "shutdown status update failed");
  });
});

describe("message recording errors", () => {
  it("skips recording the inbound id when it is not numeric", async () => {
    const { channel, runtime, recorded } = makeChannel();
    await channel.start(runtime);

    await channel.respond({
      message: {
        text: "hi",
        channel: "telegram",
        receivedAt: new Date(),
        media: [],
        metadata: { messageId: "not-a-number" },
      } as never,
      events: stream([
        { kind: "text", text: "Hi" },
        { kind: "result", stopReason: "done" },
      ]),
    });

    expect(recorded).toEqual([
      {
        messageId: "1",
        routing: { treeEntryId: "entry-1", branchId: "topic-1" },
        direction: "outgoing",
        details: { label: "Hi" },
      },
    ]);
  });
});

describe("media handling", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const documentMessage = (overrides: Record<string, unknown> = {}) => ({
    message_id: 5,
    document: { file_id: "doc-1", file_name: "report.pdf", file_size: 1024 },
    ...overrides,
  });

  it("ignores media when allowMedia is disabled", async () => {
    const { channel, runtime, submit, dispatchMessage } = makeChannel({ allowMedia: false });
    await channel.start(runtime);

    await dispatchMessage(documentMessage());

    expect(submit).not.toHaveBeenCalled();
  });

  it("ignores unresolvable media messages", async () => {
    const { channel, runtime, submit, dispatchMessage } = makeChannel({ allowMedia: true });
    await channel.start(runtime);

    await dispatchMessage({ message_id: 5, location: { latitude: 1, longitude: 2 } });

    expect(submit).not.toHaveBeenCalled();
  });

  it("downloads media and submits an attachment", async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      arrayBuffer: async () => new ArrayBuffer(4),
    })) as unknown as typeof fetch;

    const { channel, runtime, submit, dispatchMessage } = makeChannel({
      allowMedia: true,
    });
    await channel.start(runtime);

    await dispatchMessage(documentMessage());

    expect(submit).toHaveBeenCalledWith(
      expect.objectContaining({ media: expect.arrayContaining([expect.anything()]) }),
    );
  });

  it("sets lastInboundMessageId for media of any kind (react_to_message default target)", async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      arrayBuffer: async () => new ArrayBuffer(4),
    })) as unknown as typeof fetch;

    const { channel, runtime, dispatchMessage } = makeChannel({
      allowMedia: true,
    });
    await channel.start(runtime);

    await dispatchMessage(documentMessage({ message_id: 55 }));

    // lastInboundId is set before the download, so the react_to_message default targets media
    // of any kind, not just text.
    expect(channel.lastInboundMessageId).toBe(55);
  });

  it("fires typing before downloading an inbound media message", async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      arrayBuffer: async () => new ArrayBuffer(4),
    })) as unknown as typeof fetch;

    const { channel, runtime, api, submit, dispatchMessage } = makeChannel({
      allowMedia: true,
    });
    await channel.start(runtime);

    await dispatchMessage(documentMessage());

    expect(api.sendChatAction).toHaveBeenCalledWith(42, "typing");
    expect(submit).toHaveBeenCalled();
  });

  it("notifies with the size message when the file is too large", async () => {
    const { channel, runtime, submit, calls, dispatchMessage } = makeChannel({
      allowMedia: true,
    });
    await channel.start(runtime);

    await dispatchMessage(
      documentMessage({
        document: { file_id: "doc-1", file_name: "huge.bin", file_size: 21 * 1024 * 1024 },
      }),
    );

    expect(submit).not.toHaveBeenCalled();
    const notice = calls.find((call) => call.type === "send");
    expect(notice?.text).toContain("File too large");
  });

  it("sends a generic notice when the download fails", async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: false,
      status: 500,
      arrayBuffer: async () => new ArrayBuffer(0),
    })) as unknown as typeof fetch;

    const { channel, runtime, submit, calls, dispatchMessage } = makeChannel({
      allowMedia: true,
    });
    await channel.start(runtime);

    await dispatchMessage(documentMessage());

    expect(submit).not.toHaveBeenCalled();
    expect(calls).toContainEqual({
      type: "send",
      text: "Failed to download the file. Please try again.",
    });
  });

  it("swallows a failure while sending the media failure notice", async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: false,
      status: 500,
      arrayBuffer: async () => new ArrayBuffer(0),
    })) as unknown as typeof fetch;

    const { channel, runtime, api, dispatchMessage } = makeChannel({
      allowMedia: true,
    });
    api.sendMessage.mockRejectedValueOnce(new Error("send failed"));
    await channel.start(runtime);

    await dispatchMessage(documentMessage());

    expect(fakeLog.warn).toHaveBeenCalledWith(expect.anything(), "media failure notice failed");
  });
});

describe("forced routing with no reply target", () => {
  it("leaves the message untouched when there is no reply-to id", async () => {
    const { channel, runtime, submit, dispatchText } = makeChannel();
    await channel.start(runtime);

    await dispatchText("plain message");

    const submitted = submit.mock.calls[0]?.[0];
    expect(submitted.metadata.forcedBranchId).toBeUndefined();
  });
});

describe("deliver", () => {
  it("sends the delivery text and tracks the last outbound id", async () => {
    const { channel, runtime, calls } = makeChannel({ pushNotifications: false });
    await channel.start(runtime);

    await channel.deliver({ text: "scheduled reminder" });

    expect(calls).toContainEqual({ type: "send", text: rendered("scheduled reminder") });
    expect(channel.lastOutboundMessageId).toBe(1);
  });
});

describe("status while streaming with a failing renderer", () => {
  it("swallows a transient render failure", async () => {
    const { channel, runtime, api } = makeChannel();
    await channel.start(runtime);

    const { events, push, end } = pushableStream();
    const responding = channel.respond({ message: textMessage("telegram", "hi"), events });
    await settle();

    api.sendMessage.mockRejectedValueOnce(new Error("render failed"));
    channel.status("Pondering…");
    await settle();

    push({ kind: "text", text: "Answer" });
    end();
    await responding;
  });
});

describe("stop", () => {
  it("stops the bot when it is running", async () => {
    const { channel, runtime, setRunning, botStop } = makeChannel();
    await channel.start(runtime);
    setRunning(true);

    await channel.stop();

    expect(botStop).toHaveBeenCalledTimes(1);
  });

  it("does nothing when the bot is not running", async () => {
    const { channel, runtime, botStop } = makeChannel();
    await channel.start(runtime);

    await channel.stop();

    expect(botStop).not.toHaveBeenCalled();
  });
});

describe("runtime guard", () => {
  it("throws when handling a message before start", async () => {
    const { channel } = makeChannel();

    await expect(
      channel.respond({
        message: textMessage("telegram", "hi"),
        events: stream([{ kind: "result", stopReason: "done" }]),
      }),
    ).rejects.toThrow("telegram channel not started");
  });
});

describe("command menu (R10)", () => {
  it("registers every command via setMyCommands on start", async () => {
    const { channel, runtime, api } = makeChannel();
    await channel.start(runtime);

    expect(api.setMyCommands).toHaveBeenCalledTimes(1);
    expect(api.setMyCommands).toHaveBeenCalledWith(BOT_COMMANDS);
  });

  it("covers the full R10 command set with valid names and descriptions", () => {
    // Command names are lowercase and start with a letter (Telegram Bot API constraints); descriptions
    // are 3–256 chars. Verified per DLT-181 KD11.
    for (const { command, description } of BOT_COMMANDS) {
      expect(command).toMatch(/^[a-z][a-z0-9_]{0,31}$/);
      expect(description.length).toBeGreaterThanOrEqual(3);
      expect(description.length).toBeLessThanOrEqual(256);
    }

    expect(BOT_COMMANDS.map((c) => c.command)).toEqual([
      "new",
      "queue",
      "stop",
      "checkpoint",
      "back",
      "rollback",
      "skill",
      "tasks",
      "reload",
    ]);
  });

  it("indicates the argument form for argument-taking commands", () => {
    const byName = Object.fromEntries(BOT_COMMANDS.map((c) => [c.command, c.description]));
    expect(byName.new).toMatch(/\/new </);
    expect(byName.queue).toMatch(/\/queue </);
    expect(byName.skill).toMatch(/\/skill </);
    // /checkpoint and /back stream trailing text as the first tangent / main-line turn.
    expect(byName.checkpoint).toMatch(/\/checkpoint </);
    expect(byName.back).toMatch(/\/back </);
    // /rollback discards trailing text (replays only the original triggering turn).
    expect(byName.rollback).not.toMatch(/\/rollback </);
  });

  it("does not fail startup when setMyCommands rejects (best-effort)", async () => {
    const { channel, runtime, api } = makeChannel();
    api.setMyCommands.mockRejectedValueOnce(new Error("telegram unreachable"));
    await expect(channel.start(runtime)).resolves.toBeUndefined();
  });
});

/** Yields events verbatim without prepending a synthetic `agent_start`. */
async function* rawStream(events: AgentEvent[]): AsyncGenerator<AgentEvent> {
  for (const event of events) yield event;
}

describe("lazy renderer and preparation handoff", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders status lines containing markdown characters literally in italics and ignores empty status text (AC2)", async () => {
    const { channel, runtime, api } = makeChannel();
    await channel.start(runtime);

    // Empty status is a no-op (never sends empty text that Telegram rejects with 400).
    channel.status("");
    await settle();
    expect(api.sendMessage).not.toHaveBeenCalled();

    const custom = "Working on _my_project_ *now*…";
    channel.status(custom);
    await settle();

    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    expect(api.sendMessage).toHaveBeenCalledWith(42, custom, {
      entities: [{ type: "italic", offset: 0, length: custom.length }],
    });

    const followUp = "Still _thinking_ *hard*…";
    channel.status(followUp);
    await settle();

    expect(api.editMessageText).toHaveBeenCalledWith(42, 1, followUp, {
      entities: [{ type: "italic", offset: 0, length: followUp.length }],
    });
  });

  it("serializes a deferred in-flight lead-in send behind startStreamingRenderer so message 1 is reclaimed (AC9)", async () => {
    const { channel, runtime, api, calls } = makeChannel();
    await channel.start(runtime);

    const sendGate = Promise.withResolvers<{ message_id: number }>();
    api.sendMessage.mockImplementationOnce(async (_chat, text) => {
      calls.push({ type: "send", text });
      return sendGate.promise;
    });

    // Fire-and-forget generation status with no settle() before respond().
    channel.status("Generating response…");
    const responding = channel.respond({
      message: textMessage("telegram", "hi"),
      events: stream([
        { kind: "text", text: "Final answer." },
        { kind: "result", stopReason: "done" },
      ]),
    });

    await settle();
    // Claim and final edit have not run while the initial send is still pending.
    expect(calls.filter((call) => call.type === "edit")).toEqual([]);

    sendGate.resolve({ message_id: 1 });
    await responding;

    expect(calls.filter((call) => call.type !== "action")).toEqual([
      { type: "send", text: "Generating response…" },
      { type: "edit", messageId: 1, text: "Final answer." },
    ]);
  });

  it("edits immediately (unthrottled) when tool-start or mid-run status arrives right after agent_start (AC10)", async () => {
    for (const nextEvent of [
      { kind: "tool-start", toolCallId: "t1", toolName: "read", args: { path: "notes.md" } },
      { kind: "status", text: "Provider hiccup — retrying…" },
    ] as AgentEvent[]) {
      const { channel, runtime, calls } = makeChannel();
      await channel.start(runtime);

      channel.status("Generating response…");
      const { events, push, end } = pushableStream();
      const responding = channel.respond({ message: textMessage("telegram", "hi"), events });
      await settle();

      // 0 ms elapsed since agent_start: StreamRenderer.lastEditAt is 0, so EDIT_THROTTLE_MS does not drop it.
      push(nextEvent);
      await settle();

      const editsBeforeFinalize = calls.filter((call) => call.type === "edit");
      expect(editsBeforeFinalize).toHaveLength(1);
      expect(editsBeforeFinalize[0]?.messageId).toBe(1);

      push({ kind: "text", text: "Done." });
      push({ kind: "result", stopReason: "done" });
      end();
      await responding;

      expect(calls.filter((call) => call.type === "send")).toHaveLength(1);
      expect(calls.filter((call) => call.type === "edit").at(-1)?.messageId).toBe(1);
    }
  });

  it("deletes the lead-in on result-only and in-band error turns without recording it in channel_messages (AC11)", async () => {
    // 1. Empty result turn
    {
      const { channel, runtime, calls, recorded } = makeChannel();
      await channel.start(runtime);

      channel.status("Generating response…");
      await channel.respond({
        message: textMessage("telegram", "hi"),
        events: stream([{ kind: "result", stopReason: "done" }]),
      });

      expect(calls.filter((call) => call.type !== "action")).toEqual([
        { type: "send", text: "Generating response…" },
        { type: "delete", messageId: 1 },
      ]);
      expect(recorded.filter((r) => r.messageId === "1")).toEqual([]);
    }

    // 2. In-band error turn: lead-in (id 1) is deleted with no row; error notice (id 2) records out-of-conversation per R19.
    {
      const { channel, runtime, calls, recorded } = makeChannel();
      await channel.start(runtime);

      channel.status("Generating response…");
      await channel.respond({
        message: textMessage("telegram", "hi"),
        events: stream([
          { kind: "error", message: "boom", recoverable: true, errorKind: "provider" },
        ]),
      });

      expect(calls.filter((call) => call.type !== "action")).toEqual([
        { type: "send", text: "Generating response…" },
        { type: "send", text: "⚠️ Error: boom" },
        { type: "delete", messageId: 1 },
      ]);
      expect(recorded.filter((r) => r.messageId === "1")).toEqual([]);
      expect(recorded).toContainEqual(
        expect.objectContaining({
          messageId: "2",
          direction: "outgoing",
          details: expect.objectContaining({ inConversation: false }),
        }),
      );
    }
  });

  it("forwards pre-agent_start status events onto the single lead-in even while showLeadIn is in flight (AC12)", async () => {
    const { channel, runtime, calls } = makeChannel();
    await channel.start(runtime);

    channel.status("Checking conversation topic…");
    // No settle(): lead-in send is still in flight when leading compaction status arrives.
    const events = (async function* (): AsyncGenerator<AgentEvent> {
      yield { kind: "status", text: "Compacting conversation…" };
      // before_agent_start skill check arrives while renderer is still unpublished.
      channel.status("Checking for relevant skills…");
      // Coordinator's generation status arrives on first agent_start.
      channel.status("Generating response…");
      yield { kind: "agent_start" };
      yield { kind: "text", text: "Answer after compaction." };
      yield { kind: "result", stopReason: "done" };
    })();

    await channel.respond({ message: textMessage("telegram", "hi"), events });

    expect(calls.filter((call) => call.type !== "action")).toEqual([
      { type: "send", text: "Checking conversation topic…" },
      { type: "edit", messageId: 1, text: "Compacting conversation…" },
      { type: "edit", messageId: 1, text: "Checking for relevant skills…" },
      { type: "edit", messageId: 1, text: "Generating response…" },
      { type: "edit", messageId: 1, text: "Answer after compaction." },
    ]);
  });

  it("handles pre-agent_start error/result without dropping them, leaves lead-in intact on empty/status-only streams while stopping typing, and cleans up on mid-loop throw (AC7)", async () => {
    // 1. Pre-agent_start error (no agent_start): sends error notice and deletes existing lead-in.
    {
      const { channel, runtime, calls } = makeChannel();
      await channel.start(runtime);

      channel.status("Checking conversation topic…");
      await settle();

      await channel.respond({
        message: textMessage("telegram", "hi"),
        events: rawStream([
          { kind: "error", message: "no API key", recoverable: false, errorKind: "auth" },
        ]),
      });

      expect(calls.filter((call) => call.type === "send").map((c) => c.text)).toEqual([
        "Checking conversation topic…",
        "⚠️ Error: no API key\n\nThis needs your attention — the next message won't recover on its own.",
      ]);
      expect(calls).toContainEqual({ type: "delete", messageId: 1 });
    }

    // 2. Pre-agent_start result (e.g. handled pi command, no agent_start): deletes existing lead-in.
    {
      const { channel, runtime, calls } = makeChannel();
      await channel.start(runtime);

      channel.status("Checking conversation topic…");
      await settle();

      await channel.respond({
        message: textMessage("telegram", "hi"),
        events: rawStream([{ kind: "result", stopReason: "done" }]),
      });

      expect(calls.filter((call) => call.type !== "action")).toEqual([
        { type: "send", text: "Checking conversation topic…" },
        { type: "delete", messageId: 1 },
      ]);
    }

    // 3. Empty stream and leading-status-only stream: return without deleting lead-in, and stop typing interval.
    vi.useFakeTimers();
    for (const events of [
      rawStream([]),
      rawStream([{ kind: "status", text: "Compacting conversation…" }]),
    ]) {
      const { channel, runtime, api, calls } = makeChannel();
      await channel.start(runtime);

      channel.status("Checking conversation topic…");
      await Promise.resolve();
      await Promise.resolve();

      await channel.respond({ message: textMessage("telegram", "hi"), events });
      const actionsAfterReturn = api.sendChatAction.mock.calls.length;

      // Advance well past the 5s typing refresh interval — no further typing action may fire.
      await vi.advanceTimersByTimeAsync(15_000);
      expect(api.sendChatAction.mock.calls.length).toBe(actionsAfterReturn);
      expect(calls.filter((call) => call.type === "delete")).toEqual([]);
    }

    // 4. Mid-loop throw after agent_start: stops typing, clears activeRenderer, leaves message 1 untouched.
    {
      const { channel, runtime, api, calls } = makeChannel();
      await channel.start(runtime);

      channel.status("Generating response…");
      await Promise.resolve();
      await Promise.resolve();

      const throwing = (async function* (): AsyncGenerator<AgentEvent> {
        yield { kind: "agent_start" };
        throw new Error("stream boom");
      })();

      await expect(
        channel.respond({ message: textMessage("telegram", "hi"), events: throwing }),
      ).rejects.toThrow("stream boom");

      const actionsAfterThrow = api.sendChatAction.mock.calls.length;
      await vi.advanceTimersByTimeAsync(15_000);
      expect(api.sendChatAction.mock.calls.length).toBe(actionsAfterThrow);
      expect(calls.filter((call) => call.type === "delete")).toEqual([]);

      // activeRenderer was cleared in finally: a follow-up status uses the lead-in path, not the dead renderer.
      channel.status("Next turn prep…");
      await Promise.resolve();
      await Promise.resolve();
      expect(calls.filter((call) => call.type === "send")).toHaveLength(2);
    }
  });

  it("ignores a second agent_start mid-exchange so a retry status stays visible (AC6)", async () => {
    const { channel, runtime, calls } = makeChannel();
    await channel.start(runtime);

    channel.status("Generating response…");
    await channel.respond({
      message: textMessage("telegram", "hi"),
      events: stream([
        { kind: "text", text: "Partial" },
        { kind: "status", text: "Provider hiccup — retrying…" },
        { kind: "agent_start" },
        { kind: "turn-start", retry: true },
        { kind: "text", text: "Complete." },
        { kind: "result", stopReason: "done" },
      ]),
    });

    expect(calls.filter((call) => call.type !== "action")).toEqual([
      { type: "send", text: "Generating response…" },
      { type: "edit", messageId: 1, text: rendered("Partial\n\n_Provider hiccup — retrying…_") },
      { type: "edit", messageId: 1, text: "Complete." },
    ]);
  });

  it("delegates a queued showLeadIn call to activeRenderer instead of spawning an orphaned second message (AC13)", async () => {
    const { channel, runtime, api, calls } = makeChannel();
    await channel.start(runtime);

    const sendGate = Promise.withResolvers<{ message_id: number }>();
    api.sendMessage.mockImplementationOnce(async (_chat, text) => {
      calls.push({ type: "send", text });
      return sendGate.promise;
    });

    // 1. Generation status acquires mutex and awaits sendGate.
    channel.status("Generating response…");
    // 2. agent_start queues startStreamingRenderer behind it on the mutex (activeRenderer still null).
    const { events, push, end } = pushableStream();
    const responding = channel.respond({ message: textMessage("telegram", "hi"), events });
    await settle();
    // 3. Another status arrives while activeRenderer is still null → queues showLeadIn behind startStreamingRenderer.
    channel.status("Mid-run status…");

    // Release the gate so mutex drains: showLeadIn(gen) → startStreamingRenderer → showLeadIn(mid-run).
    sendGate.resolve({ message_id: 1 });
    await settle();

    // The queued showLeadIn delegated to activeRenderer.showTransient on message 1 — NO second sendMessage.
    expect(calls.filter((call) => call.type === "send")).toEqual([
      { type: "send", text: "Generating response…" },
    ]);
    expect(calls.filter((call) => call.type === "edit")).toEqual([
      { type: "edit", messageId: 1, text: "Mid-run status…" },
    ]);

    push({ kind: "text", text: "All done." });
    push({ kind: "result", stopReason: "done" });
    end();
    await responding;

    expect(calls.filter((call) => call.type === "send")).toHaveLength(1);
    expect(calls.filter((call) => call.type === "edit").at(-1)).toEqual({
      type: "edit",
      messageId: 1,
      text: "All done.",
    });
  });

  it("logs a warning on showLeadIn failure (fresh send and edit) without breaking the renderer or aborting the response (AC14)", async () => {
    // 1. Fresh sendMessage fails: warns, leadInMessageId stays null, finalize sends fresh.
    {
      const { channel, runtime, api, calls } = makeChannel();
      await channel.start(runtime);

      api.sendMessage.mockRejectedValueOnce(new Error("network down"));
      channel.status("Generating response…");
      await channel.respond({
        message: textMessage("telegram", "hi"),
        events: stream([
          { kind: "text", text: "Recovered reply." },
          { kind: "result", stopReason: "done" },
        ]),
      });

      expect(fakeLog.warn).toHaveBeenCalledWith(expect.anything(), "lead-in status failed");
      expect(calls.filter((call) => call.type === "send")).toEqual([
        { type: "send", text: "Recovered reply." },
      ]);
    }

    // 2. Edit of existing lead-in fails: warns, leadInMessageId stays 1, renderer is unbroken and edits id 1 in place.
    {
      const { channel, runtime, api, calls } = makeChannel();
      await channel.start(runtime);

      channel.status("Checking conversation topic…");
      await settle();

      api.editMessageText.mockRejectedValueOnce(new Error("transient 502"));
      channel.status("Generating response…");
      await channel.respond({
        message: textMessage("telegram", "hi"),
        events: stream([
          { kind: "text", text: "Edited in place." },
          { kind: "result", stopReason: "done" },
        ]),
      });

      expect(fakeLog.warn).toHaveBeenCalledWith(expect.anything(), "lead-in status failed");
      expect(calls.filter((call) => call.type !== "action")).toEqual([
        { type: "send", text: "Checking conversation topic…" },
        { type: "edit", messageId: 1, text: "Edited in place." },
      ]);
    }
  });

  it("excludes generation status from the ledger and pin_message, and honors pushNotifications on fresh sends (AC15)", async () => {
    // 1. pushNotifications: true → fresh lead-in sends silently, no premature copyMessage, ledger stores only final text.
    {
      const { channel, runtime, api, calls, recorded } = makeChannel({
        pushNotifications: true,
        pushNotificationMinSeconds: 60,
      });
      await channel.start(runtime);

      channel.status("Generating response…");
      const { events, push, end } = pushableStream();
      const responding = channel.respond({ message: textMessage("telegram", "hi"), events });
      await settle();

      expect(api.sendMessage).toHaveBeenCalledTimes(1);
      expect(api.sendMessage).toHaveBeenCalledWith(42, "Generating response…", {
        entities: [{ type: "italic", offset: 0, length: "Generating response…".length }],
        disable_notification: true,
      });
      expect(calls.filter((call) => call.type === "copy")).toEqual([]);

      push({ kind: "text", text: "Final reply." });
      push({ kind: "result", stopReason: "done" });
      end();
      await responding;

      expect(recorded).toEqual([
        expect.objectContaining({
          messageId: "1",
          direction: "outgoing",
          details: { label: "Final reply." },
        }),
      ]);
    }

    // 2. pushNotifications: false → fresh lead-in omits disable_notification (default notification behavior per R24).
    {
      const { channel, runtime, api } = makeChannel({ pushNotifications: false });
      await channel.start(runtime);

      channel.status("Generating response…");
      await settle();

      expect(api.sendMessage).toHaveBeenCalledWith(42, "Generating response…", {
        entities: [{ type: "italic", offset: 0, length: "Generating response…".length }],
      });
    }

    // 3. pin_message on a no-text turn with a generation-status lead-in still settles requestPin() to null.
    {
      const { channel, runtime, api } = makeChannel();
      await channel.start(runtime);

      channel.status("Generating response…");
      const { events, push, end } = pushableStream();
      const responding = channel.respond({ message: textMessage("telegram", "hi"), events });
      await settle();

      const pin = channel.requestPin();
      push({ kind: "tool-start", toolCallId: "p1", toolName: "pin_message", args: {} });
      await expect(pin).resolves.toBeNull();
      expect(api.pinChatMessage).not.toHaveBeenCalled();

      push({ kind: "result", stopReason: "done" });
      end();
      await responding;
    }
  });

  it("composes a generation-status lead-in with text-only headers, reaction-bearing headers, and >4096-char overflow (AC16)", async () => {
    // 1. Text-only decision header anchors above body through finalization.
    {
      const { channel, runtime, calls } = makeChannel();
      await channel.start(runtime);

      channel.status("Generating response…");
      await channel.respond({
        message: textMessage("telegram", "hi"),
        events: stream([
          { kind: "text", text: "Answer body." },
          { kind: "result", stopReason: "done" },
        ]),
        header: { label: "📌 Checkpoint set", note: "parked", rollbackable: true },
      });

      expect(calls.filter((call) => call.type !== "action")).toEqual([
        { type: "send", text: "Generating response…" },
        { type: "edit", messageId: 1, text: rendered("_📌 Checkpoint set — parked_") },
        {
          type: "edit",
          messageId: 1,
          text: rendered("_📌 Checkpoint set — parked_\n\nAnswer body."),
        },
      ]);
    }

    // 1b. A text-only header on a turn with no text: the lead-in is kept and carries the header.
    {
      const { channel, runtime, calls } = makeChannel();
      await channel.start(runtime);

      channel.status("Generating response…");
      await channel.respond({
        message: textMessage("telegram", "hi"),
        events: stream([{ kind: "result", stopReason: "done" }]),
        header: { label: "📌 Checkpoint set", note: "parked", rollbackable: true },
      });

      expect(calls.filter((call) => call.type !== "action")).toEqual([
        { type: "send", text: "Generating response…" },
        { type: "edit", messageId: 1, text: rendered("_📌 Checkpoint set — parked_") },
      ]);
    }

    // 2. Reaction-bearing header renders no text header prefix and applies emoji after finalize.
    {
      const { channel, runtime, api, calls } = makeChannel();
      await channel.start(runtime);

      channel.status("Generating response…");
      await channel.respond({
        message: textMessage("telegram", "hi"),
        events: stream([
          { kind: "text", text: "Fresh topic answer." },
          { kind: "result", stopReason: "done" },
        ]),
        header: { label: "🆕 New topic", note: "fresh", rollbackable: true, reaction: "🔥" },
      });

      expect(calls.filter((call) => call.type !== "action")).toEqual([
        { type: "send", text: "Generating response…" },
        { type: "edit", messageId: 1, text: "Fresh topic answer." },
      ]);
      expect(api.setMessageReaction).toHaveBeenCalledWith(42, 1, [{ type: "emoji", emoji: "🔥" }]);
    }

    // 3. Streamed text exceeding 4096 chars commits chunk 1 onto message 1 and sends the tail as message 2 at finalize.
    {
      const { channel, runtime, calls } = makeChannel();
      await channel.start(runtime);

      channel.status("Generating response…");
      const para1 = "A".repeat(3000);
      const para2 = "B".repeat(2000);
      const { events, push, end } = pushableStream();
      const responding = channel.respond({ message: textMessage("telegram", "hi"), events });
      await settle();

      push({ kind: "text", text: `${para1}\n\n${para2}` });
      await settle();

      // Overflow commit edited message 1 in place with chunk 1; tail is held until finalize.
      expect(calls.filter((call) => call.type !== "action")).toEqual([
        { type: "send", text: "Generating response…" },
        { type: "edit", messageId: 1, text: para1 },
      ]);

      push({ kind: "result", stopReason: "done" });
      end();
      await responding;

      expect(calls.filter((call) => call.type !== "action")).toEqual([
        { type: "send", text: "Generating response…" },
        { type: "edit", messageId: 1, text: para1 },
        { type: "send", text: para2 },
      ]);
    }
  });
});
