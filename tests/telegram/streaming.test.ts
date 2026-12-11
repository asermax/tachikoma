import type { MessageEntity } from "grammy/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TELEGRAM_MAX_MESSAGE_LENGTH } from "../../src/extensions/telegram/chunking.ts";
import {
  type TelegramPayload,
  toTelegramEntities,
} from "../../src/extensions/telegram/entities.ts";
import { EDIT_THROTTLE_MS, StreamRenderer } from "../../src/extensions/telegram/streaming.ts";
import type { Logger } from "../../src/log.ts";

/** The literal display text the renderer produces for a given markdown input. */
const rendered = (markdown: string): string => toTelegramEntities(markdown).text;

const fakeLog = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
} as unknown as Logger;

interface ApiCall {
  type: "send" | "edit" | "delete";
  messageId?: number;
  text?: string;
  /** Entities passed in the `other` options arg (DLT-064): present only when non-empty. */
  entities?: MessageEntity[];
}

const fakeApi = () => {
  const calls: ApiCall[] = [];
  let next = 0;

  // The 4th param captures `other?.entities` (where the expandable_blockquote travels). It is recorded
  // only when non-empty so existing assertions that check just {type, text, messageId} stay exact.
  const recordEntities = (other?: {
    entities?: MessageEntity[];
  }): { entities?: MessageEntity[] } =>
    other?.entities?.length ? { entities: other.entities } : {};

  return {
    calls,
    sendMessage: vi.fn(
      async (_chat: number, text: string, other?: { entities?: MessageEntity[] }) => {
        calls.push({ type: "send", text, ...recordEntities(other) });
        next += 1;
        return { message_id: next };
      },
    ),
    editMessageText: vi.fn(
      async (
        _chat: number,
        messageId: number,
        text: string,
        other?: { entities?: MessageEntity[] },
      ) => {
        calls.push({ type: "edit", messageId, text, ...recordEntities(other) });
        return true;
      },
    ),
    deleteMessage: vi.fn(async (_chat: number, messageId: number) => {
      calls.push({ type: "delete", messageId });
      return true;
    }),
  };
};

// Payload/entity assertion helpers, redeclared inline (the ones in entities.test.ts are module-local).
const findEntity = (call: ApiCall | undefined, type: string) =>
  call?.entities?.find((e) => e.type === type);

/** Like `findEntity`, but asserts the entity is present and returns it non-optionally. */
const mustEntity = (call: ApiCall | undefined, type: string): MessageEntity => {
  const entity = findEntity(call, type);
  if (!entity) throw new Error(`expected a ${type} entity on ${call?.type ?? "no"} call`);
  return entity;
};

/** The payload recorded for a call (text + entities), for entity-level assertions. */
const payloadOf = (call: ApiCall | undefined): TelegramPayload => ({
  text: call?.text ?? "",
  entities: call?.entities ?? [],
});

const notModifiedError = () =>
  Object.assign(new Error("400: Bad Request: message is not modified"), {
    description: "Bad Request: message is not modified",
  });

describe("StreamRenderer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("holds streamed text until a tool call or finalize reveals it in one go", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);

    // Nothing renders while text streams — no progressive paragraph streaming.
    await renderer.appendText("Hello");
    expect(api.calls).toEqual([]);

    // More text (even past a paragraph break) still streams invisibly...
    await renderer.appendText(" there.\n\nSecond");
    expect(api.calls).toEqual([]);

    // ...until finalize reveals the whole segment in one go.
    expect(await renderer.finalize()).toBe(1);
    expect(api.calls.at(-1)).toEqual({ type: "send", text: rendered("Hello there.\n\nSecond") });
  });

  it("throttles rapid tool-boundary reveals", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);

    // Text streams invisibly; the first tool call reveals it as one unit.
    await renderer.appendText("First.");
    await renderer.appendTool("read", { path: "/a.ts" });
    expect(api.calls).toHaveLength(1);

    // More text streams; a second tool call within the throttle window is buffered.
    await renderer.appendText("Second.");
    await renderer.appendTool("read", { path: "/b.ts" });
    expect(api.calls).toHaveLength(1);

    // Past the throttle window, the next tool call reveals the settled text.
    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    await renderer.appendTool("read", { path: "/c.ts" });
    expect(api.calls).toHaveLength(2);
    expect(api.calls.at(-1)).toMatchObject({ type: "edit", messageId: 1 });
  });

  it("bakes a tool marker between text segments and shows a live line while running", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);

    // Settled text plus a live tool line renders the whole buffer beneath it,
    // even without a trailing paragraph break.
    await renderer.appendText("Let me search.");
    await renderer.appendTool("grep", { pattern: "skippable" });
    expect(api.calls.at(-1)).toMatchObject({
      type: "send",
      text: rendered("Let me search.\n\n_🔧 Searching for 'skippable'_"),
    });

    // Text after the tool is held until finalize bakes the summary marker.
    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    await renderer.appendText("Found it.\n\n");
    expect(api.calls).toHaveLength(1);

    await renderer.finalize();
    expect(api.calls.at(-1)).toMatchObject({
      type: "edit",
      messageId: 1,
      text: rendered("Let me search.\n\n_🔧 Searching for `skippable`_\n\nFound it."),
    });
  });

  it("shows a marker-only message before any text arrives", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);

    await renderer.showTransient("Compacting…");

    expect(api.calls).toMatchObject([{ type: "send", text: rendered("_Compacting…_") }]);
  });

  it("finalize bypasses the throttle and flushes the trailing paragraph", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);

    await renderer.appendText("Hello");
    await renderer.appendText(" world");
    expect(api.calls).toEqual([]);

    expect(await renderer.finalize()).toBe(1);
    expect(api.calls.at(-1)).toEqual({ type: "send", text: rendered("Hello world") });
  });

  it("bakes a pending tool summary at finalize when no trailing text follows", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);

    await renderer.appendText("Done.");
    await renderer.appendTool("read", { path: "/tmp/notes/config.ts" });

    expect(await renderer.finalize()).toBe(1);
    expect(api.calls.at(-1)).toMatchObject({
      type: "edit",
      messageId: 1,
      text: rendered("Done.\n\n_🔧 Reading `config.ts`_"),
    });
  });

  it("finalizes the current message and continues in a new one past the edit cap", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);
    const first = "a".repeat(3000);
    const second = "b".repeat(3000);

    // Both segments stream invisibly until the buffer crosses the edit limit...
    await renderer.appendText(`${first}\n\n`);
    expect(api.calls).toEqual([]);

    // ...then the overflow commits the first chunk as its own message and keeps
    // the tail held.
    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    await renderer.appendText(`${second}\n\n`);
    expect(api.calls).toEqual([{ type: "send", text: rendered(first) }]);

    // finalize flushes the held tail as a second message.
    expect(await renderer.finalize()).toBe(2);
    expect(api.calls.at(-1)).toEqual({ type: "send", text: rendered(second) });
  });

  it("chunks overflow at finalize when the throttle held the last flushes back", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);
    const text = "a".repeat(TELEGRAM_MAX_MESSAGE_LENGTH + 100);

    await renderer.appendText("start");
    await renderer.appendText(text.slice(5));

    // "start" alone never rendered (no paragraph break), so the first overflow
    // chunk is sent fresh rather than edited into an existing message.
    expect(await renderer.finalize()).toBe(2);
    expect(api.calls).toEqual([
      { type: "send", text: rendered(`start${text.slice(5, TELEGRAM_MAX_MESSAGE_LENGTH)}`) },
      { type: "send", text: rendered(text.slice(TELEGRAM_MAX_MESSAGE_LENGTH)) },
    ]);
  });

  it("treats 'message is not modified' rejections as benign", async () => {
    const api = fakeApi();
    api.editMessageText.mockRejectedValueOnce(notModifiedError());
    const renderer = new StreamRenderer(api, 42, fakeLog);

    // The first tool call reveals the held text as a new message.
    await renderer.appendText("Hello.");
    await renderer.appendTool("read", { path: "/a.ts" });

    // A second tool call past the throttle edits it in place; the "not modified"
    // rejection is swallowed (the visible content already matches).
    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    await renderer.appendText("again.");
    await renderer.appendTool("read", { path: "/b.ts" });

    // The renderer keeps going past the benign rejection.
    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    await renderer.appendText("more.");
    await renderer.appendTool("read", { path: "/c.ts" });

    expect(api.calls.at(-1)).toMatchObject({ type: "edit", messageId: 1 });
  });

  it("falls back to final-send behavior when an edit fails", async () => {
    const api = fakeApi();
    api.editMessageText.mockRejectedValue(new Error("400: message can't be edited"));
    const renderer = new StreamRenderer(api, 42, fakeLog);

    // The first tool call sends the held text; the second tool call's edit fails,
    // marking the renderer broken.
    await renderer.appendText("Hello.");
    await renderer.appendTool("read", { path: "/a.ts" });
    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    await renderer.appendText("world.");
    await renderer.appendTool("read", { path: "/b.ts" });

    // Only the initial send went out before the renderer broke.
    expect(api.calls.filter((call) => call.type === "send")).toHaveLength(1);

    expect(await renderer.finalize()).toBe(2);
    expect(api.calls.at(-2)).toEqual({ type: "delete", messageId: 1 });
    expect(api.calls.at(-1)).toMatchObject({
      type: "send",
      text: rendered("Hello.\n\n_🔧 Reading `a.ts`_\n\nworld.\n\n_🔧 Reading `b.ts`_"),
    });
  });

  it("deletes the placeholder when only markers were shown", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);

    await renderer.showTransient("Compacting…");

    expect(await renderer.finalize()).toBeNull();
    expect(api.calls.at(-1)).toEqual({ type: "delete", messageId: 1 });
  });

  it("returns null from finalize when nothing was rendered", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);

    expect(await renderer.finalize()).toBeNull();
    expect(api.calls).toEqual([]);
  });

  it("sends the first chunk fresh when the final edit fails", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);

    // A tool call reveals the held text, creating a message to edit at finalize.
    await renderer.appendText("Hello.");
    await renderer.appendTool("read", { path: "/a.ts" });
    expect(api.calls.at(-1)).toMatchObject({
      type: "send",
      text: rendered("Hello.\n\n_🔧 Reading /a.ts_"),
    });

    api.editMessageText.mockRejectedValue(new Error("400: message can't be edited"));
    vi.advanceTimersByTime(EDIT_THROTTLE_MS);

    const lastId = await renderer.finalize();

    expect(fakeLog.warn).toHaveBeenCalledWith(
      expect.anything(),
      "final edit failed — sending as a new message",
    );
    expect(api.calls.at(-1)).toMatchObject({
      type: "send",
      text: rendered("Hello.\n\n_🔧 Reading `a.ts`_"),
    });
    expect(lastId).toBe(2);
  });

  it("bakes a tool marker with no leading text when a tool precedes any output", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);

    // A tool runs before any text: the baked marker has no preceding paragraph,
    // so no separating newline is prefixed.
    await renderer.appendTool("grep", { pattern: "first" });
    await renderer.appendText("Now the answer.");

    expect(await renderer.finalize()).toBe(1);
    expect(api.calls.at(-1)?.text).toBe(rendered("_🔧 Searching for `first`_\n\nNow the answer."));
  });

  it("does not double the newline when the buffer already ends with one", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);

    // Buffer ends in a newline before baking, so the separator guard is skipped.
    await renderer.appendText("Line one.\n");
    await renderer.appendTool("read", { path: "/a/b.ts" });
    await renderer.appendText("Done.");

    expect(await renderer.finalize()).toBe(1);
    expect(api.calls.at(-1)?.text).toBe(rendered("Line one.\n\n_🔧 Reading `b.ts`_\n\nDone."));
  });

  it("drops the live line when appending it would exceed the edit limit", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);

    // Settled text fills the budget; a transient line cannot be appended beneath
    // it without overflowing, so only the settled text renders.
    const big = `${"a".repeat(TELEGRAM_MAX_MESSAGE_LENGTH - 5)}\n\n`;
    await renderer.appendText(big);

    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    await renderer.showTransient("status that pushes past the limit");

    // The whole buffer (its trailing break included) renders; the transient is dropped.
    expect(api.calls.at(-1)?.text).toBe(rendered(big));
  });

  it("returns null from a broken finalize when no buffer text survives", async () => {
    const api = fakeApi();
    api.sendMessage.mockRejectedValue(new Error("400: chat not found"));
    const renderer = new StreamRenderer(api, 42, fakeLog);

    // The first send (a transient-only render) fails, marking the renderer broken
    // while the buffer is still empty; the broken finalize then has nothing to send.
    await renderer.showTransient("status");

    expect(await renderer.finalize()).toBeNull();
  });

  it("swallows a delete failure while cleaning up the placeholder", async () => {
    const api = fakeApi();
    api.deleteMessage.mockRejectedValue(new Error("400: message to delete not found"));
    const renderer = new StreamRenderer(api, 42, fakeLog);

    await renderer.showTransient("Compacting…");

    expect(await renderer.finalize()).toBeNull();
    expect(fakeLog.warn).toHaveBeenCalledWith(
      expect.anything(),
      "streaming message cleanup failed",
    );
  });
});

describe("StreamRenderer sentChunks (outbound ledger capture, R19)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("captures a finalize edit with the FINAL text, replacing the provisional reveal entry", async () => {
    // The common single-message path: a tool reveals the held text as a provisional send, then
    // finalize edits that same message to its final form. The ledger entry must hold the final
    // text under the same id — the baked tool summary (`a.ts`), not the live label (/a.ts).
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);

    await renderer.appendText("Hello.");
    await renderer.appendTool("read", { path: "/a.ts" }); // reveal: send id 1 (provisional)
    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    await renderer.appendText("Done.");
    expect(await renderer.finalize()).toBe(1);

    expect(renderer.sentChunks()).toEqual([
      { id: 1, text: rendered("Hello.\n\n_🔧 Reading `a.ts`_\n\nDone.") },
    ]);
  });

  it("captures a fresh finalize send when no message was revealed mid-stream", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);

    await renderer.appendText("Hello");
    await renderer.appendText(" world");
    await renderer.finalize();

    expect(renderer.sentChunks()).toEqual([{ id: 1, text: rendered("Hello world") }]);
  });

  it("captures every chunk of a multi-chunk finalize, in send order", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);
    const text = "a".repeat(TELEGRAM_MAX_MESSAGE_LENGTH + 100);

    await renderer.appendText("start");
    await renderer.appendText(text.slice(5));
    await renderer.finalize();

    expect(renderer.sentChunks()).toEqual([
      { id: 1, text: rendered(`start${text.slice(5, TELEGRAM_MAX_MESSAGE_LENGTH)}`) },
      { id: 2, text: rendered(text.slice(TELEGRAM_MAX_MESSAGE_LENGTH)) },
    ]);
  });

  it("captures an overflow-committed chunk finalized in place by edit", async () => {
    // The reveal creates message 1; the overflow commit then finalizes the first chunk INTO
    // that message by edit (the entry must take the committed chunk's full text, replacing the
    // provisional reveal), further committed chunks send fresh, and the tail lands at finalize.
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);

    await renderer.appendText("Lead.");
    await renderer.appendTool("read", { path: "/a.ts" }); // reveal: send id 1
    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    await renderer.appendText(`${"a".repeat(TELEGRAM_MAX_MESSAGE_LENGTH + 200)}\n\n`);
    await renderer.finalize();

    const chunks = renderer.sentChunks();
    // splitMessage keeps paragraph boundaries: ["Lead.\n\n<marker>", "a"×4096, "a"×200] — the
    // first is edited into message 1, the second sends fresh, the tail lands at finalize.
    expect(chunks.map((chunk) => chunk.id)).toEqual([1, 2, 3]);
    // The edit-finalized chunk carries the baked tool summary (basename "a.ts" — entity
    // conversion drops the code backticks), not the provisional live label ("/a.ts").
    expect(chunks[0]?.text).toContain("Reading a.ts");
    expect(chunks[0]?.text).not.toContain("/a.ts");
    expect(chunks[0]?.text.startsWith("Lead.")).toBe(true);
  });

  it("prunes the entry when the placeholder is deleted by an empty finalize", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);

    await renderer.showTransient("Compacting…"); // send id 1 (provisional entry)
    expect(await renderer.finalize()).toBeNull();

    expect(renderer.sentChunks()).toEqual([]);
  });

  it("prunes the deleted tail on the broken path and records only the fresh re-sends", async () => {
    const api = fakeApi();
    api.editMessageText.mockRejectedValue(new Error("400: message can't be edited"));
    const renderer = new StreamRenderer(api, 42, fakeLog);

    await renderer.appendText("Hello.");
    await renderer.appendTool("read", { path: "/a.ts" }); // send id 1 (provisional)
    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    await renderer.appendText("world.");
    await renderer.appendTool("read", { path: "/b.ts" }); // edit fails → broken
    await renderer.finalize(); // deletes id 1, re-sends the full buffer fresh

    expect(renderer.sentChunks()).toEqual([
      { id: 2, text: rendered("Hello.\n\n_🔧 Reading `a.ts`_\n\nworld.\n\n_🔧 Reading `b.ts`_") },
    ]);
  });

  it("keeps overflow-committed chunks when the broken path re-sends the tail", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);
    const first = "a".repeat(TELEGRAM_MAX_MESSAGE_LENGTH + 100);

    await renderer.appendText(first); // held — nothing revealed yet
    await renderer.appendText("\n\nb-tail"); // flush → commitOverflow sends chunk 1 fresh; tail held
    expect(api.calls.filter((call) => call.type === "send")).toHaveLength(1);

    // Reveal the tail (send id 2), then break the renderer: the next tool's settle edit rejects.
    // (Pure text never edits — it stays held — so a tool call is what triggers the failing edit.)
    await renderer.appendTool("read", { path: "/x.ts" });
    api.editMessageText.mockRejectedValue(new Error("400: message can't be edited"));
    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    await renderer.appendTool("read", { path: "/y.ts" }); // the edit rejects → broken
    await renderer.finalize(); // deletes id 2 (pruned), re-sends the tail fresh

    // Committed chunk 1 survives; the deleted tail (2) leaves no entry; the fresh re-send (3) lands.
    expect(renderer.sentChunks().map((chunk) => chunk.id)).toEqual([1, 3]);
    expect(renderer.sentChunks()[1]?.text).toContain("b-tail");
  });
});

describe("StreamRenderer decision header (DLT-181)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("surfaces the header at stream start and joins the held body at finalize", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);
    renderer.setHeader({
      label: "📌 Checkpoint set",
      note: "main line parked",
      rollbackable: true,
    });

    await renderer.appendText("First.\n\n");
    // The header renders immediately (R8 best-effort); the body is held with the stream.
    expect(api.calls[0]).toMatchObject({
      type: "send",
      text: rendered("_📌 Checkpoint set — main line parked_"),
    });

    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    await renderer.appendText("Second.\n\n");
    // Still held — no new render while text streams.
    expect(api.calls).toHaveLength(1);

    // finalize recomposes the header above the now-settled body, edited in place.
    expect(await renderer.finalize()).toBe(1);
    expect(api.calls.at(-1)).toMatchObject({
      type: "edit",
      messageId: 1,
      text: rendered("_📌 Checkpoint set — main line parked_\n\nFirst.\n\nSecond."),
    });
  });

  it("renders no header when unset (today's behavior)", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);

    await renderer.appendText("Hello.\n\n");
    // No header and no tool — nothing renders while text streams.
    expect(api.calls).toEqual([]);

    expect(await renderer.finalize()).toBe(1);
    expect(api.calls.at(-1)).toEqual({ type: "send", text: rendered("Hello.") });
  });

  it("renders a label-only header when the note is empty", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);
    renderer.setHeader({ label: "🆕 New topic", note: "", rollbackable: false });

    await renderer.appendText("Body.\n\n");
    // The label-only header renders at start; the body is held.
    expect(api.calls[0]?.text).toBe(rendered("_🆕 New topic_"));

    expect(await renderer.finalize()).toBe(1);
    expect(api.calls.at(-1)?.text).toBe(rendered("_🆕 New topic_\n\nBody."));
  });

  it("keeps the header above a transient line, recomposed each edit", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);
    renderer.setHeader({ label: "📌 Checkpoint set", note: "parked", rollbackable: true });

    await renderer.appendText("Settled.");
    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    await renderer.appendTool("grep", { pattern: "needle" });

    // header + settled body + live tool line, all recomposed together.
    expect(api.calls.at(-1)?.text).toBe(
      rendered("_📌 Checkpoint set — parked_\n\nSettled.\n\n_🔧 Searching for 'needle'_"),
    );
  });

  it("does not clear the visible body when pure text streams after a tool settles it", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);
    renderer.setHeader({ label: "📌 Checkpoint set", note: "parked", rollbackable: true });

    // A tool settles the first segment: the header renders at start, then header + body + tool on the settle.
    await renderer.appendText("Body.");
    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    await renderer.appendTool("read", { path: "/a.ts" });
    expect(api.calls.at(-1)?.text).toBe(
      rendered("_📌 Checkpoint set — parked_\n\nBody.\n\n_🔧 Reading /a.ts_"),
    );
    expect(api.calls).toHaveLength(2); // the start header send + the settle edit

    // More pure text streams past the throttle: the message must keep the settled body — it must NOT
    // be edited back to a header-only message that clears the visible body mid-stream.
    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    await renderer.appendText("More pure text streaming in.");
    expect(api.calls).toHaveLength(2); // no new render — the visible body is preserved
    expect(api.calls.at(-1)?.text).toBe(
      rendered("_📌 Checkpoint set — parked_\n\nBody.\n\n_🔧 Reading /a.ts_"),
    );
  });

  it("drops the header (best-effort) when the body exceeds the edit limit and logs the descriptor", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);
    renderer.setHeader({ label: "📌 Checkpoint set", note: "parked", rollbackable: true });

    // Body just under the limit on its own; header + body overflows it.
    const big = `${"a".repeat(TELEGRAM_MAX_MESSAGE_LENGTH - 5)}\n\n`;
    await renderer.appendText(big);
    // The header renders at start while the body is still held.
    expect(api.calls.at(-1)?.text).toBe(rendered("_📌 Checkpoint set — parked_"));

    // A tool call composes header + held body, which overflows the edit limit, so the
    // header drops and the body alone renders; the descriptor is logged (R8 best-effort).
    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    await renderer.appendTool("read", { path: "/x.ts" });
    expect(api.calls.at(-1)?.text).toBe(rendered(big));
    expect(fakeLog.info).toHaveBeenCalledWith(
      expect.objectContaining({
        decisionHeader: { label: "📌 Checkpoint set", note: "parked", rollbackable: true },
      }),
      "decision header dropped — body exceeded the edit limit (best-effort surfacing)",
    );
  });

  it("includes the header on the finalized message", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);
    renderer.setHeader({ label: "📌 Checkpoint set", note: "parked", rollbackable: true });

    await renderer.appendText("Body.\n\n");
    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    await renderer.appendText("More.");

    expect(await renderer.finalize()).toBe(1);
    expect(api.calls.at(-1)?.text).toBe(rendered("_📌 Checkpoint set — parked_\n\nBody.\n\nMore."));
  });

  it("logs the descriptor and falls back when a render fails mid-stream (R8)", async () => {
    const api = fakeApi();
    api.editMessageText.mockRejectedValue(new Error("400: message can't be edited"));
    const renderer = new StreamRenderer(api, 42, fakeLog);
    renderer.setHeader({ label: "📌 Checkpoint set", note: "parked", rollbackable: true });

    await renderer.appendText("First.\n\n");
    // The header renders at start (the send succeeds); the body is held.
    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    await renderer.appendText("Second.");
    // A tool call triggers the in-place edit, which fails and marks the renderer broken.
    await renderer.appendTool("read", { path: "/a.ts" });

    // The edit failure marks the renderer broken and logs the dropped descriptor.
    expect(fakeLog.info).toHaveBeenCalledWith(
      expect.objectContaining({
        decisionHeader: { label: "📌 Checkpoint set", note: "parked", rollbackable: true },
      }),
      "decision header dropped after a render failure (best-effort surfacing)",
    );
  });

  it("anchors the header above the first committed chunk when the body overflows mid-stream (no seed)", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);
    renderer.setHeader({ label: "🆕 New topic", note: "", rollbackable: false });

    // The very first segment already exceeds the edit limit, so commitOverflow commits a chunk before
    // any body is revealed. The header must ride that first committed chunk — not land as a separate
    // header-only message after the body.
    const big = `${"a".repeat(TELEGRAM_MAX_MESSAGE_LENGTH + 200)}\n\n`;
    await renderer.appendText(big);
    await renderer.finalize();

    const sends = api.calls.filter((call) => call.type === "send");
    // The header rides the first send, above the body chunk…
    expect(sends[0]?.text).toContain("New topic");
    // …appears exactly once…
    expect(sends.filter((call) => call.text?.includes("New topic"))).toHaveLength(1);
    // …and is never sent as a header-only message.
    expect(sends.every((call) => call.text !== rendered("_🆕 New topic_"))).toBe(true);
  });

  it("keeps the header on the first message when streaming later overflows the edit limit", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);
    renderer.setHeader({ label: "📌 Checkpoint set", note: "parked", rollbackable: true });

    // A short lead segment reveals the header on message 1 (the common reveal).
    await renderer.appendText("Lead paragraph.\n\n");
    expect(api.calls[0]).toMatchObject({
      type: "send",
      text: rendered("_📌 Checkpoint set — parked_"),
    });

    // Streaming then pushes the buffer past the edit limit: commitOverflow must edit message 1 to the
    // first body chunk WITH the header still anchored above it — not clobber the header and re-reveal it
    // on a separate trailing message.
    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    await renderer.appendText(`${"a".repeat(TELEGRAM_MAX_MESSAGE_LENGTH + 200)}\n\n`);
    await renderer.finalize();

    const editsToFirst = api.calls.filter((call) => call.type === "edit" && call.messageId === 1);
    // The first message keeps the header anchored above its body chunk.
    expect(editsToFirst.at(-1)?.text).toContain("Checkpoint set");
    // After the initial reveal, no call reverts to a header-only message.
    const headerOnly = rendered("_📌 Checkpoint set — parked_");
    expect(api.calls.slice(1).every((call) => call.text !== headerOnly)).toBe(true);
  });
});

describe("StreamRenderer intensive-work detection (DLT-064)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Construct with the collapse config as trailing args (mirroring channel.ts); defaults keep the
  // existing suites byte-identical. `collapse`/`threshold` are the last two StreamRenderer params.
  const make = (api: ReturnType<typeof fakeApi>, collapse = true, threshold = 4): StreamRenderer =>
    new StreamRenderer(api, 42, fakeLog, null, false, collapse, threshold);

  it("counts a block of tools followed by text as a single boundary, not one per tool (R1)", async () => {
    const api = fakeApi();
    // threshold 1: a count of 1 stays inactive (1 > 1 is false), but a per-tool count of 5 would be active.
    const renderer = make(api, true, 1);
    await renderer.appendTool("read", { path: "/a.ts" });
    await renderer.appendTool("read", { path: "/b.ts" });
    await renderer.appendTool("read", { path: "/c.ts" });
    await renderer.appendTool("read", { path: "/d.ts" });
    await renderer.appendTool("read", { path: "/e.ts" });
    await renderer.appendText("All read.\n\n");

    expect(renderer.collapseActive()).toBe(false);
  });

  it("does not count a trailing tool block with no following text (R9)", async () => {
    const api = fakeApi();
    // threshold 1: one boundary stays inactive; a second would flip it active.
    const renderer = make(api, true, 1);
    await renderer.appendTool("read", { path: "/a.ts" });
    await renderer.appendText("step\n\n"); // boundary 1
    expect(renderer.collapseActive()).toBe(false);

    // Trailing tool with no following text — its summary bakes at finalize but adds no boundary.
    await renderer.appendTool("read", { path: "/b.ts" });
    await renderer.finalize();

    expect(renderer.collapseActive()).toBe(false);
  });

  it("completes a boundary with even a single character of text (R1)", async () => {
    const api = fakeApi();
    // threshold 0: one boundary flips collapse active.
    const renderer = make(api, true, 0);
    await renderer.appendTool("read", { path: "/a.ts" });
    expect(renderer.collapseActive()).toBe(false);

    await renderer.appendText("x"); // any text, even one char, completes the boundary
    expect(renderer.collapseActive()).toBe(true);
  });

  it("does not count a status (transient) event as a boundary (R1)", async () => {
    const api = fakeApi();
    // threshold 1: two boundaries are active, one is not — so a spurious status boundary would show.
    const renderer = make(api, true, 1);
    await renderer.appendTool("read", { path: "/a.ts" });
    await renderer.appendText("first\n\n"); // boundary 1
    await renderer.showTransient("Compacting…"); // status — NOT a boundary
    await renderer.appendText("second\n\n"); // no pending tools → no boundary
    expect(renderer.collapseActive()).toBe(false);

    // Contrast: a second tool→text transition does add a boundary → active.
    const other = make(fakeApi(), true, 1);
    await other.appendTool("read", { path: "/a.ts" });
    await other.appendText("first\n\n");
    await other.appendTool("read", { path: "/b.ts" });
    await other.appendText("second\n\n"); // boundary 2 → active
    expect(other.collapseActive()).toBe(true);
  });

  it("activates collapse only once the count exceeds the default threshold of 4 (R6)", async () => {
    const api = fakeApi();
    const renderer = make(api); // defaults: collapse on, threshold 4
    for (let i = 0; i < 4; i += 1) {
      await renderer.appendTool("read", { path: `/f${i}.ts` });
      await renderer.appendText(`step ${i}\n\n`); // four boundaries
    }
    expect(renderer.collapseActive()).toBe(false); // 4 > 4 is false

    await renderer.appendTool("read", { path: "/f4.ts" });
    await renderer.appendText("step 4\n\n"); // fifth boundary
    expect(renderer.collapseActive()).toBe(true); // 5 > 4
  });

  it("honors a custom intensiveWorkThreshold (R6)", async () => {
    const api = fakeApi();
    const renderer = make(api, true, 1);
    await renderer.appendTool("read", { path: "/a.ts" });
    await renderer.appendText("one\n\n"); // boundary 1 → 1 > 1 false
    expect(renderer.collapseActive()).toBe(false);

    await renderer.appendTool("read", { path: "/b.ts" });
    await renderer.appendText("two\n\n"); // boundary 2 → 2 > 1 true
    expect(renderer.collapseActive()).toBe(true);
  });

  it("never collapses when collapseIntensiveWork is disabled (R7)", async () => {
    const api = fakeApi();
    const renderer = make(api, false, 4);
    for (let i = 0; i < 6; i += 1) {
      await renderer.appendTool("read", { path: `/f${i}.ts` });
      await renderer.appendText(`step ${i}\n\n`); // six boundaries
    }
    expect(renderer.collapseActive()).toBe(false);
  });

  it("resets detection at each message boundary (overflow commit) so the tail is evaluated independently (R9)", async () => {
    const api = fakeApi();
    // threshold 0: a single tool→text boundary makes collapse active.
    const renderer = make(api, true, 0);
    await renderer.appendTool("read", { path: "/a.ts" });
    await renderer.appendText("seed\n\n"); // boundary 1 → active
    expect(renderer.collapseActive()).toBe(true);

    // Advance past the throttle so the next flush reaches commitOverflow, then overflow the buffer
    // past the 4096-char edit limit. commitOverflow finalizes the earlier chunk(s) in place and
    // resets the boundary counter, so the streaming tail message starts fresh from zero.
    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    await renderer.appendText(`${"x".repeat(TELEGRAM_MAX_MESSAGE_LENGTH + 10)}\n\n`);

    expect(renderer.collapseActive()).toBe(false);
  });
});

describe("StreamRenderer intensive-work collapse (DLT-064)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Same trailing-arg shape as channel.ts; a low threshold makes a turn intensive after a couple of
  // tool→text boundaries so the payload-level behavior is observable without five segments.
  const make = (api: ReturnType<typeof fakeApi>, collapse = true, threshold = 4): StreamRenderer =>
    new StreamRenderer(api, 42, fakeLog, null, false, collapse, threshold);

  it("folds intermediate segments into an expandable_blockquote, leaving the final answer expanded (R2/R5)", async () => {
    const api = fakeApi();
    const renderer = make(api, true, 1); // 2 boundaries ⇒ active
    await renderer.appendTool("read", { path: "/a.ts" });
    await renderer.appendText("first\n\n"); // boundary 1
    await renderer.appendTool("read", { path: "/b.ts" });
    await renderer.appendText("second\n\n"); // boundary 2 ⇒ active
    await renderer.appendTool("read", { path: "/c.ts" });
    await renderer.appendText("final answer"); // boundary 3; no trailing break ⇒ live tail
    await renderer.finalize();

    const last = api.calls.at(-1);
    const block = mustEntity(last, "expandable_blockquote");
    // The collapsed block covers the intermediate region; the final answer sits AFTER it (expanded).
    expect(last.text.slice(block.offset, block.offset + block.length)).not.toContain(
      "final answer",
    );
    expect(last.text.slice(block.offset + block.length)).toContain("final answer");
  });

  it("flattens nested `>` in the folded region so the block stays one expandable_blockquote (R1)", async () => {
    // The folded region is agent markdown that may contain `>` quotes; those would nest a
    // `blockquote` inside the `expandable_blockquote` (Telegram forbids it) and split the
    // message. wrapExpandable flattens them — while a `>` in the expanded tail stays a real
    // blockquote (it is outside the block).
    const api = fakeApi();
    const renderer = make(api, true, 1); // 2 boundaries ⇒ active
    await renderer.appendTool("read", { path: "/a.ts" });
    await renderer.appendText("> early quote\n\n"); // boundary 1 — folds into the block
    await renderer.appendTool("read", { path: "/b.ts" });
    await renderer.appendText("> late quote"); // boundary 2 ⇒ active; last unit ⇒ expanded tail
    await renderer.finalize();

    const last = api.calls.at(-1);
    const block = mustEntity(last, "expandable_blockquote");
    const blockEnd = block.offset + block.length;
    // The folded `>` is plain text inside the block (its blockquote entity was stripped).
    expect(last.text.slice(block.offset, blockEnd)).toContain("early quote");
    expect(last.text.slice(block.offset, blockEnd)).not.toContain("late quote");
    // Exactly one blockquote survives — the tail's — and it sits entirely after the block.
    expect((last.entities ?? []).filter((e) => e.type === "blockquote")).toHaveLength(1);
    const tailQuote = mustEntity(last, "blockquote");
    expect(tailQuote.offset).toBeGreaterThanOrEqual(blockEnd);
    expect(last.text.slice(tailQuote.offset, tailQuote.offset + tailQuote.length)).toContain(
      "late quote",
    );
  });

  it("carries the baked tool-summary markers nested inside the block, not live activity labels (R2/R5)", async () => {
    const api = fakeApi();
    const renderer = make(api, true, 1);
    await renderer.appendTool("read", { path: "/a.ts" });
    await renderer.appendText("first\n\n");
    await renderer.appendTool("read", { path: "/b.ts" });
    await renderer.appendText("final answer");
    await renderer.finalize();

    const last = api.calls.at(-1);
    const block = mustEntity(last, "expandable_blockquote");
    // Baked markers render as italic spans with inline code; both nest inside the block.
    const innerItalics = (last.entities ?? []).filter((e) => e.type === "italic");
    expect(innerItalics.length).toBeGreaterThan(0);
    for (const e of innerItalics) {
      expect(e.offset).toBeGreaterThanOrEqual(block.offset);
      expect(e.offset + e.length).toBeLessThanOrEqual(block.offset + block.length);
    }
    const code = mustEntity(last, "code");
    expect(code.offset).toBeGreaterThanOrEqual(block.offset);
    expect(code.offset + code.length).toBeLessThanOrEqual(block.offset + block.length);
    // The live activity phrasing ("Reading /b.ts") is not present — only the baked summary.
    expect(last.text).not.toContain("Reading /b.ts");
  });

  it("keeps the last preface + trailing tool expanded, folding earlier units (R4/R10)", async () => {
    const api = fakeApi();
    const renderer = make(api, true, 1);
    await renderer.appendTool("read", { path: "/a.ts" });
    await renderer.appendText("first\n\n"); // boundary 1
    await renderer.appendTool("read", { path: "/b.ts" });
    await renderer.appendText("second\n\n"); // boundary 2 ⇒ active
    await renderer.appendTool("read", { path: "/c.ts" }); // trailing tool — no following text
    await renderer.finalize(); // bakes c's summary into the LAST unit (expanded), not the block

    const last = api.calls.at(-1);
    const block = mustEntity(last, "expandable_blockquote");
    const blockText = last.text.slice(block.offset, block.offset + block.length);
    const tailText = last.text.slice(block.offset + block.length);
    // Earlier units fold: the "first" preface and the a/b tool summaries sit inside the block.
    expect(blockText).toContain("first");
    expect(blockText).toContain("a.ts");
    expect(blockText).toContain("b.ts");
    // The last unit stays expanded: the "second" preface and the trailing c.ts summary sit after it.
    expect(tailText).toContain("second");
    expect(tailText).toContain("c.ts");
    expect(tailText).not.toContain("first");
    expect(last.text.length).toBeGreaterThan(0);
  });

  it("renders fully expanded while streaming and folds only at finalize (R3)", async () => {
    const api = fakeApi();
    const renderer = make(api, true, 1);
    await renderer.appendTool("read", { path: "/a.ts" });
    await renderer.appendText("first\n\n"); // boundary 1
    await renderer.appendTool("read", { path: "/b.ts" });
    await renderer.appendText("second\n\n"); // boundary 2 ⇒ active
    // A tool is running — collapse is active, yet the live message stays fully expanded (no block):
    // the running tool's preface and its live activity line are both visible.
    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    await renderer.appendTool("grep", { pattern: "needle" });

    const streaming = api.calls.at(-1);
    expect(findEntity(streaming, "expandable_blockquote")).toBeUndefined();
    expect(streaming.text).toContain("second");
    expect(streaming.text).toContain("Searching for 'needle'");

    // The fold lands only at finalize: earlier units collapse, the last unit (preface + tail) expands.
    await renderer.finalize();
    const last = api.calls.at(-1);
    const block = mustEntity(last, "expandable_blockquote");
    const tailText = last.text.slice(block.offset + block.length);
    expect(tailText).toContain("second");
    // Only earlier units fold: "first" is inside the block, not the tail.
    expect(last.text.slice(block.offset, block.offset + block.length)).toContain("first");
  });

  it("folds earlier inline segments at finalize once the threshold is crossed (R2/R3)", async () => {
    const api = fakeApi();
    const renderer = make(api, true, 1);
    await renderer.appendTool("read", { path: "/a.ts" });
    await renderer.appendText("first\n\n"); // boundary 1 — inactive
    expect(api.calls.every((c) => !findEntity(c, "expandable_blockquote"))).toBe(true);

    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    await renderer.appendTool("read", { path: "/b.ts" });
    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    await renderer.appendText("second\n\n"); // boundary 2 ⇒ crossing; held until finalize
    // Collapse is deferred — nothing folds while streaming, even after the threshold is crossed.
    expect(api.calls.every((c) => !findEntity(c, "expandable_blockquote"))).toBe(true);
    // The previously-inline "first" segment folds into the block only when finalize renders it.
    await renderer.finalize();
    const crossed = api.calls.at(-1);
    const block = mustEntity(crossed, "expandable_blockquote");
    expect(crossed.text.slice(block.offset, block.offset + block.length)).toContain("first");
  });

  it("anchors the decision header above the collapsed block, never inside it (R11)", async () => {
    const api = fakeApi();
    const renderer = make(api, true, 1);
    renderer.setHeader({ label: "📌 Checkpoint set", note: "parked", rollbackable: true });
    await renderer.appendTool("read", { path: "/a.ts" });
    await renderer.appendText("first\n\n");
    await renderer.appendTool("read", { path: "/b.ts" });
    await renderer.appendText("second\n\n"); // boundary 2 ⇒ active
    await renderer.appendTool("read", { path: "/c.ts" });
    await renderer.appendText("final answer");
    await renderer.finalize();

    const last = api.calls.at(-1);
    const block = mustEntity(last, "expandable_blockquote");
    // The header is a separate italic payload prepended ABOVE the block (the first italic span).
    const header = mustEntity(last, "italic");
    expect(header.offset).toBeLessThanOrEqual(block.offset);
    expect(header.offset + header.length).toBeLessThanOrEqual(block.offset);
    // ...and the header text sits outside the block.
    expect(last.text.slice(block.offset, block.offset + block.length)).not.toContain("Checkpoint");
  });

  it("renders no expandable_blockquote when collapseIntensiveWork is disabled, regardless of count (R7)", async () => {
    const api = fakeApi();
    const renderer = make(api, false, 1); // disabled
    for (let i = 0; i < 5; i += 1) {
      await renderer.appendTool("read", { path: `/f${i}.ts` });
      await renderer.appendText(`seg${i}\n\n`);
    }
    await renderer.finalize();
    expect(api.calls.every((c) => !findEntity(c, "expandable_blockquote"))).toBe(true);
  });

  it("collapses only once the 5th boundary forms at the default threshold (R6/R8)", async () => {
    // 4 boundaries ⇒ no collapse.
    const a = fakeApi();
    const r4 = make(a);
    for (let i = 0; i < 4; i += 1) {
      vi.advanceTimersByTime(EDIT_THROTTLE_MS);
      await r4.appendTool("read", { path: `/f${i}.ts` });
      await r4.appendText(`seg${i}\n\n`);
    }
    await r4.finalize();
    expect(a.calls.every((c) => !findEntity(c, "expandable_blockquote"))).toBe(true);

    // 5 boundaries ⇒ collapse.
    const b = fakeApi();
    const r5 = make(b);
    for (let i = 0; i < 5; i += 1) {
      vi.advanceTimersByTime(EDIT_THROTTLE_MS);
      await r5.appendTool("read", { path: `/g${i}.ts` });
      await r5.appendText(`seg${i}\n\n`);
    }
    await r5.finalize();
    expect(b.calls.some((c) => findEntity(c, "expandable_blockquote") != null)).toBe(true);
  });

  it("renders a below-threshold turn byte-identically to the non-collapse path (R8)", async () => {
    const api = fakeApi();
    const renderer = make(api); // default threshold 4
    await renderer.appendTool("read", { path: "/a.ts" });
    await renderer.appendText("the answer\n\n");
    await renderer.finalize();
    const last = api.calls.at(-1);
    expect(last.text).toBe(rendered("_🔧 Reading `a.ts`_\n\nthe answer"));
    expect(findEntity(last, "expandable_blockquote")).toBeUndefined();
  });

  it("renders a status transient fully expanded while streaming, with no block (R11)", async () => {
    const api = fakeApi();
    const renderer = make(api, true, 1);
    await renderer.appendTool("read", { path: "/a.ts" });
    await renderer.appendText("first\n\n");
    await renderer.appendTool("read", { path: "/b.ts" });
    await renderer.appendText("second\n\n"); // boundary 2 ⇒ active
    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    await renderer.showTransient("Compacting…");
    const last = api.calls.at(-1);
    // Collapse is deferred to finalize, so the live message stays fully expanded — no block —
    // and the transient renders inline beneath the body.
    expect(findEntity(last, "expandable_blockquote")).toBeUndefined();
    expect(last.text).toContain("Compacting…");
  });

  it("delivers plain inline text with no block on the broken-render fallback (R11)", async () => {
    const api = fakeApi();
    api.editMessageText.mockRejectedValue(new Error("400: message can't be edited"));
    const renderer = make(api, true, 1);
    await renderer.appendTool("read", { path: "/a.ts" });
    await renderer.appendText("first\n\n");
    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    await renderer.appendTool("read", { path: "/b.ts" });
    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    await renderer.appendText("second\n\n"); // would be active, but the edit failure breaks the renderer
    await renderer.finalize(); // finalizeBroken → sendChunked (plain text, no entities)
    expect(api.calls.every((c) => !findEntity(c, "expandable_blockquote"))).toBe(true);
  });

  it("renders every overflow-committed chunk inline; collapse is finalize-only and the tail resets (R9)", async () => {
    const api = fakeApi();
    const renderer = make(api, true, 1);
    await renderer.appendTool("read", { path: "/a.ts" });
    await renderer.appendText("seed\n\n"); // boundary 1
    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    await renderer.appendTool("read", { path: "/b.ts" });
    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    // boundary 2 ⇒ active; a single huge append overflows into ≥2 committed chunks at once while
    // collapse is active. Collapse is finalize-only, so every committed chunk renders inline —
    // none carries its own block (the bug was each chunk carrying its own collapsed block).
    await renderer.appendText(`${"z".repeat(TELEGRAM_MAX_MESSAGE_LENGTH * 2 + 50)}\n\n`);

    expect(api.calls.every((c) => !findEntity(c, "expandable_blockquote"))).toBe(true);
    // After the reset the streaming tail is evaluated independently from zero.
    expect(renderer.collapseActive()).toBe(false);
  });

  it("exposes the composed payload's text as the convert of the buffer (structural sanity)", async () => {
    // Guards against offset drift: the block entity exactly covers the intermediate converted text,
    // and every nested entity points at the right substring of the payload text.
    const api = fakeApi();
    const renderer = make(api, true, 1);
    await renderer.appendTool("read", { path: "/a.ts" });
    await renderer.appendText("first\n\n");
    await renderer.appendTool("read", { path: "/b.ts" });
    await renderer.appendText("final answer");
    await renderer.finalize();

    const last = api.calls.at(-1);
    const payload = payloadOf(last);
    for (const e of payload.entities) {
      expect(e.offset).toBeGreaterThanOrEqual(0);
      expect(e.offset + e.length).toBeLessThanOrEqual(payload.text.length);
    }
  });

  it("keeps the whole streaming text segment expanded until a tool resumes, not paragraph-by-paragraph (R1)", async () => {
    const api = fakeApi();
    const renderer = make(api, true, 1); // 2 boundaries ⇒ active
    await renderer.appendTool("read", { path: "/a.ts" });
    await renderer.appendText("first\n\n"); // boundary 1
    await renderer.appendTool("read", { path: "/b.ts" });
    await renderer.appendText("second\n\n"); // boundary 2 ⇒ active; split moves to "second"
    // Stream two more paragraphs of the SAME text segment (no tool between them).
    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    await renderer.appendText("third\n\n");
    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    await renderer.appendText("fourth\n\n");
    // The segment is held throughout; finalize reveals the collapse payload.
    await renderer.finalize();

    const last = api.calls.at(-1);
    const block = mustEntity(last, "expandable_blockquote");
    const blockText = last.text.slice(block.offset, block.offset + block.length);
    const tailText = last.text.slice(block.offset + block.length);
    // The whole final segment ("second" onward) stays expanded — not folded paragraph-by-paragraph.
    expect(tailText).toContain("second");
    expect(tailText).toContain("third");
    expect(tailText).toContain("fourth");
    // ...contiguously, in order, after the block (nothing in this segment is folded into it).
    const secondIdx = tailText.indexOf("second");
    expect(tailText.indexOf("third")).toBeGreaterThan(secondIdx);
    expect(tailText.indexOf("fourth")).toBeGreaterThan(tailText.indexOf("third"));
    expect(blockText).not.toContain("second");
    expect(blockText).not.toContain("third");
    expect(blockText).not.toContain("fourth");
    // Only content before the last tool marker folds.
    expect(blockText).toContain("first");
  });

  it("folds a unit only at the next tool-group → new-text transition (R2)", async () => {
    const api = fakeApi();
    const renderer = make(api, true, 1);
    await renderer.appendTool("read", { path: "/a.ts" });
    await renderer.appendText("first\n\n"); // boundary 1
    await renderer.appendTool("read", { path: "/b.ts" });
    await renderer.appendText("second\n\n"); // boundary 2 ⇒ active; "first"+/a fold, "second" is the tail
    // A new tool group runs, then text resumes ⇒ the "second" unit folds, the new text is the tail.
    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    await renderer.appendTool("read", { path: "/c.ts" });
    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    await renderer.appendText("third\n\n"); // boundary 3 ⇒ "second"+/b fold

    // "third" streams held; finalize renders the final fold ("second"+/b fold, "third" is the tail).
    await renderer.finalize();

    const last = api.calls.at(-1);
    const block = mustEntity(last, "expandable_blockquote");
    const blockText = last.text.slice(block.offset, block.offset + block.length);
    const tailText = last.text.slice(block.offset + block.length);
    // The prior units ("first"+/a, "second"+/b) folded; the new unit "third" is the expanded tail.
    expect(blockText).toContain("first");
    expect(blockText).toContain("second");
    expect(tailText).toContain("third");
    expect(tailText).not.toContain("first");
    expect(tailText).not.toContain("second");
  });

  it("keeps a multi-paragraph final answer fully expanded at finalize (R4)", async () => {
    const api = fakeApi();
    const renderer = make(api, true, 1);
    await renderer.appendTool("read", { path: "/a.ts" });
    await renderer.appendText("first\n\n"); // boundary 1
    await renderer.appendTool("read", { path: "/b.ts" });
    await renderer.appendText("answer p1\n\nanswer p2\n\n"); // boundary 2 ⇒ active; multi-paragraph answer
    await renderer.finalize();

    const last = api.calls.at(-1);
    const block = mustEntity(last, "expandable_blockquote");
    const blockText = last.text.slice(block.offset, block.offset + block.length);
    const tailText = last.text.slice(block.offset + block.length);
    // The whole multi-paragraph final answer stays expanded; only prior units fold.
    expect(tailText).toContain("answer p1");
    expect(tailText).toContain("answer p2");
    expect(blockText).toContain("first");
    expect(tailText).not.toContain("first");
  });

  it("folds pre-overflow tail content once collapse re-activates after an overflow (R6/AC6b)", async () => {
    const api = fakeApi();
    const renderer = make(api, true, 1);
    await renderer.appendTool("read", { path: "/a.ts" });
    await renderer.appendText("seed\n\n"); // boundary 1
    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    await renderer.appendTool("read", { path: "/b.ts" });
    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    // Overflow: commits the intensive chunk inline (collapse is finalize-only); detection resets on the kept tail.
    await renderer.appendText(`${"x".repeat(TELEGRAM_MAX_MESSAGE_LENGTH + 10)}\n\n`);
    expect(renderer.collapseActive()).toBe(false);

    // Two new boundaries on the tail re-activate collapse. The first tail unit must fold into the new
    // block once the second forms — verifying the overflow reset left the split valid from zero.
    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    await renderer.appendTool("read", { path: "/c.ts" });
    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    await renderer.appendText("tail one\n\n"); // boundary 1 on the tail (1 > 1 ⇒ inactive)
    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    await renderer.appendTool("read", { path: "/d.ts" });
    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    await renderer.appendText("tail two\n\n"); // boundary 2 on the tail ⇒ re-activate
    expect(renderer.collapseActive()).toBe(true);

    // "tail two" streams held; finalize renders the re-activated fold ("tail one" folds, "tail two" is the tail).
    await renderer.finalize();

    const last = api.calls.at(-1);
    const block = mustEntity(last, "expandable_blockquote");
    const blockText = last.text.slice(block.offset, block.offset + block.length);
    const tailText = last.text.slice(block.offset + block.length);
    // The first tail unit ("tail one") folded into the block; only "tail two" is the expanded tail.
    expect(blockText).toContain("tail one");
    expect(tailText).toContain("tail two");
    expect(tailText).not.toContain("tail one");
  });
});

describe("StreamRenderer text-segment boundaries (issue-502)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts the text after a boundary on a new paragraph", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);

    await renderer.appendText("Before the steer.");
    renderer.markBoundary();
    await renderer.appendText("After it.");

    expect(await renderer.finalize()).toBe(1);
    expect(api.calls.at(-1)).toEqual({
      type: "send",
      text: rendered("Before the steer.\n\nAfter it."),
    });
  });

  it("starts every later text on a new paragraph when several boundaries follow", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);

    // Several steered messages consumed one after the other inside a single exchange.
    await renderer.appendText("First reply.");
    renderer.markBoundary();
    await renderer.appendText("Second reply.");
    renderer.markBoundary();
    await renderer.appendText("Third reply.");

    await renderer.finalize();
    expect(api.calls.at(-1)?.text).toBe(rendered("First reply.\n\nSecond reply.\n\nThird reply."));
  });

  it("adds nothing when no text precedes the boundary", async () => {
    const markedApi = fakeApi();
    const marked = new StreamRenderer(markedApi, 42, fakeLog);
    const plainApi = fakeApi();
    const plain = new StreamRenderer(plainApi, 42, fakeLog);

    marked.markBoundary();
    await marked.appendText("Only text.");
    await marked.finalize();
    await plain.appendText("Only text.");
    await plain.finalize();

    expect(markedApi.calls).toEqual(plainApi.calls);
  });

  it("adds nothing when no text follows the boundary", async () => {
    const markedApi = fakeApi();
    const marked = new StreamRenderer(markedApi, 42, fakeLog);
    const plainApi = fakeApi();
    const plain = new StreamRenderer(plainApi, 42, fakeLog);

    // The run ends right after the turn was announced: no separator may be left dangling.
    await marked.appendText("Before the run ended.");
    marked.markBoundary();
    await marked.finalize();
    await plain.appendText("Before the run ended.");
    await plain.finalize();

    expect(markedApi.calls).toEqual(plainApi.calls);
    expect(markedApi.calls.at(-1)).toEqual({ type: "send", text: "Before the run ended." });
  });

  it("leaves a tool-separated segment byte-identical: the baked marker already supplies the break", async () => {
    const markedApi = fakeApi();
    const marked = new StreamRenderer(markedApi, 42, fakeLog);
    const plainApi = fakeApi();
    const plain = new StreamRenderer(plainApi, 42, fakeLog);

    for (const renderer of [marked, plain]) {
      await renderer.appendText("Let me check.");
      await renderer.appendTool("read", { path: "/a/b/notes.md" });
      // pi announces the turn that follows the tool result; only `marked` hears it.
      if (renderer === marked) renderer.markBoundary();
      await renderer.appendText("Found it.");
      await renderer.finalize();
    }

    expect(markedApi.calls).toEqual(plainApi.calls);
    expect(markedApi.calls.at(-1)).toMatchObject({ type: "edit", messageId: 1 });
    expect(payloadOf(markedApi.calls.at(-1)).text).toBe(
      rendered("Let me check.\n\n_🔧 Reading `notes.md`_\n\nFound it."),
    );
  });

  it("makes no call and no visible change when marked under a live tool line", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);

    await renderer.appendText("Before.");
    await renderer.appendTool("read", { path: "/a.ts" });
    expect(payloadOf(api.calls.at(-1)).text).toBe(rendered("Before.\n\n_🔧 Reading /a.ts_"));

    // Marked while the live line shows: nothing is sent or edited — the boundary waits for text.
    // The throttle window is passed asynchronously, so a render the mark itself started would land.
    renderer.markBoundary();
    await vi.advanceTimersByTimeAsync(EDIT_THROTTLE_MS);
    expect(api.calls).toHaveLength(1);

    // The text after it is finalized exactly as it would be without the boundary.
    await renderer.appendText("After.");
    await renderer.finalize();
    expect(api.calls).toHaveLength(2);
    expect(payloadOf(api.calls.at(-1)).text).toBe(
      rendered("Before.\n\n_🔧 Reading `a.ts`_\n\nAfter."),
    );
  });

  it("does not count a boundary as a tool→text boundary, so boundaries alone never collapse", async () => {
    const api = fakeApi();
    // Threshold 1: two tool→text boundaries would activate the collapse — six plain ones must not.
    const renderer = new StreamRenderer(api, 42, fakeLog, null, false, true, 1);

    for (const reply of ["One.", "Two.", "Three.", "Four.", "Five.", "Six."]) {
      await renderer.appendText(reply);
      renderer.markBoundary();
    }
    await renderer.appendText("Seven.");

    expect(renderer.collapseActive()).toBe(false);
    await renderer.finalize();
    expect(findEntity(api.calls.at(-1), "expandable_blockquote")).toBeUndefined();
    expect(payloadOf(api.calls.at(-1)).text).toBe(
      rendered("One.\n\nTwo.\n\nThree.\n\nFour.\n\nFive.\n\nSix.\n\nSeven."),
    );
  });

  it("keeps both texts expanded when a boundary falls inside the final text of a collapsing message", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog, null, false, true, 1); // 2 boundaries ⇒ active

    await renderer.appendTool("read", { path: "/a.ts" });
    await renderer.appendText("first\n\n"); // boundary 1
    await renderer.appendTool("read", { path: "/b.ts" });
    await renderer.appendText("final answer\n\n"); // boundary 2 ⇒ active; the tail starts here
    // A steered message is consumed inside the final text: no tool, so no new unit.
    renderer.markBoundary();
    await renderer.appendText("steered answer");
    await renderer.finalize();

    const last = payloadOf(api.calls.at(-1));
    const block = mustEntity(api.calls.at(-1), "expandable_blockquote");
    const blockText = last.text.slice(block.offset, block.offset + block.length);
    const tailText = last.text.slice(block.offset + block.length);
    // The split still follows the tool-group → text transition: both texts stay in the expanded tail.
    expect(blockText).toContain("first");
    expect(tailText).toContain("final answer");
    expect(tailText).toContain("steered answer");
    expect(blockText).not.toContain("steered answer");
  });

  it("keeps the decision header above both texts", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);
    renderer.setHeader({ label: "📌 Checkpoint set", note: "parked", rollbackable: true });

    await renderer.appendText("Before.");
    renderer.markBoundary();
    vi.advanceTimersByTime(EDIT_THROTTLE_MS);
    await renderer.appendText("After.");

    await renderer.finalize();
    expect(payloadOf(api.calls.at(-1)).text).toBe(
      rendered("_📌 Checkpoint set — parked_\n\nBefore.\n\nAfter."),
    );
  });
});

describe("StreamRenderer retried turn (issue-502)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("replaces the failed attempt's text with the retried turn", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);

    // The failed attempt streams in pieces, pi announces the retry, and the next turn regenerates
    // the answer: every piece of the failed attempt goes, not only the last.
    await renderer.appendText("Partial ");
    await renderer.appendText("answer th");
    await renderer.showTransient("Provider hiccup — retrying…");
    renderer.markBoundary({ retry: true });
    await renderer.appendText("Complete ");
    await renderer.appendText("answer.");

    await renderer.finalize();
    expect(api.calls).toHaveLength(2);
    expect(payloadOf(api.calls.at(-1)).text).toBe("Complete answer.");
  });

  it("keeps an earlier tool-separated segment and drops only the failed attempt's text", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);

    await renderer.appendText("Let me check.");
    await renderer.appendTool("read", { path: "/a.ts" });
    // The next turn's text fails mid-stream (its first words baked the marker) and is regenerated.
    await renderer.appendText("Partial an");
    await renderer.showTransient("Provider hiccup — retrying…");
    renderer.markBoundary({ retry: true });
    await renderer.appendText("Complete answer.");

    await renderer.finalize();
    expect(payloadOf(api.calls.at(-1)).text).toBe(
      rendered("Let me check.\n\n_🔧 Reading `a.ts`_\n\nComplete answer."),
    );
  });

  it("keeps an earlier text separated by a plain boundary and drops only the failed attempt's text", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);

    await renderer.appendText("First reply.");
    renderer.markBoundary();
    await renderer.appendText("Partial an");
    renderer.markBoundary({ retry: true });
    await renderer.appendText("Complete answer.");

    await renderer.finalize();
    expect(payloadOf(api.calls.at(-1)).text).toBe(rendered("First reply.\n\nComplete answer."));
  });

  it("drops nothing when the exchange's first turn fails before streaming text", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);

    // The request failed before any text: there is nothing of the failed turn to replace.
    await renderer.showTransient("Provider hiccup — retrying…");
    renderer.markBoundary({ retry: true });
    await renderer.appendText("Answer.");

    await renderer.finalize();
    expect(api.calls).toHaveLength(2);
    expect(api.calls.at(-1)).toMatchObject({ type: "edit", messageId: 1, text: "Answer." });
  });

  it("keeps an earlier answer when the turn a steer opened fails before streaming text", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);

    // A steered message is answered by a request that dies before its first delta, and pi retries
    // it. The text still open is the earlier turn's answer, not the failed turn's.
    await renderer.appendText("First answer.");
    renderer.markBoundary();
    await renderer.showTransient("Provider hiccup — retrying…");
    renderer.markBoundary({ retry: true });
    await renderer.appendText("Retry answer.");

    await renderer.finalize();
    expect(payloadOf(api.calls.at(-1)).text).toBe(rendered("First answer.\n\nRetry answer."));
  });

  it("drops nothing when a tool call is still pending at the retry boundary", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);

    // The turn before the failed one ended on a tool call, and the failed turn's request died before
    // it streamed anything: the earlier turn's text and tool are kept when the replacement starts.
    await renderer.appendText("Earlier turn.");
    await renderer.appendTool("read", { path: "/a.ts" });
    renderer.markBoundary({ retry: true });
    await renderer.appendText("Complete answer.");

    await renderer.finalize();
    expect(payloadOf(api.calls.at(-1)).text).toBe(
      rendered("Earlier turn.\n\n_🔧 Reading `a.ts`_\n\nComplete answer."),
    );
  });

  it("never drops text on a plain boundary", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);

    await renderer.appendText("Keep this.");
    renderer.markBoundary();
    await renderer.appendText("And this.");

    await renderer.finalize();
    expect(payloadOf(api.calls.at(-1)).text).toBe(rendered("Keep this.\n\nAnd this."));
  });

  it("drops the failed attempt's text before the tool line of a retried turn that opens with a tool call", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);

    await renderer.appendText("Partial an");
    renderer.markBoundary({ retry: true });
    await renderer.appendTool("read", { path: "/a.ts" });

    // The live line replaced the failed text: the tool shows above nothing from the discarded turn.
    expect(api.calls).toHaveLength(1);
    expect(payloadOf(api.calls.at(-1)).text).toBe(rendered("_🔧 Reading /a.ts_"));

    await renderer.appendText("Complete answer.");
    await renderer.finalize();
    expect(payloadOf(api.calls.at(-1)).text).toBe(
      rendered("_🔧 Reading `a.ts`_\n\nComplete answer."),
    );
  });

  it("drops only the uncommitted tail when the failed attempt's text overflowed into a message", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);

    await renderer.appendText("Kept.");
    renderer.markBoundary();
    // The next turn's text overflows the edit limit: the kept text goes out as one final message and
    // the head of this text as another; only its tail is still streaming when the turn fails.
    await renderer.appendText("x".repeat(TELEGRAM_MAX_MESSAGE_LENGTH + 100));
    expect(api.calls.map((call) => call.type)).toEqual(["send", "send"]);
    expect(payloadOf(api.calls[0]).text).toBe("Kept.");

    await renderer.showTransient("Provider hiccup — retrying…");
    renderer.markBoundary({ retry: true });
    await renderer.appendText("Complete answer.");

    await renderer.finalize();
    // The two committed messages stand; the tail message ends holding the retried text alone.
    expect(api.calls.map((call) => call.type)).toEqual(["send", "send", "send", "edit"]);
    expect(api.calls.at(-1)).toMatchObject({ messageId: 3, text: "Complete answer." });
  });

  it("keeps only the last attempt's text when retries chain", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);

    await renderer.appendText("First try");
    await renderer.showTransient("Provider hiccup — retrying…");
    renderer.markBoundary({ retry: true });
    await renderer.appendText("Second try");
    renderer.markBoundary({ retry: true });
    await renderer.appendText("Third try");

    await renderer.finalize();
    expect(payloadOf(api.calls.at(-1)).text).toBe("Third try");
  });

  it("keeps a pending retry when a plain boundary follows before any output", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);

    // The replacement turn produced neither text nor a tool call before a further turn opened: the
    // failed turn's text is still superseded.
    await renderer.appendText("Partial an");
    renderer.markBoundary({ retry: true });
    renderer.markBoundary();
    await renderer.appendText("Complete answer.");

    await renderer.finalize();
    expect(payloadOf(api.calls.at(-1)).text).toBe("Complete answer.");
  });

  it("keeps the retried answer when a further turn follows it", async () => {
    const api = fakeApi();
    const renderer = new StreamRenderer(api, 42, fakeLog);

    // The retry replaced its turn's text. A steered message consumed after it opens a plain boundary,
    // which has nothing left to drop.
    await renderer.appendText("Partial an");
    renderer.markBoundary({ retry: true });
    await renderer.appendText("Complete answer.");
    renderer.markBoundary();
    await renderer.appendText("And more.");

    await renderer.finalize();
    expect(payloadOf(api.calls.at(-1)).text).toBe(rendered("Complete answer.\n\nAnd more."));
  });
});
