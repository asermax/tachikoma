import type { DecisionHeader } from "../../domain/message.ts";
import type { Logger } from "../../log.ts";
import { splitMessage, TELEGRAM_MAX_MESSAGE_LENGTH } from "./chunking.ts";
import {
  concatPayloads,
  splitMessageWithEntities,
  type TelegramPayload,
  toTelegramEntities,
  wrapExpandable,
} from "./entities.ts";
import {
  convertAndSplit,
  editWithFallback,
  type SendApi,
  type SentChunk,
  sendChunked,
  sendWithFallback,
} from "./sending.ts";
import { formatToolActivity, summarizeToolActivities, type ToolActivity } from "./tool-labels.ts";

export const EDIT_THROTTLE_MS = 1500;

export type StreamApi = Pick<SendApi, "sendMessage" | "editMessageText" | "deleteMessage">;

/**
 * Render a decision header as Telegram italics — `_label — note_`, or `_label_` when the note is empty.
 * The single source of truth for the header's text form, shared by the streaming renderer's anchored
 * header and the channel's empty-turn fallback (which skips the renderer because its message never
 * materialized).
 */
export const composeDecisionHeaderText = (header: DecisionHeader): string => {
  const body = header.note.length > 0 ? `${header.label} — ${header.note}` : header.label;
  return `_${body}_`;
};

/**
 * Progressive renderer for one agent exchange. Text accumulates in a buffer and
 * is held while it streams — revealed in one go when the next tool/status line
 * settles the segment (the model moved on, so the preceding text is complete) or
 * when `finalize()` flushes the remainder, so a segment is never cut mid-stream.
 * A running tool shows as a live italic line below the text; when text resumes
 * the tools that ran fold into a persistent `🔧 …` marker baked into the buffer,
 * which both records the activity and supplies the blank line separating one text
 * segment from the next. A turn boundary (a steered message consumed, a tool
 * result returned, or a turn pi retries — see {@link StreamRenderer.markBoundary})
 * opens the next text segment the same way: on its own paragraph, and replacing
 * the text of a turn pi discarded. When the buffer outgrows Telegram's edit limit
 * the full chunks are finalized in place and the tail keeps streaming. Edit failures
 * degrade to the plain final-send behavior. Every final message the exchange
 * produces — fresh sends, finalize/overflow edits, broken-path re-sends — is
 * accumulated for the outbound ledger (see `sentChunks`), pruned when deleted.
 */
export class StreamRenderer {
  private readonly api: StreamApi;
  private readonly chatId: number;
  private readonly log: Logger;

  private buffer = "";
  private transient: string | null = null;
  private pendingTools: ToolActivity[] = [];
  private messageId: number | null = null;
  /**
   * The final messages this exchange produced, keyed by message id in send order — the
   * outbound ledger entries reported via {@link sentChunks} at finalize (R19). Keyed and
   * upserted so a message's finalize edit REPLACES its provisional-reveal entry with the
   * final text, and deleted ids are pruned so no entry points at a nonexistent message.
   * Memory only: the channel performs the store writes at finalize.
   */
  private readonly sentChunksById = new Map<number, string>();
  private lastRendered = "";
  private lastEditAt = 0;
  private broken = false;
  private readonly silent: boolean;
  /** Whether intensive-work collapse is enabled (DLT-064); false ⇒ render exactly as today. */
  private readonly collapseIntensiveWork: boolean;
  /** Tool→text boundaries a message must exceed to activate collapse (DLT-064); a trigger, not a quota. */
  private readonly intensiveWorkThreshold: number;
  /**
   * Tool→text boundaries accumulated in the current uncommitted message (DLT-064). A block of one or
   * more tool calls followed by any text counts as one boundary; the count drives `collapseActive()`.
   * Reset at each message boundary (overflow commit) so the streaming tail is evaluated independently.
   */
  private boundaryCount = 0;
  /**
   * Index in `buffer` where the last content-type unit's preface begins — the start of the last text
   * segment, right after the baked summary of the prior tool group (DLT-064). The collapse
   * intermediate/tail split keys off this, not a paragraph break, so the last unit (preface text plus
   * a live or trailing tool) stays expanded as a whole and only earlier units fold. Advanced only when
   * new text resumes after a tool group (a tool-group → new-text transition, in `appendText`); reset to
   * 0 atomically with the `buffer` slice in `commitOverflow`. Always either 0 or at the start of a
   * text segment.
   */
  private tailStart = 0;
  /**
   * Whether a boundary `markBoundary()` announced is still waiting to be applied. It is applied
   * only when the new turn's first text arrives (`appendText`) — never on the spot, so a
   * boundary no text follows adds nothing, and a tool marker baking in front of the text is not
   * doubled. What the boundary does is `retryDropsSegment`'s to say.
   */
  private boundaryPending = false;
  /**
   * Whether the turn `markBoundary` announced last — the exchange's first turn before any
   * announcement — streamed text of its own. A turn that fails before its first delta leaves an
   * earlier turn's text as the open segment, so this, not `textOpen`, says what a retry replaces.
   */
  private turnStreamedText = false;
  /**
   * True once a retry is announced for a turn that streamed text (`turnStreamedText` at the
   * announcement), until the boundary is applied: applying it drops the open text segment, and a
   * retried turn that opens with a tool call drops it at the tool call (`appendTool`). A retry that
   * replaces a turn which streamed nothing drops nothing — the open segment is an earlier turn's
   * delivered text.
   */
  private retryDropsSegment = false;
  /**
   * Where the open text segment begins in `buffer` — the text streamed since the last tool call or
   * boundary (`textOpen` says whether one is open). A tool call and an applied boundary close the
   * open segment; the next text opens one at the buffer's end. Moves with the `buffer` slice in
   * `commitOverflow`.
   */
  private segmentStart = 0;
  private textOpen = false;
  /**
   * A turn-scoped decision header (R8) anchored above the streamed text. Set before streaming begins
   * and recomposed on every edit so the streamed body never overwrites it (KD9). Dropped (set to null)
   * once the body grows past the edit limit (best-effort) or when the renderer is finalized — never
   * carried to a later exchange.
   */
  private header: DecisionHeader | null = null;

  /**
   * @param seedMessageId An existing message id to edit in place instead of
   * sending a fresh one — used to reclaim the preparation lead-in so the streamed
   * response replaces it (or deletes it, via finalize, when the exchange has no text).
   * @param silent Send every message silently (`disable_notification`). Used while
   * push notifications are on so the streamed work-in-progress and any overflow
   * chunks never fire partial pushes — the single push is forced on completion by
   * copying the finalized message (see `forceNotification`), never by these sends.
   * @param collapseIntensiveWork Fold intensive-work sections into a collapsed
   * expandable blockquote once the boundary count exceeds the threshold (DLT-064).
   * Default on; the threshold default keeps every below-threshold turn byte-identical.
   * @param intensiveWorkThreshold Tool→text boundaries a single message must exceed
   * for collapse to activate — a trigger (count > threshold), not a quota.
   */
  constructor(
    api: StreamApi,
    chatId: number,
    log: Logger,
    seedMessageId: number | null = null,
    silent = false,
    collapseIntensiveWork = true,
    intensiveWorkThreshold = 4,
  ) {
    this.api = api;
    this.chatId = chatId;
    this.log = log;
    this.messageId = seedMessageId;
    this.silent = silent;
    this.collapseIntensiveWork = collapseIntensiveWork;
    this.intensiveWorkThreshold = intensiveWorkThreshold;
  }

  /**
   * Whether intensive-work collapse is active for the current message (DLT-064). The
   * threshold is a trigger, not a quota: collapse activates only once the boundary count
   * *strictly exceeds* it, and never when the feature is disabled — so below-threshold
   * and disabled turns render exactly as today. This is the counter's sole output; it is
   * read only at `finalize()` (collapse is deferred — the live stream renders fully expanded),
   * and by the detection suite.
   */
  collapseActive(): boolean {
    return this.collapseIntensiveWork && this.boundaryCount > this.intensiveWorkThreshold;
  }

  /**
   * Force a flush now, bypassing the edit throttle — used by `pin_message` to materialize the
   * in-flight response so its message id is known before the tool returns it. Held text is
   * normally revealed only at a tool/status boundary, and the pin's own `tool-start` is exactly
   * that boundary, so forcing here is consistent with the normal reveal cadence.
   */
  flushNow(): Promise<void> {
    return this.flush(true);
  }

  /** The current streaming message id, or null while no text/transient has been sent yet. */
  getMessageId(): number | null {
    return this.messageId;
  }

  /** Whether any response text (or baked tool marker) has accumulated — i.e. there is something to pin. */
  hasContent(): boolean {
    return this.buffer.trim().length > 0;
  }

  /**
   * The final messages this exchange produced, in send order, each with the text it finally
   * carries. The channel records these against the trunk at finalize (R19); a message deleted
   * along the way (empty finalize, broken-stream recovery) is absent.
   */
  sentChunks(): SentChunk[] {
    return [...this.sentChunksById].map(([id, text]) => ({ id, text }));
  }

  /**
   * Retarget the ledger entry of a message replaced by a copy (the push-notification
   * copy-delete): the copy (`toId`) inherits the original's text, entering the send order
   * last — the conversation's bottom — and the original's entry is pruned when the original
   * was deleted. When both stay live (a failed delete), both keep entries, copy last.
   */
  retargetChunk(fromId: number, toId: number, deleted: boolean): void {
    const text = this.sentChunksById.get(fromId);
    if (text == null) return;

    if (deleted) this.sentChunksById.delete(fromId);
    this.noteSent(toId, text);
  }

  /**
   * Anchor a turn-scoped decision header (R8) above the streamed text. Set before streaming begins;
   * `compose()` recomposes it on every edit so the body never overwrites it. Best-effort: it is dropped
   * (and logged) if the body grows past the edit limit or a render fails.
   */
  setHeader(header: DecisionHeader): void {
    this.header = header;
  }

  /**
   * A text-segment boundary: a further assistant turn begins, so the next text is a new segment and
   * starts on its own paragraph (blank-line separated, as a tool marker separates text). With
   * `retry`, pi discarded the turn that just ended and this one regenerates it: the discarded turn's
   * text is dropped when the replacement's first output arrives, so the answer is shown once — only
   * text that turn streamed itself, though; an earlier turn's answer stays. Records the boundary
   * only — no buffer change, no API call (see `boundaryPending`). Not a tool→text boundary: the
   * intensive-work count and the collapse split do not move.
   */
  markBoundary({ retry = false }: { retry?: boolean } = {}): void {
    // In a chain of retries the text still open belongs to a discarded turn, so a drop that is due
    // stays due until the boundary is applied.
    if (retry) this.retryDropsSegment ||= this.turnStreamedText;
    this.boundaryPending = true;
    this.turnStreamedText = false;
  }

  async appendText(text: string): Promise<void> {
    // A boundary forms when text resumes after one or more pending tools (DLT-064). Capture before
    // bakePendingTools clears them, then count one increment for the whole tool block regardless of how
    // many tools it held — a block of N tools followed by any text is a single boundary, not N.
    const hadPending = this.pendingTools.length > 0;
    if (hadPending) this.boundaryCount += 1;
    this.bakePendingTools();
    // The baked marker belongs to the prior unit; the incoming text starts a new content-type unit, so
    // the collapse split (the start of the last text segment) advances to here — after the bake. More
    // text in the same segment leaves it untouched, keeping the whole segment expanded as one unit.
    if (hadPending) this.tailStart = this.buffer.length;
    this.applyBoundary();
    if (!this.textOpen) {
      this.segmentStart = this.buffer.length;
      this.textOpen = true;
    }
    this.transient = null;
    this.buffer += text;
    this.turnStreamedText = true;
    await this.flush(false);
  }

  /**
   * Record a running tool: tracked for the eventual baked summary and shown as a
   * live italic line below the streamed text until the next text replaces it.
   */
  async appendTool(toolName: string, args: Record<string, unknown>): Promise<void> {
    // A retried turn that opens with a tool call: the discarded turn's text goes now, before the live
    // line shows it above a tool it never called. The boundary itself waits for the text after the
    // tool — by then the baked marker supplies the break and no segment is open to drop.
    if (this.retryDropsSegment) this.dropOpenSegment();
    // The tool call ends the open text segment: the text that follows is a new one, after the marker.
    this.textOpen = false;
    this.pendingTools.push({ toolName, args });
    this.transient = `_🔧 ${formatToolActivity(toolName, args)}_`;
    await this.flush(false);
  }

  /** Show a transient italic status line below the streamed text. */
  async showTransient(line: string): Promise<void> {
    this.transient = `_${line}_`;
    await this.flush(false);
  }

  /**
   * Flush the remaining text bypassing the throttle, upgrading the streaming
   * message to its final chunked form. Returns the last message id sent, or
   * null when the exchange produced no text.
   */
  async finalize(): Promise<number | null> {
    this.bakePendingTools();
    this.transient = null;

    if (this.broken) return this.finalizeBroken();

    // Chunk the finalized payload: structured (header ⊕ block ⊕ tail) when collapse is active, else
    // the markdown path. Both share the edit-first/send-rest loop below.
    const chunks: TelegramPayload[] = this.collapseActive()
      ? this.finalizeCollapseChunks()
      : convertAndSplit(this.finalizeMarkdown());

    if (chunks.length === 0) {
      await this.deleteCurrentMessage();
      return null;
    }

    let lastId = this.messageId;

    for (const [index, payload] of chunks.entries()) {
      if (index === 0 && this.messageId != null) {
        try {
          await editWithFallback(this.api, this.chatId, this.messageId, payload, this.log);
          // The message is now final — its ledger entry takes the final text, replacing the
          // provisional reveal's entry for the same id (mid-stream edits never note).
          this.noteSent(this.messageId, payload.text);
          lastId = this.messageId;
          continue;
        } catch (error) {
          this.log.warn({ err: error }, "final edit failed — sending as a new message");
        }
      }

      lastId = await this.sendPayload(payload);
    }

    return lastId;
  }

  /**
   * The finalized markdown for the non-collapse path (today's behavior): header anchored above the
   * trimmed body. A header dropped mid-stream (over-limit) is already null here; a header with no
   * body still surfaces the decision label. When the body overflows into chunks the header rides the
   * first via `convertAndSplit`.
   */
  private finalizeMarkdown(): string {
    // The marker bakes a trailing blank line to separate it from the next text segment; at finalize
    // there is none, so drop the dangling whitespace.
    const body = this.buffer.trimEnd();
    const header = this.headerText();
    return header.length === 0 ? body : body.length > 0 ? `${header}\n\n${body}` : header;
  }

  /**
   * The finalized structured payload, chunked entity-safely (DLT-064, S5). `composeCollapsePayload()`
   * splits intermediate = every unit before the last, tail = the last unit: the final answer text, or
   * `[last preface + trailing tool summary]` when the turn ends on a trailing tool.
   * `header ⊕ wrapExpandable(intermediate) ⊕ tail`; an all-intensive turn with no text at all collapses
   * to the whole body being the block. Empty payload ⇒ no chunks ⇒ the caller deletes the placeholder.
   */
  private finalizeCollapseChunks(): TelegramPayload[] {
    const payload = this.composeCollapsePayload();
    return payload.text.length === 0
      ? []
      : splitMessageWithEntities(payload.text, payload.entities);
  }

  /**
   * Fold the tools seen since the last text into a persistent `🔧 …` marker,
   * separated from the surrounding text by blank lines so each segment reads as
   * its own paragraph. No-op when no tools are pending. Does NOT advance `tailStart` — the
   * collapse split moves only in `appendText` when text resumes after a tool group, so a trailing-tool
   * finalize keeps the last unit's preface as the expanded tail (the last unit does not collapse).
   */
  private bakePendingTools(): void {
    if (this.pendingTools.length === 0) return;

    const summary = summarizeToolActivities(this.pendingTools);
    this.pendingTools = [];

    if (this.buffer.length > 0 && !this.buffer.endsWith("\n")) this.buffer += "\n";

    const prefix = this.buffer.length > 0 ? "\n" : "";
    this.buffer += `${prefix}_🔧 ${summary}_\n\n`;
  }

  /**
   * Apply the pending boundary now that the new turn's first text arrives. A retry drops the open
   * text segment only when the turn it replaces streamed that text itself (`retryDropsSegment`); a
   * turn that failed before its first delta leaves an earlier turn's answer where it is. Text that
   * precedes a tool call is never dropped either: pi retries one request at a time, so a retry after
   * a tool result regenerates only what follows the result. After a tool call nothing is left to do
   * here anyway — `appendTool` closed the open segment, and the marker baked at this text ends the
   * buffer on a blank line. This closes the open segment; the text that follows opens its own.
   */
  private applyBoundary(): void {
    if (!this.boundaryPending) return;

    if (this.retryDropsSegment) this.dropOpenSegment();
    this.ensureParagraphBreak();
    this.boundaryPending = false;
    this.retryDropsSegment = false;
    this.textOpen = false;
  }

  /** End the buffer on a paragraph break, so the text appended next starts on its own paragraph. */
  private ensureParagraphBreak(): void {
    if (this.buffer.length === 0 || this.buffer.endsWith("\n\n")) return;

    this.buffer += this.buffer.endsWith("\n") ? "\n" : "\n\n";
  }

  /**
   * Drop the open text segment — the text of a turn pi discarded. Chunks an overflow commit already
   * sent as final messages stay.
   */
  private dropOpenSegment(): void {
    if (this.textOpen) this.buffer = this.buffer.slice(0, this.segmentStart);
  }

  private async flush(force: boolean): Promise<void> {
    if (this.broken) return;

    const now = Date.now();
    if (!force && now - this.lastEditAt < EDIT_THROTTLE_MS) return;

    try {
      await this.commitOverflow();

      const display = this.compose();
      if (display.length === 0 || display === this.lastRendered) return;

      // Streaming always renders the expanded `display` (header + body + transient, inline). The
      // intensive-work collapse is deferred to `finalize()` — the live message never folds as it
      // streams, so a long turn reads as one continuous expanded stream and folds once, on the final
      // message, when the agent finishes.
      const payload = toTelegramEntities(display);
      if (this.messageId == null) {
        this.messageId = await this.sendPayload(payload);
      } else {
        await editWithFallback(this.api, this.chatId, this.messageId, payload, this.log);
      }

      this.lastRendered = display;
      this.lastEditAt = now;
    } catch (error) {
      // Stop streaming entirely — finalize() falls back to plain chunked sends.
      this.broken = true;
      // Best-effort surfacing (R8): the decision took effect, but its header can no longer be rendered.
      if (this.header != null) {
        this.log.info(
          { decisionHeader: this.header },
          "decision header dropped after a render failure (best-effort surfacing)",
        );
      }
      this.log.warn({ err: error }, "streaming send/edit failed — falling back to final send");
    }
  }

  /**
   * When the buffer exceeds the edit limit, finalize every full chunk (the
   * first one in place, via edit) and keep only the tail streaming.
   */
  private async commitOverflow(): Promise<void> {
    if (this.buffer.length <= TELEGRAM_MAX_MESSAGE_LENGTH) return;

    // Split the raw buffer at paragraph boundaries (entity-safe) and keep the raw
    // tail streaming; each committed chunk is converted to an entity payload. The
    // tail must stay raw so later appends + reconversion keep working. A single
    // oversize paragraph with formatting spanning a hard split is the one edge
    // where an entity can be cut here (rare; text always survives).
    const chunks = splitMessage(this.buffer);
    // The tail is an exact suffix of the buffer, so the open text segment keeps its place relative
    // to it: its start shifts with the slice, or lands at 0 when the commit cut inside it.
    const committed = this.buffer.length - (chunks.at(-1)?.length ?? 0);
    this.buffer = chunks.at(-1) ?? "";
    this.segmentStart = Math.max(0, this.segmentStart - committed);

    // Committed chunks render inline — collapse is finalize-only, so an overflow-committed chunk (sent
    // while streaming) never carries its own collapsed block; the turn folds at most once, on the final
    // message, when `finalize()` runs. The turn-scoped header rides the first committed chunk above its
    // inline body and is consumed there so the streaming tail doesn't duplicate it. Mirrors
    // `finalizeMarkdown`, which anchors header + body together on chunk[0].
    for (const [index, chunk] of chunks.slice(0, -1).entries()) {
      const headerOnChunk = index === 0 && this.header != null;
      const body = toTelegramEntities(chunk);
      const payload = headerOnChunk
        ? concatPayloads(toTelegramEntities(this.headerText()), body)
        : body;
      if (headerOnChunk) this.header = null;

      if (this.messageId != null) {
        await editWithFallback(this.api, this.chatId, this.messageId, payload, this.log);
        // The committed chunk is final in place: its ledger entry takes the chunk's full text
        // (replacing the provisional reveal's entry for that id) and the tail streams on fresh.
        this.noteSent(this.messageId, payload.text);
        this.messageId = null;
      } else {
        await this.sendPayload(payload);
      }
    }

    // The committed chunks were the previous message boundary; the streaming tail is a new message,
    // so intensive-work detection resets and the tail is evaluated independently from zero (DLT-064, R9).
    // `tailStart` resets with `boundaryCount` and the `buffer` slice above — the three stay coupled so the
    // collapse split is valid in the kept tail's coordinate space (stale until new markers bake past it).
    this.boundaryCount = 0;
    this.tailStart = 0;
    this.lastRendered = "";
  }

  /**
   * The intermediate region that folds into the collapsed block (DLT-064): everything before the last
   * content-type unit — `buffer.slice(0, tailStart)`. Built only at `finalize()` (collapse is deferred),
   * over the settled buffer. `collapseTailMd()` is its exact complement from `tailStart`.
   */
  private collapseIntermediateMd(): string {
    return this.buffer.slice(0, this.tailStart);
  }

  /**
   * The expanded tail's markdown for the collapse split (DLT-064): the last content-type unit from
   * `tailStart` — the final answer text, or the last preface plus its trailing tool summary when the turn
   * ends on a trailing tool. Built only at `finalize()` (collapse is deferred), over the settled buffer,
   * so it is a plain slice with no live-line handling. The preface explains the tool group, so it stays
   * visible with it rather than folding. Everything before it (`collapseIntermediateMd()`) is the
   * intermediate region that folds into the collapsed block.
   */
  private collapseTailMd(): string {
    return this.buffer.slice(this.tailStart);
  }

  /**
   * The display text to render: an optional decision header anchored above the streamed body and live
   * line. The header is recomposed on every edit so streaming never overwrites it (KD9). While a segment
   * streams (no tool/status line has settled it) the body is held; the header surfaces as the initial
   * reveal only — once anything has rendered it returns "" so flush() no-ops and preserves the visible
   * body rather than editing it back to header-only mid-stream. Because
   * `editMessageText` replaces the FULL message text (re-confirmed vs the Telegram Bot API), the
   * 4096-char limit applies to the whole composition: the transient (lowest priority) is dropped first,
   * then — best-effort (R8) — the header itself is dropped once the body grows past the limit, so a
   * long streamed response degrades gracefully rather than failing the edit. Once dropped the header
   * stays dropped (no flicker) for the rest of the exchange.
   */
  private compose(): string {
    const transient = this.transient;
    // The buffer renders only once a live line (tool/status) settles the segment; while text streams
    // (`transient == null`) it stays buffered in full — see the class doc for the rationale.
    const text = transient == null ? "" : this.buffer;

    // Body = settled text + optional live line, joined by a blank line. Shared by the header and
    // no-header paths so the header is a pure prefix over the existing composition.
    const body = text.length === 0 ? (transient ?? "") : `${text}\n\n${transient}`;

    const header = this.headerText();

    // No header ⇒ today's behavior: drop the transient when body + transient would exceed the limit.
    if (header.length === 0) {
      if (transient == null || text.length === 0) return body;
      return body.length <= TELEGRAM_MAX_MESSAGE_LENGTH ? body : text;
    }

    // With a header: anchor it above the body. Drop the transient first if the composition is too long.
    // `body` is empty only while a segment streams (`transient == null`): reveal the header on the first
    // render, then hold — return "" so flush() no-ops and preserves the visible body instead of erasing it.
    const initialHeaderReveal = this.lastRendered.length === 0 ? header : "";
    const withTransient = body.length > 0 ? `${header}\n\n${body}` : initialHeaderReveal;
    if (withTransient.length <= TELEGRAM_MAX_MESSAGE_LENGTH) return withTransient;

    if (transient != null && text.length > 0) {
      const withoutTransient = `${header}\n\n${text}`;
      if (withoutTransient.length <= TELEGRAM_MAX_MESSAGE_LENGTH) return withoutTransient;
    }

    // Header + settled text still won't fit: best-effort — drop the header for the rest of the stream.
    this.log.info(
      { decisionHeader: this.header },
      "decision header dropped — body exceeded the edit limit (best-effort surfacing)",
    );
    this.header = null;
    return body.length <= TELEGRAM_MAX_MESSAGE_LENGTH ? body : text;
  }

  /**
   * The structured payload built when collapse is active (DLT-064) — `header ⊕ wrapExpandable(intermediate)
   * ⊕ tail` — so every unit before the last folds into one collapsed block while the last unit (preface
   * text plus a trailing tool) stays expanded. The intermediate/tail split keys off content-type
   * transitions (`tailStart`), not paragraph breaks. The header is converted separately and prepended via
   * `concatPayloads` so it anchors above the block, never nested inside it (DES-009, S6). An empty tail
   * collapses to the whole body being the block via `concatPayloads`' empty-operand rule. Callers gate on
   * `collapseActive()`.
   */
  private composeCollapsePayload(): TelegramPayload {
    const intermediate = toTelegramEntities(this.collapseIntermediateMd());
    const tail = toTelegramEntities(this.collapseTailMd());
    const block = concatPayloads(wrapExpandable(intermediate), tail);
    return concatPayloads(toTelegramEntities(this.headerText()), block);
  }

  /** The markdown display of the decision header (the whole label + note in italics), or "" when none. */
  private headerText(): string {
    if (this.header == null) return "";
    return composeDecisionHeaderText(this.header);
  }

  /**
   * Send a fresh payload as a new message, honoring the renderer's `silent` setting so
   * streamed work-in-progress and overflow never fire partial pushes. Centralized so every
   * fresh send from the renderer shares that contract — including noting the send in the
   * exchange's ledger (the provisional text is later replaced by the finalize edit's entry).
   */
  private async sendPayload(payload: TelegramPayload): Promise<number> {
    const id = await sendWithFallback(this.api, this.chatId, payload, { silent: this.silent });
    this.noteSent(id, payload.text);
    return id;
  }

  /** Upsert a ledger entry: same-id re-notes replace the text, keeping send order. */
  private noteSent(id: number, text: string): void {
    this.sentChunksById.set(id, text);
  }

  /**
   * Fallback path after a streaming failure: the partial message may hold
   * stale or duplicated content, so drop it and send the full remainder fresh.
   * The deleted tail's ledger entry is pruned with it (only the fresh sends are
   * recorded); committed overflow chunks survive untouched in the ledger.
   */
  private async finalizeBroken(): Promise<number | null> {
    await this.deleteCurrentMessage();

    const sent = await sendChunked(this.api, this.chatId, this.buffer.trimEnd(), {
      silent: this.silent,
    });

    for (const chunk of sent) this.noteSent(chunk.id, chunk.text);

    return sent.at(-1)?.id ?? null;
  }

  private async deleteCurrentMessage(): Promise<void> {
    const messageId = this.messageId;
    if (messageId == null) return;

    this.messageId = null;
    // A deleted message leaves the ledger — no entry may point at a nonexistent message.
    this.sentChunksById.delete(messageId);

    await this.api
      .deleteMessage(this.chatId, messageId)
      .catch((error) => this.log.warn({ err: error }, "streaming message cleanup failed"));
  }
}
