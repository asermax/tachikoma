import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Bot } from "grammy";
import { vi } from "vitest";

import type { ChannelRuntime } from "../../src/channels/types.ts";
import type { InboundMessage } from "../../src/domain/message.ts";
import {
  type RecordDetails,
  TelegramChannel,
  type TelegramChannelOptions,
} from "../../src/extensions/telegram/channel.ts";
import { MultiSelectRegistry } from "../../src/extensions/telegram/multiselect.ts";
import type { Logger } from "../../src/log.ts";
import { fakeLogger } from "../git/helpers.ts";

export interface ApiCall {
  type: "send" | "edit" | "delete" | "copy" | "action";
  messageId?: number;
  text?: string;
}

export type UpdateHandler = (ctx: unknown) => Promise<void> | void;

export interface MessageRouting {
  treeEntryId: string;
  branchId: string;
}

/**
 * A ledger row the fake store serves — routing plus the quote-recovery metadata seeds (R18/R19).
 * Omitted flags default the way the real store does: in-conversation, bottom of its direction
 * (tests that seed a bare routing behave like the pre-ledger bottom-of-conversation row).
 */
export interface LedgerRow extends MessageRouting {
  label?: string | null;
  inConversation?: boolean;
  isLatestInConversation?: boolean;
}

export interface RecordedMessage {
  messageId: string;
  routing: MessageRouting;
  direction: "incoming" | "outgoing";
  details?: RecordDetails;
}

/** Non-action Telegram API calls (`send`, `edit`, `delete`, `copy`), filtering out typing actions. */
export const messageCalls = (calls: readonly ApiCall[]): ApiCall[] =>
  calls.filter((call) => call.type !== "action");

/**
 * Build a `TelegramChannel` wired to a recording structural fake grammY `Bot`, ledger store,
 * and `ChannelRuntime`. Shared across unit and offline-pi channel suites.
 */
export const createTestChannel = (
  overrides: Partial<TelegramChannelOptions> = {},
  log: Logger = fakeLogger(),
) => {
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

  const botStop = vi.fn<() => Promise<void>>(async () => {
    running = false;
  });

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
    stop: botStop,
  } as unknown as Bot;

  const stop = vi.fn<() => Promise<void>>(async () => {});
  const submit = vi.fn<(message: InboundMessage) => void>();
  const runtime: ChannelRuntime = { log, submit };
  const multiSelects = new MultiSelectRegistry();

  const channel = new TelegramChannel(bot, {
    chatId: 42,
    allowMedia: false,
    pushNotifications: false,
    pushNotificationMinSeconds: 0,
    collapseIntensiveWork: true,
    intensiveWorkThreshold: 4,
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
    botStop,
  };
};
