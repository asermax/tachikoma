import type { Message, TextContent } from "@earendil-works/pi-ai";
import {
  buildSessionContext,
  convertToLlm,
  type SessionEntry,
  serializeConversation,
} from "@earendil-works/pi-coding-agent";

/** A message's text is cut here before rendering — the evaluation's cap for user messages. */
export const CLASSIFIER_MESSAGE_CHARS = 4_000;
/**
 * The rendering keeps at most this many characters: about 12,000 tokens, where pi lists
 * `typesafe/jev-latest` with a 64,000-token context window.
 */
export const CLASSIFIER_CONVERSATION_CHARS = 48_000;

/** True when a cut between `at - 1` and `at` would split a surrogate pair in two. */
const splitsSurrogate = (text: string, at: number): boolean => {
  const before = text.charCodeAt(at - 1);
  const after = text.charCodeAt(at);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
};

/** The first `maxChars` code units of `text`, one short when the cut would split a surrogate pair. */
const cutHead = (text: string, maxChars: number): string =>
  splitsSurrogate(text, maxChars) ? text.slice(0, maxChars - 1) : text.slice(0, maxChars);

/** The last `maxChars` code units of `text`, one short when the cut would split a surrogate pair. */
const cutTail = (text: string, maxChars: number): string => {
  const start = Math.max(0, text.length - maxChars);
  return splitsSurrogate(text, start) ? text.slice(start + 1) : text.slice(start);
};

const isText = (block: { type: string }): block is TextContent => block.type === "text";

/**
 * A copy of `message` that carries `content`. `message` stays generic on purpose: spread over the
 * `Message` union directly, the copy would lose the link between a role and its content type.
 */
const withContent = <M extends Message>(message: M, content: M["content"]): M => ({
  ...message,
  content,
});

/**
 * `content` with its text cut at {@link CLASSIFIER_MESSAGE_CHARS}: a plain string is the text
 * itself, and in an array every other block — an image, thinking, a tool call — stays as it is.
 */
const clipContent = (content: Message["content"]): Message["content"] => {
  if (typeof content === "string") return cutHead(content, CLASSIFIER_MESSAGE_CHARS);

  const blocks: ({ type: string } | TextContent)[] = content;
  const clipped: ({ type: string } | TextContent)[] = blocks.map((block) =>
    isText(block) ? { ...block, text: cutHead(block.text, CLASSIFIER_MESSAGE_CHARS) } : block,
  );
  // Only a text block is replaced, by another text block, so the copy keeps this content's own
  // block types.
  return clipped as Message["content"];
};

const clipMessage = (message: Message): Message =>
  withContent(message, clipContent(message.content));

/**
 * The last `lastN` messages of a branch's leaf-path projection, as text for a classifier entry's
 * state. It is pi's own summarization rendering (`serializeConversation`): each message is labelled
 * with its role, thinking is left out, and a tool result is cut at 2,000 characters. Two bounds keep
 * the text inside the model's request budget: a message's text is cut at
 * {@link CLASSIFIER_MESSAGE_CHARS}, and the rendering keeps only its last
 * {@link CLASSIFIER_CONVERSATION_CHARS} characters.
 */
export const renderConversation = (
  entries: SessionEntry[],
  leafId: string | null,
  lastN: number,
): string => {
  const { messages } = buildSessionContext(entries, leafId);
  const recent = messages.slice(Math.max(0, messages.length - lastN));

  return cutTail(
    serializeConversation(convertToLlm(recent).map(clipMessage)),
    CLASSIFIER_CONVERSATION_CHARS,
  );
};

export interface ChoiceTable {
  /** Option key -> description, the "none" option first. */
  criteria: Record<string, string>;
  noneKey: string;
  /** The name of the option a returned key stands for: null for the "none" option or a key that was not offered. */
  pick(key: string): string | null;
}

/**
 * One choice question's criteria from named options, each keyed by its name, with the question's
 * "none" option first ("no skill", "no match"). The "none" key starts at `noneKey` and gains a `_`
 * prefix while a named option uses it, so the two answers can never be confused.
 */
export const choiceTable = (
  noneKey: string,
  noneDescription: string,
  options: readonly { name: string; description: string }[],
): ChoiceTable => {
  const names = new Set(options.map((option) => option.name));

  let key = noneKey;
  while (names.has(key)) key = `_${key}`;

  return {
    criteria: Object.fromEntries([
      [key, noneDescription],
      ...options.map((option): [string, string] => [option.name, option.description]),
    ]),
    noneKey: key,
    pick: (returned) => (returned === key || !names.has(returned) ? null : returned),
  };
};
