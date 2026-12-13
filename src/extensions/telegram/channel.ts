import { join } from "node:path";
import { type Bot, GrammyError, HttpError } from "grammy";
import type { Message, ReactionTypeEmoji } from "grammy/types";

import type { Channel, ChannelRuntime, Delivery, Exchange } from "../../channels/types.ts";
import type { DecisionHeader, InboundMessage } from "../../domain/message.ts";
import type { Logger } from "../../log.ts";
import { buildMultiSelectKeyboard, unpackCallbackData } from "./buttons.ts";
import type { TelegramPayload } from "./entities.ts";
import {
  isButtonDrivenTurn,
  mapButtonTap,
  mapMediaMessage,
  mapMultiSelectDone,
  mapMultiSelectStateLostDone,
  mapMultiSelectStateLostToggle,
  mapReaction,
  mapTextMessage,
  replyTargetId,
} from "./inbound.ts";
import {
  buildAttachment,
  downloadMedia,
  generateMediaFilename,
  MediaTooLargeError,
  resolveMedia,
} from "./media.ts";
import type { MultiSelectRegistry } from "./multiselect.ts";
import { Mutex } from "./mutex.ts";
import type { ChannelMessageDirection } from "./schema.ts";
import {
  deliverText,
  editWithFallback,
  forceNotification,
  isMessageNotModifiedError,
  type SentChunk,
  sendWithFallback,
  startTyping,
} from "./sending.ts";
import { composeDecisionHeaderText, StreamRenderer } from "./streaming.ts";

/** A Telegram message's place in the daily trunk: which tree entry and which branch produced it. */
export interface MessageRouting {
  treeEntryId: string;
  branchId: string;
}

/** A ledger row resolved by message id: trunk routing plus the content metadata for quotes. */
export interface ResolvedChannelMessage extends MessageRouting {
  /** Bounded content label, or null when blank / never recorded (pre-ledger rows). */
  label: string | null;
}

/** Optional per-message ledger details; omitted fields never overwrite on re-record. */
export interface RecordDetails {
  /** Bounded content label for reaction/reply quotes (blank normalizes to null). */
  label?: string | null;
  /** Whether the message belongs to the conversation surface (default true). */
  inConversation?: boolean;
}

/**
 * Persists every final Telegram message sent/received while a trunk is active — routing plus
 * a bounded content label — so a reply/reaction/button can be force-routed to its branch and
 * its content recovered for an identifying quote. `details` fields apply on insert and on
 * re-record only when supplied, so a re-record never clobbers a previously written label.
 */
export interface ChannelMessageStore {
  /**
   * Record a message in the ledger. Never throws — a recording failure is logged and
   * skipped, so it can't break a send that already succeeded.
   */
  record(
    messageId: string,
    routing: MessageRouting,
    direction: ChannelMessageDirection,
    details?: RecordDetails,
  ): void;
  /** Resolve a recorded message to its ledger row, or null when unrecorded. */
  resolve(messageId: string): ResolvedChannelMessage | null;
  /**
   * Whether the recorded message is the bottom-most row of its side of the exchange —
   * in-conversation and the newest such row of its direction on its tree entry. Unlike
   * resolve()'s keyed lookup this costs a query, so ask only when the answer matters
   * (quote suppression).
   */
  isConversationBottom(messageId: string): boolean;
}

export interface TelegramChannelOptions {
  chatId: number;
  allowMedia: boolean;
  pushNotifications: boolean;
  /** Minimum streamed-response duration (seconds) before a completion push is forced. */
  pushNotificationMinSeconds: number;
  /** Collapse intensive-work sections into an expandable blockquote (DLT-064); false renders as today. */
  collapseIntensiveWork: boolean;
  /** Tool→text boundaries a message must exceed to activate collapse (DLT-064); a trigger, not a quota. */
  intensiveWorkThreshold: number;
  mediaDir: string;
  /** Abort the in-flight agent run — wired from sessions.abortExchange. */
  stop: () => Promise<void>;
  /** Record/lookup message→branch mappings for reply-to routing. */
  store: ChannelMessageStore;
  /**
   * Per-message selection state for multi-select button prompts, seeded by the tool at send and
   * toggled/submitted here on tap (shared instance — see index.ts wiring). Narrowed to the
   * surface the channel consumes, mirroring the store dependency (DES-002).
   */
  multiSelects: Pick<MultiSelectRegistry, "toggle" | "finish" | "isFinished">;
  /**
   * The trunk routing for the message just produced/received (live leaf entry + live branch id), or
   * null when no trunk is active. Read post-append so the tree entry id exists.
   */
  currentRouting: () => MessageRouting | null;
}

export const STOP_COMMAND = "/stop";
export const STOP_ACKNOWLEDGEMENT = "⏹ Stopped.";

/**
 * Every slash command registered in Telegram's command menu (R10). Command names are lowercase and
 * ≤32 chars; descriptions are 3–256 chars (Telegram Bot API constraints — verified, see DLT-181 KD11).
 * Argument-taking commands indicate their argument form in the description; the rest take none.
 */
export const BOT_COMMANDS = [
  { command: "new", description: "Start a new topic — /new <first message>" },
  { command: "queue", description: "Queue a message for the next turn — /queue <message>" },
  { command: "stop", description: "Stop the current response" },
  {
    command: "checkpoint",
    description: "Park the main line here — /checkpoint <first tangent message>",
  },
  { command: "back", description: "Fold the side topic back — /back <first main-line message>" },
  { command: "rollback", description: "Undo the last automatic topic decision" },
  { command: "skill", description: "Load a skill — /skill <name>" },
  { command: "tasks", description: "Show and manage scheduled tasks" },
  { command: "reload", description: "Reload skills and resources from disk" },
] as const;

/**
 * Appended to a text/media reply whose target couldn't be resolved, so the agent
 * knows the turn was routed to the current conversation rather than the original one.
 */
export const UNRESOLVED_REPLY_HINT =
  "\n\n(This reply could not be matched to its original conversation, so it is being handled in the current one.)";

/** Notice sent when a reaction targets a message whose owning session can't be found. */
export const UNRESOLVED_REACTION_NOTICE =
  "I couldn't find the conversation that message belongs to, so I couldn't apply your reaction there.";

/**
 * Agent tools that deliver their own notifying message (a file, an inline-button
 * message, or — for pin_message — the audible pin fired inline at its tool-start).
 * When one runs the user is pushed by that tool, so forcing an extra push on the
 * streamed response would double-notify — the copy-delete is skipped.
 */
const NOTIFYING_TOOLS = new Set(["send_telegram_file", "pin_message", "send_message_with_buttons"]);

export class TelegramChannel implements Channel {
  readonly name = "telegram";

  private readonly bot: Bot;
  private readonly options: TelegramChannelOptions;
  private readonly mutex = new Mutex();
  private runtime: ChannelRuntime | null = null;
  private lastInboundId: number | null = null;
  private lastOutboundId: number | null = null;
  private activeRenderer: StreamRenderer | null = null;
  /**
   * Rendezvous between the `pin_message` tool and this channel's event loop. The tool runs
   * mid-exchange, so its `execute()` awaits `requestPin()`; the channel performs the inline pin
   * (and settles the promise with the pinned message id, or null when there's no response to
   * pin) when it processes `pin_message`'s own `tool-start` — the moment the response message
   * comes into existence. Mirrors the legacy `get_last_message_id` + inline pin. Reset each
   * exchange. The outcome is buffered in `pinResult` when the channel settles before the tool
   * awaits: a rejected promise is created lazily inside `requestPin()` (and immediately awaited),
   * so a pin-API failure is never an unhandled rejection.
   */
  private pinPromise: Promise<number | null> | null = null;
  private pinResolve: ((id: number | null) => void) | null = null;
  private pinReject: ((error: unknown) => void) | null = null;
  private pinResult: { ok: true; id: number | null } | { ok: false; error: unknown } | null = null;
  /**
   * Provisional message shown during preparation (boundary/preprocessor status
   * lines). respond() seeds the StreamRenderer with it so the streamed response
   * edits it in place — or deletes it via finalize when the exchange has no text.
   */
  private leadInMessageId: number | null = null;
  private shutdownMessageId: number | null = null;
  /**
   * Dedicated message for trunk-lifecycle progress (nightly close, stale-trunk
   * recovery). Distinct from the lead-in (reclaimed by the next response) and the
   * shutdown message (teardown-scoped): it persists across exchanges, one message
   * per lifecycle event (`fresh` resets it).
   */
  private lifecycleMessageId: number | null = null;

  constructor(bot: Bot, options: TelegramChannelOptions) {
    this.bot = bot;
    this.options = options;
  }

  /** Last message received from the user — target for react_to_message. */
  get lastInboundMessageId(): number | null {
    return this.lastInboundId;
  }

  /** Last message this channel sent — target for pin_message. */
  get lastOutboundMessageId(): number | null {
    return this.lastOutboundId;
  }

  /**
   * Await the id of the message `pin_message` pins. Resolves when the channel processes the
   * pin's `tool-start` and performs the inline pin (legacy replica). Settles with null when there
   * is no response to pin; rejects when the pin API fails. Idempotent within a turn: a second
   * await reuses the same outcome (the pinned message id is unchanged).
   */
  requestPin(): Promise<number | null> {
    if (this.pinResult != null) {
      return this.pinResult.ok
        ? Promise.resolve(this.pinResult.id)
        : Promise.reject(this.pinResult.error);
    }
    if (this.pinPromise == null) {
      this.pinPromise = new Promise((resolve, reject) => {
        this.pinResolve = resolve;
        this.pinReject = reject;
      });
    }
    return this.pinPromise;
  }

  /** Resolve the pending pin request with the pinned message id (or null for nothing to pin). */
  private settlePin(id: number | null): void {
    this.pinResult = { ok: true, id };
    this.pinResolve?.(id);
    this.pinResolve = null;
    this.pinReject = null;
    this.pinPromise = null;
  }

  /** Reject the pending pin request when the inline pin API call fails. */
  private failPin(error: unknown): void {
    this.pinResult = { ok: false, error };
    this.pinReject?.(error);
    this.pinResolve = null;
    this.pinReject = null;
    this.pinPromise = null;
  }

  /** Clear pin rendezvous state at the start of each exchange. */
  private resetPinRendezvous(): void {
    this.pinResult = null;
    this.pinResolve = null;
    this.pinReject = null;
    this.pinPromise = null;
  }

  async start(runtime: ChannelRuntime): Promise<void> {
    this.runtime = runtime;

    this.bot.on("message", async (ctx) => {
      if (ctx.chat.id !== this.options.chatId) return;

      if (ctx.message.text != null) {
        await this.handleText(ctx.message);
      } else {
        await this.handleMedia(ctx.message);
      }
    });

    this.bot.on("callback_query:data", async (ctx) => {
      await ctx
        .answerCallbackQuery()
        .catch((error) => runtime.log.warn({ err: error }, "callback answer failed"));

      if (ctx.callbackQuery.from.id !== this.options.chatId) {
        runtime.log.debug({ userId: ctx.callbackQuery.from.id }, "dropping unauthorized tap");
        return;
      }

      const unpacked = unpackCallbackData(ctx.callbackQuery.data);
      if (unpacked == null) {
        runtime.log.warn({ data: ctx.callbackQuery.data }, "unrecognized callback data");
        return;
      }

      const messageId = ctx.callbackQuery.message?.message_id ?? null;

      if (unpacked.kind === "toggle") {
        await this.handleMultiSelectToggle(unpacked.value, messageId);
        return;
      }

      if (unpacked.kind === "done") {
        await this.handleMultiSelectDone(messageId);
        return;
      }

      if (unpacked.singleUse && messageId != null) {
        this.removeKeyboard(messageId);
      }

      this.submitButtonTurn(mapButtonTap(unpacked.value, messageId), messageId);
    });

    this.bot.on("message_reaction", async (ctx) => {
      if (ctx.chat.id !== this.options.chatId) return;
      if (ctx.messageReaction.user?.id !== this.options.chatId) {
        runtime.log.debug(
          { userId: ctx.messageReaction.user?.id },
          "dropping unauthorized reaction",
        );
        return;
      }

      const event = ctx.messageReaction;
      const messageId = String(event.message_id);

      // A reaction's meaning is tied to its target: an unrecorded target is dropped with a notice.
      const reference = this.options.store.resolve(messageId);
      if (reference == null) {
        await this.notifyUnresolvedReaction();
        return;
      }

      // Quote the reacted-to message's content label (recovered from the ledger — the session
      // tree can't describe channel-only artifacts like tool-sent files) so the agent knows which
      // message the emoji targets, unless the reaction lands on the conversation's bottom (the
      // live tip's bottom-most in-conversation rows — already visible to the agent in full).
      // Earlier-branch context (summary + ask_branch hint) is injected by the boundary on the
      // forced route, so it isn't duplicated here.
      const reactedToText = this.shouldSuppressQuote(messageId, reference) ? null : reference.label;

      const inbound = mapReaction(event, { reactedToText });
      if (inbound == null) return;

      runtime.submit(this.applyForcedRouting(inbound, reference));
    });

    this.bot.catch(({ error }) => {
      if (error instanceof GrammyError) {
        runtime.log.error(
          { err: error, errorCode: error.error_code, description: error.description },
          "telegram api rejected request",
        );
      } else if (error instanceof HttpError) {
        runtime.log.error({ err: error }, "could not reach telegram");
      } else {
        runtime.log.error({ err: error }, "telegram update handling failed");
      }
    });

    // init() validates the token via getMe before going live; start() resolves
    // only when polling stops, so it runs detached.
    await this.bot.init();

    // Surface every slash command in Telegram's command menu so they're discoverable (R10). The
    // coordinator handles /new, /queue (prefix-strip) and pending-input; /stop is channel-level;
    // /skill and /reload are pi-native; /checkpoint, /back, /rollback live in the boundary extension.
    // Argument-taking commands (/new, /queue, /skill) show their argument form in the description.
    await this.bot.api
      .setMyCommands(BOT_COMMANDS)
      .catch((error) => runtime.log.warn({ err: error }, "setting bot commands failed"));

    void this.bot
      .start({
        allowed_updates: ["message", "callback_query", "message_reaction"],
        onStart: (me) => runtime.log.info({ username: me.username }, "telegram bot polling"),
      })
      .catch((error) => runtime.log.error({ err: error }, "telegram polling crashed"));
  }

  /**
   * Stamp a referenced branch onto an inbound message so the boundary middleware can force the
   * outcome (same branch → append, earlier branch → forced shift + context injection), bypassing the
   * topic classifier. An unrecorded reply target carries no forced metadata and falls through to
   * normal detection; a text/media reply to an unrecorded target is annotated with a hint.
   */
  private applyForcedRouting(
    message: InboundMessage,
    reference: MessageRouting | null,
  ): InboundMessage {
    if (reference != null) {
      return {
        ...message,
        metadata: {
          ...message.metadata,
          forcedBranchId: reference.branchId,
          forcedTreeEntryId: reference.treeEntryId,
        },
      };
    }

    // No recorded routing for the target. A reaction's meaning is tied to its target and is dropped
    // upstream; a reply with no resolvable target still carries value, annotated with a hint so the
    // agent knows it landed in the current conversation.
    const replyToMessageId = message.metadata.replyToMessageId;
    if (typeof replyToMessageId !== "string" || message.metadata.reaction === true) return message;

    const text = message.text
      ? `${message.text}${UNRESOLVED_REPLY_HINT}`
      : UNRESOLVED_REPLY_HINT.trim();
    return { ...message, text };
  }

  /**
   * Toggle a multi-select option: flip the value's selection and re-render the keyboard in place
   * (✅ on selected labels, a live count on the Done control). Nothing is submitted — the agent
   * never sees intermediate selections. The registry owns the tap lifecycle: a toggled outcome
   * renders, a finished prompt's tap is dropped, and a lost state (restart or eviction) degrades
   * loudly — the registry's claim means only the first such tap submits a turn naming the tapped
   * value and clears the unusable keyboard. The mutation is synchronous (atomic), and the
   * re-render runs under the send mutex so consecutive taps render in order and never interleave
   * with other channel sends. The keyboard is rebuilt inside the critical section from the live
   * state, and a prompt finished while this render waited in the queue is left cleared — its
   * selection was already submitted, so the keyboard must not come back. Render failures are
   * best-effort: "message is not modified" is benign (toggling an option back reproduces the
   * prior markup), anything else is warn-logged while the state change stands — the next tap
   * re-renders from authoritative state.
   */
  private async handleMultiSelectToggle(value: string, messageId: number | null): Promise<void> {
    const log = this.log();

    if (messageId == null) {
      log.warn("multi-select toggle without a resolvable message; dropped");
      return;
    }

    const registry = this.options.multiSelects;
    const outcome = registry.toggle(messageId, value);

    if (outcome.status === "dropped") {
      log.debug({ messageId }, "multi-select toggle on a finished prompt; dropped");
      return;
    }

    if (outcome.status === "unknown") {
      log.info({ messageId, value }, "multi-select state missing; submitting degraded tap turn");
      this.submitButtonTurn(mapMultiSelectStateLostToggle(value, messageId), messageId);
      this.removeKeyboard(messageId);
      return;
    }

    const { state } = outcome;
    await this.mutex.run(async () => {
      if (registry.isFinished(messageId)) return;
      try {
        await this.bot.api.editMessageReplyMarkup(this.options.chatId, messageId, {
          reply_markup: buildMultiSelectKeyboard(state.rows, state.selected),
        });
      } catch (error) {
        if (isMessageNotModifiedError(error)) return;
        log.warn({ err: error, messageId }, "multi-select keyboard re-render failed");
      }
    });
  }

  /**
   * Handle a multi-select Done tap: submit the whole selection as one turn (values in displayed
   * order; an empty selection is explicit) and clear the keyboard. A repeated Done on an already
   * submitted prompt is acknowledged and dropped; a Done with no registered state (restart)
   * degrades to a state-lost turn — still clearing the keyboard, since the prompt can never
   * re-render. Without a resolvable message id there is no state, routing, or keyboard to act on,
   * so the degraded turn is submitted bare.
   */
  private async handleMultiSelectDone(messageId: number | null): Promise<void> {
    const log = this.log();

    if (messageId == null) {
      log.warn("multi-select Done without a resolvable message; submitting degraded turn");
      this.submitButtonTurn(mapMultiSelectStateLostDone(null), null);
      return;
    }

    const registry = this.options.multiSelects;
    const result = registry.finish(messageId);

    if (result.status === "duplicate") {
      log.debug({ messageId }, "multi-select Done after submission; dropped");
      return;
    }

    if (result.status === "unknown") {
      log.info({ messageId }, "multi-select state missing on Done; submitting degraded turn");
      this.submitButtonTurn(mapMultiSelectStateLostDone(messageId), messageId);
      this.removeKeyboard(messageId);
      return;
    }

    log.debug({ messageId, count: result.values.length }, "multi-select selection submitted");
    this.submitButtonTurn(mapMultiSelectDone(result.values, messageId), messageId);
    this.removeKeyboard(messageId);
  }

  /**
   * Submit a button turn — a single-select tap, a multi-select Done, or a degraded multi-select
   * tap — routed to the branch that owns the button message: the ledger row resolves to a forced
   * route (a tap on an earlier branch forces a shift, stamped in metadata for the boundary; an
   * unrecorded target falls through to normal handling; a null message id can resolve nothing and
   * submits bare). The framed turn always carries button metadata (`buttonValue`/`buttonValues`),
   * so respond() records no inbound row and the prompt's own ledger row survives for later
   * replies/reactions.
   */
  private submitButtonTurn(inbound: InboundMessage, messageId: number | null): void {
    const reference = messageId != null ? this.options.store.resolve(String(messageId)) : null;
    this.runtimeOrThrow().submit(this.applyForcedRouting(inbound, reference));
  }

  /**
   * Remove a button prompt's keyboard — a submitted multi-select or a single-use tap. Enqueued
   * through the send mutex — not fired directly — so it orders after any toggle re-render still
   * queued for the same message: once cleared, the keyboard stays cleared. Failures (including
   * removing an already-cleared keyboard, a benign "message is not modified") are logged and
   * swallowed — the tap turn is already submitted either way.
   */
  private removeKeyboard(messageId: number): void {
    void this.mutex
      .run(() => this.bot.api.editMessageReplyMarkup(this.options.chatId, messageId))
      .catch((error) => {
        if (isMessageNotModifiedError(error)) return;
        this.log().warn({ err: error, messageId }, "keyboard removal failed");
      });
  }

  /**
   * Whether `reference` is the live branch's most recent message — the message at the bottom of the
   * conversation, already visible to the agent. Routing records each message against the trunk leaf
   * at finalize, so this is a recency check: once a newer exchange lands, an older message's
   * tree-entry id no longer matches the live leaf.
   */
  private isLiveBranchTip(reference: MessageRouting): boolean {
    const live = this.options.currentRouting();
    return (
      live != null &&
      reference.branchId === live.branchId &&
      reference.treeEntryId === live.treeEntryId
    );
  }

  /**
   * Whether the reference sits at the conversation's bottom — the live tip's bottom-most
   * in-conversation rows: its routing matches the live leaf AND it is the newest in-conversation
   * row of its direction on that entry (the exchange's final chunk, or its inbound message).
   * Quote suppression keys on this for both reactions and replies: routing equality alone
   * can't tell a delivery recorded between exchanges (same leaf) from the actual bottom, and
   * every chunk of one exchange shares the settled routing — only the last is the bottom.
   * Out-of-conversation rows (deliveries, notices) never suppress: they surface out-of-band.
   * The live-tip check is pure memory, so it runs first — the store's bottom query fires
   * only for live-tip targets (anything else keeps its quote regardless).
   */
  private shouldSuppressQuote(messageId: string, reference: ResolvedChannelMessage): boolean {
    return this.isLiveBranchTip(reference) && this.options.store.isConversationBottom(messageId);
  }

  /**
   * Whether to suppress the reply quote: only when the reply targets the conversation's
   * bottom (see {@link shouldSuppressQuote} — the same rule reactions use). Any other target
   * — a non-final chunk, a delivery, an older live-branch message or an earlier branch —
   * keeps the quote so the agent can tell which message was replied to.
   */
  private shouldSkipQuote(message: Pick<Message, "reply_to_message">): boolean {
    const target = replyTargetId(message);
    if (target == null) return false;

    const reference = this.options.store.resolve(target);
    return reference != null && this.shouldSuppressQuote(target, reference);
  }

  async respond({ message, events, header }: Exchange): Promise<void> {
    const log = this.log();

    // The mutex is held only for the seed handoff and finalize — not for the entire
    // streaming loop. This keeps the lock free during preparation (including pre-run
    // compaction, before_agent_start skill detection, and the coordinator's generation
    // status) so status() calls can send or edit the lead-in without queueing behind
    // respond(). status() drives showLeadIn fire-and-forget, so startStreamingRenderer
    // claims the seed under the same FIFO mutex — strictly behind any in-flight lead-in
    // send/edit — guaranteeing the streamed response reclaims it (or deletes it on a
    // no-text turn) instead of orphaning it.
    const startedAt = Date.now();
    let notifyingToolUsed = false;
    // Reset the pin rendezvous for this exchange (clears any state an aborted prior exchange
    // left behind). The pin is performed inline at the pin_message tool-start, not at finalize.
    this.resetPinRendezvous();

    const reaction = header?.reaction;
    const stopTyping = startTyping(this.bot.api, this.options.chatId, log);
    let renderer: StreamRenderer | null = null;

    try {
      for await (const event of events) {
        if (renderer == null) {
          // Leading status events before the run starts (e.g. pre-run compaction inside
          // pi's _prepareRun, ahead of before_agent_start) are still preparation lines:
          // surface them on the lead-in and keep waiting so before_agent_start and the
          // coordinator's generation status all share that one provisional message.
          if (event.kind === "status") {
            this.status(event.text);
            continue;
          }
          renderer = await this.startStreamingRenderer(header);
        }

        switch (event.kind) {
          case "text":
            await renderer.appendText(event.text);
            break;

          case "turn-start":
            // A further assistant turn begins (a steered message was consumed, a tool result
            // returned, or pi retries the turn): the text that follows is a new segment.
            renderer.markBoundary({ retry: event.retry === true });
            break;

          case "tool-start":
            // Tools that already push (file/pin/buttons) make a completion push
            // redundant — skip the copy-delete so the user isn't double-notified.
            if (NOTIFYING_TOOLS.has(event.toolName)) notifyingToolUsed = true;
            await renderer.appendTool(event.toolName, event.args);
            // pin_message pins the in-flight response inline — this is the moment the message
            // materializes (appendTool just revealed the held text) and the tool is awaiting the
            // id, so pin here and settle the rendezvous with the id (legacy get_last_message_id).
            if (event.toolName === "pin_message") {
              await this.performInlinePin(renderer, log);
            }
            break;

          case "status":
            await renderer.showTransient(event.text);
            break;

          case "error":
            await this.sendErrorNotice(event.message, event.recoverable);
            break;

          case "result":
            if (event.result != null) {
              log.info(
                {
                  sessionId: event.sessionId,
                  costUsd: event.result.costUsd,
                  tokens: event.result.usage.totalTokens,
                },
                "exchange complete",
              );
            }
            break;

          default:
            break;
        }
      }
    } finally {
      this.activeRenderer = null;
      stopTyping();
    }

    // Stream ended before any non-status event arrived (e.g. aborted before agent_start):
    // nothing to finalize, and stopTyping() already ran above.
    if (renderer == null) return;

    const { outboundId, chunks } = await this.finalizeResponse(
      renderer,
      startedAt,
      notifyingToolUsed,
      log,
    );

    // A reaction-bearing decision surfaces on the outbound message rather than as header text. The id is
    // only known after finalize (past the push-notification copy-delete), so react to it here, best-effort.
    // An empty turn finalizes to null — fall back to the header label as a one-off italic message so the
    // boundary still surfaces (matching the old header-only send) instead of being dropped silently.
    if (reaction != null) {
      if (outboundId != null) {
        await this.reactToMessage(outboundId, reaction, log);
      } else if (header != null && header.label.length > 0) {
        await this.mutex.run(async () => {
          const sent = await deliverText(
            this.bot.api,
            this.options.chatId,
            composeDecisionHeaderText(header),
            this.options.pushNotifications,
          );
          const fallbackId = sent.at(-1)?.id ?? null;
          if (fallbackId != null) this.lastOutboundId = fallbackId;
          this.recordOutOfBand(sent);
        });
      }
    }

    // Routing has settled by now: record the full exchange in the ledger — every chunk the
    // renderer produced (labels = their final text) plus the user's message. A tap/multi-select
    // turn has no message of its own (its metadata points at the tapped button message, already
    // recorded outgoing when sent) and records nothing inbound, so the button row is never
    // re-pointed or re-labeled.
    const routing = this.options.currentRouting();
    if (routing != null) {
      for (const chunk of chunks) {
        this.options.store.record(String(chunk.id), routing, "outgoing", { label: chunk.text });
      }

      const inboundId = message.metadata.messageId;
      if (typeof inboundId === "number" && !isButtonDrivenTurn(message.metadata)) {
        this.options.store.record(String(inboundId), routing, "incoming", {
          label: message.text,
        });
      }
    }
  }

  /**
   * Claim the preparation lead-in (if any), construct and configure the per-exchange
   * streaming renderer, and publish it under one brief send-mutex hold. status() sends
   * preparation and generation lead-in lines fire-and-forget (showLeadIn is async and not
   * awaited by status()), so a lead-in send/edit can still be in flight when agent_start
   * arrives. Claiming here, serialized FIFO behind showLeadIn, guarantees we see the
   * settled lead-in id (if any) and reclaim or delete it instead of orphaning it — while
   * keeping StreamRenderer's lastEditAt at 0 so an immediate tool-start or status is never
   * dropped by EDIT_THROTTLE_MS.
   */
  private async startStreamingRenderer(
    header: DecisionHeader | undefined,
  ): Promise<StreamRenderer> {
    const log = this.log();

    return this.mutex.run(async () => {
      const seedMessageId = this.leadInMessageId;
      this.leadInMessageId = null;
      const created = new StreamRenderer(
        this.bot.api,
        this.options.chatId,
        log,
        seedMessageId,
        this.options.pushNotifications,
        this.options.collapseIntensiveWork,
        this.options.intensiveWorkThreshold,
      );
      // Anchor a text-only turn-scoped decision header before publishing activeRenderer so
      // every edit (including any queued showLeadIn that delegates right after this lock)
      // recomposes it (KD9). Reaction-bearing headers surface as a reaction after finalize
      // instead of italic text, so no text header is attached here.
      if (header != null && header.reaction == null) created.setHeader(header);
      this.activeRenderer = created;
      return created;
    });
  }

  private async finalizeResponse(
    renderer: StreamRenderer,
    startedAt: number,
    notifyingToolUsed: boolean,
    log: Logger,
  ): Promise<{ outboundId: number | null; chunks: SentChunk[] }> {
    return this.mutex.run(async () => {
      const id = await renderer.finalize();

      // Telegram edits never notify, so a streamed response — edited in place as
      // it arrives — never fires a push. Force one on completion by copying the
      // finalized message (a fresh send that notifies) and deleting the streamed
      // original, but only when the turn ran long enough that the user likely
      // stepped away (quick turns skip it to avoid a flicker while they're still
      // watching) and no notifying tool already pushed. For a multi-message
      // response only the final chunk is copied — it carries the push and its id is
      // what reply routing records; a failure leaves the streamed message in place.
      const elapsedSeconds = (Date.now() - startedAt) / 1000;
      const shouldPush =
        this.options.pushNotifications &&
        !notifyingToolUsed &&
        id != null &&
        elapsedSeconds >= this.options.pushNotificationMinSeconds;

      let outboundId = id;
      if (shouldPush && id != null) {
        try {
          const { id: copiedId, deleted } = await forceNotification(
            this.bot.api,
            this.options.chatId,
            id,
            log,
          );
          outboundId = copiedId;
          // The push copy replaces the streamed final chunk in the ledger: the copy inherits
          // the chunk's entry, and the deleted streamed id leaves none (when the delete
          // failed, both stay live in the chat and both keep entries — the copy last, as the
          // conversation's bottom).
          renderer.retargetChunk(id, copiedId, deleted);
        } catch (error) {
          log.warn(
            { err: error },
            "push notification copy-delete failed; delivered without a push",
          );
        }
      }

      if (outboundId != null) this.lastOutboundId = outboundId;

      return { outboundId, chunks: renderer.sentChunks() };
    });
  }

  /**
   * Pin the in-flight response inline, at the `pin_message` tool-start — the moment the message
   * materializes — and settle the pin rendezvous with its id so the tool can return it (legacy
   * `get_last_message_id` + inline pin). Audible (`disable_notification: false`) so the pin
   * delivers the push; `pin_message` is a notifying tool, so the completion copy-delete is skipped
   * and the streamed message keeps this id through finalize. No message / no rendered text ⇒ null
   * (the tool throws "No message available to pin"); an API failure rejects the rendezvous so the
   * tool surfaces it — the response is already delivered either way.
   */
  private async performInlinePin(renderer: StreamRenderer, log: Logger): Promise<void> {
    await renderer.flushNow();
    const messageId = renderer.getMessageId();
    if (messageId == null || !renderer.hasContent()) {
      log.debug(
        { tool: "pin_message" },
        "pin requested but the exchange produced no message to pin",
      );
      this.settlePin(null);
      return;
    }

    try {
      await this.bot.api.pinChatMessage(this.options.chatId, messageId, {
        disable_notification: false,
      });
      log.debug({ tool: "pin_message", messageId }, "response message pinned");
      this.settlePin(messageId);
    } catch (error) {
      log.warn({ err: error, messageId }, "inline pin failed");
      this.failPin(error);
    }
  }

  /**
   * Record out-of-conversation sends (deliveries, notices): every chunk, so a reaction on any
   * chunk of a long delivery recovers its content. Skipped when no trunk is active — there is
   * no routing to record against. Routing is resolved at record time, i.e. at send: a delivery
   * lands between exchanges, so its rows carry the live leaf but the out-of-conversation flag,
   * keeping quote suppression (a delivery at the live tip still quotes) honest.
   */
  private recordOutOfBand(chunks: SentChunk[]): void {
    const routing = this.options.currentRouting();
    if (routing == null) return;

    for (const chunk of chunks) {
      this.options.store.record(String(chunk.id), routing, "outgoing", {
        label: chunk.text,
        inConversation: false,
      });
    }
  }

  async deliver(delivery: Delivery): Promise<void> {
    await this.mutex.run(async () => {
      // A reaction-bearing delivery (the /checkpoint, /back acks) surfaces on the bot's most recent
      // outbound message instead of sending text. Falls back to the text send when there is no prior bot
      // message to react to (e.g. the very first exchange) so the signal still lands.
      if (delivery.reaction != null && this.lastOutboundId != null) {
        await this.reactToMessage(this.lastOutboundId, delivery.reaction, this.log());
        return;
      }

      const chunks = await deliverText(
        this.bot.api,
        this.options.chatId,
        delivery.text,
        this.options.pushNotifications,
      );

      const lastId = chunks.at(-1)?.id ?? null;
      if (lastId != null) this.lastOutboundId = lastId;
      this.recordOutOfBand(chunks);
    });
  }

  status(text: string): void {
    const renderer = this.activeRenderer;

    if (renderer != null) {
      void renderer
        .showTransient(text)
        .catch((error) => this.log().debug({ err: error }, "status rendering failed"));
      return;
    }

    // Preparation phase (no streaming renderer yet): keep the typing indicator
    // alive and surface the line on a provisional lead-in message that respond()
    // hands to the StreamRenderer — so the streamed response replaces it (or
    // deletes it when the exchange yields no text).
    this.pingTyping();
    void this.showLeadIn(text);
  }

  /** One-shot typing action to signal liveness on receipt or during preparation. */
  private pingTyping(): void {
    void this.bot.api
      .sendChatAction(this.options.chatId, "typing")
      .catch((error) => this.log().debug({ err: error }, "typing action failed"));
  }

  /**
   * Send `text` literally in italics as a dedicated message, or edit the existing one in
   * place — the shared create-then-edit core of the preparation lead-in, shutdown progress,
   * and lifecycle progress. Builds the full-string `italic` entity directly rather than
   * parsing markdown so user-configured status lines containing `_`, `*`, or `` ` `` render
   * verbatim; empty text is a no-op returning `messageId` unchanged so callers can never
   * trigger a Telegram 400 empty-text error. Returns the message id to keep tracking (a new
   * id on first send, the same id on edit).
   */
  private async upsertDedicatedMessage(
    messageId: number | null,
    text: string,
  ): Promise<number | null> {
    if (text.length === 0) return messageId;

    const payload: TelegramPayload = {
      text,
      entities: [{ type: "italic", offset: 0, length: text.length }],
    };
    if (messageId == null) {
      // Silent under push notifications: this serves the preparation/generation lead-in (later
      // reclaimed into the streamed response, which forces its own push on completion) and
      // shutdown/lifecycle status (informational, no push wanted). With push notifications off,
      // default notification behavior applies (R24).
      return sendWithFallback(this.bot.api, this.options.chatId, payload, {
        silent: this.options.pushNotifications,
      });
    }
    await editWithFallback(this.bot.api, this.options.chatId, messageId, payload, this.log());
    return messageId;
  }

  /**
   * Surface a preparation or generation status line on a single provisional message, created
   * on the first call and edited in place thereafter. Serialized through the send mutex so it
   * orders cleanly behind any in-flight send; startStreamingRenderer claims this id under that
   * same FIFO mutex, so the streamed response reclaims it (or deletes it on a no-text turn)
   * and the lead-in never lingers across an exchange. If a renderer took over while this call
   * waited on the mutex, delegate to its transient line rather than spawning an orphaned
   * second lead-in message.
   */
  private async showLeadIn(text: string): Promise<void> {
    await this.mutex.run(async () => {
      if (this.activeRenderer != null) {
        try {
          await this.activeRenderer.showTransient(text);
        } catch (error) {
          this.log().warn({ err: error }, "lead-in status failed");
        }
        return;
      }

      try {
        this.leadInMessageId = await this.upsertDedicatedMessage(this.leadInMessageId, text);
      } catch (error) {
        this.log().warn({ err: error }, "lead-in status failed");
      }
    });
  }

  /**
   * Render shutdown-sequence progress on one dedicated italic message, edited
   * in place across calls. Runs under the mutex so it serializes with the final
   * delivery flush, and is awaited by the coordinator so the update lands before
   * the process exits. The last line ("Done") is intentionally left in the chat.
   */
  async shutdownStatus(text: string): Promise<void> {
    await this.mutex.run(async () => {
      try {
        this.shutdownMessageId = await this.upsertDedicatedMessage(this.shutdownMessageId, text);
      } catch (error) {
        this.log().warn({ err: error }, "shutdown status update failed");
      }
    });
  }

  /**
   * Render trunk-lifecycle progress (nightly close, stale-trunk recovery) on one dedicated italic
   * message, edited in place across calls. `fresh` starts a new message — one per lifecycle event
   * (e.g. each recovered trunk) — so events don't collapse onto a predecessor's message. Runs under
   * the mutex so it serializes with sends and edits; the message is never seeded into the
   * StreamRenderer, so it persists untouched across later exchanges.
   */
  async lifecycleStatus(text: string, fresh = false): Promise<void> {
    await this.mutex.run(async () => {
      try {
        if (fresh) this.lifecycleMessageId = null;
        this.lifecycleMessageId = await this.upsertDedicatedMessage(this.lifecycleMessageId, text);
      } catch (error) {
        this.log().warn({ err: error }, "lifecycle status update failed");
      }
    });
  }

  async stop(): Promise<void> {
    if (this.bot.isRunning()) await this.bot.stop();
  }

  private async handleText(message: Message): Promise<void> {
    if (message.text?.trim() === STOP_COMMAND) {
      this.lastInboundId = message.message_id;
      await this.handleStop();
      return;
    }

    const inbound = mapTextMessage(message, { skipQuote: this.shouldSkipQuote(message) });
    if (inbound == null) return;

    this.log().debug(
      { messageId: message.message_id, isReply: message.reply_to_message != null },
      "telegram text message received",
    );

    this.lastInboundId = message.message_id;
    // Bridge the gap until respond()'s typing loop takes over.
    this.pingTyping();
    this.runtimeOrThrow().submit(
      this.applyForcedRouting(inbound, this.resolveReplyTarget(message)),
    );
  }

  /** The trunk routing for a message's reply target, or null when not a reply or unrecorded. */
  private resolveReplyTarget(message: Pick<Message, "reply_to_message">): MessageRouting | null {
    const target = replyTargetId(message);
    return target != null ? this.options.store.resolve(target) : null;
  }

  /** Abort the in-flight run instead of submitting — "/stop" never reaches the agent. */
  private async handleStop(): Promise<void> {
    const log = this.log();

    try {
      await this.options.stop();
    } catch (error) {
      log.warn({ err: error }, "exchange abort failed");
    }

    await this.sendNotice(STOP_ACKNOWLEDGEMENT, "stop acknowledgement failed");
  }

  private async handleMedia(message: Message): Promise<void> {
    const log = this.log();

    if (!this.options.allowMedia) {
      log.debug("ignoring media message — allowMedia is disabled");
      return;
    }

    const resolved = resolveMedia(message);
    if (resolved == null) {
      log.debug("ignoring unresolvable media message");
      return;
    }

    this.lastInboundId = message.message_id;
    // Bridge the download latency until respond()'s typing loop takes over.
    this.pingTyping();

    try {
      const destPath = join(this.options.mediaDir, generateMediaFilename(resolved));

      log.debug(
        { messageId: message.message_id, kind: resolved.kind, destPath },
        "downloading telegram media",
      );

      await downloadMedia(this.bot.api, this.bot.token, resolved, destPath);

      this.runtimeOrThrow().submit(
        this.applyForcedRouting(
          mapMediaMessage(message, buildAttachment(resolved, destPath), {
            skipQuote: this.shouldSkipQuote(message),
          }),
          this.resolveReplyTarget(message),
        ),
      );
    } catch (error) {
      log.warn({ err: error }, "media download failed");

      const notice =
        error instanceof MediaTooLargeError
          ? error.message
          : "Failed to download the file. Please try again.";

      await this.sendNotice(notice, "media failure notice failed");
    }
  }

  private async sendErrorNotice(message: string, recoverable: boolean): Promise<void> {
    const notice = recoverable
      ? `⚠️ Error: ${message}`
      : `⚠️ Error: ${message}\n\nThis needs your attention — the next message won't recover on its own.`;

    await this.sendNotice(notice, "error notice failed");
  }

  /**
   * Send a one-off message (acknowledgement, error/failure/unresolved-reaction notice) and
   * record it in the ledger out-of-conversation, so a later reaction/reply on it recovers its
   * content and keeps its identifying quote even when its routing matches the live tip.
   * Recorded only on success — a failed send has no id — and only under an active trunk.
   */
  private async sendNotice(text: string, warnLabel: string): Promise<void> {
    try {
      const sent = await this.bot.api.sendMessage(this.options.chatId, text);
      this.recordOutOfBand([{ id: sent.message_id, text }]);
    } catch (error) {
      this.log().warn({ err: error }, warnLabel);
    }
  }

  /** Tell the user a reaction couldn't be matched to a conversation and was dropped. */
  private async notifyUnresolvedReaction(): Promise<void> {
    await this.sendNotice(UNRESOLVED_REACTION_NOTICE, "unresolved reaction notice failed");
  }

  /**
   * Place an emoji reaction on the bot's own message `messageId`, best-effort (a boundary decision's
   * visual marker). Telegram restricts reactions to a fixed emoji set; an invalid emoji (or a chat that
   * disallows it) is rejected with 400 MESSAGE_REACTION_INVALID — logged and swallowed so a reaction
   * failure never breaks the exchange (the decision already took effect structurally). Never throws.
   */
  private async reactToMessage(messageId: number, emoji: string, log: Logger): Promise<void> {
    await this.bot.api
      .setMessageReaction(this.options.chatId, messageId, [
        { type: "emoji", emoji: emoji as ReactionTypeEmoji["emoji"] },
      ])
      .then(() => log.debug({ messageId, emoji }, "boundary reaction applied"))
      .catch((error) => log.warn({ err: error, messageId, emoji }, "boundary reaction failed"));
  }

  private runtimeOrThrow(): ChannelRuntime {
    if (this.runtime == null) throw new Error("telegram channel not started");

    return this.runtime;
  }

  private log(): Logger {
    return this.runtimeOrThrow().log;
  }
}
