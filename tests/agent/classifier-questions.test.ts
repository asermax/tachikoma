import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";

import {
  CLASSIFIER_CONVERSATION_CHARS,
  CLASSIFIER_MESSAGE_CHARS,
  choiceTable,
  renderConversation,
} from "../../src/agent/classifier-questions.ts";

/** A message entry on the session tree. `message` is what pi stores: its role and content. */
const entry = (id: string, parentId: string | null, message: Record<string, unknown>) =>
  ({
    type: "message",
    id,
    parentId,
    timestamp: "2026-12-10T00:00:00Z",
    message,
  }) as unknown as SessionEntry;

const text = (role: "user" | "assistant", value: string) => ({
  role,
  content: [{ type: "text", text: value }],
});

describe("renderConversation", () => {
  // root ─ e2 ─ e3 (the leaf)
  //   └─ b1            a sibling branch the leaf's path leaves out
  const entries = [
    entry("e1", null, text("user", "first")),
    entry("e2", "e1", text("assistant", "second")),
    entry("e3", "e2", text("user", "third")),
    entry("b1", "e1", text("assistant", "off the leaf's path")),
  ];

  it("renders the last N messages of the leaf's projection", () => {
    expect(renderConversation(entries, "e3", 2)).toBe("[Assistant]: second\n\n[User]: third");
    expect(renderConversation(entries, "e3", 1)).toBe("[User]: third");

    // More than the branch holds: everything on the leaf's path, nothing from the sibling.
    expect(renderConversation(entries, "e3", 16)).toBe(
      "[User]: first\n\n[Assistant]: second\n\n[User]: third",
    );

    // The projection follows the leaf it is given.
    expect(renderConversation(entries, "b1", 16)).toBe(
      "[User]: first\n\n[Assistant]: off the leaf's path",
    );

    // No messages asked for, none rendered (not `slice(-0)`, which would keep them all).
    expect(renderConversation(entries, "e3", 0)).toBe("");
  });

  it("cuts a message's text at 4,000 characters", () => {
    const long = [
      entry("u1", null, text("user", "a".repeat(5_000))),
      entry("a1", "u1", text("assistant", "b".repeat(5_000))),
      // A user message may carry its text as a plain string.
      entry("u2", "a1", { role: "user", content: "c".repeat(5_000) }),
    ];

    expect(renderConversation(long, "u2", 3)).toBe(
      `[User]: ${"a".repeat(4_000)}\n\n[Assistant]: ${"b".repeat(4_000)}\n\n[User]: ${"c".repeat(4_000)}`,
    );
    expect(CLASSIFIER_MESSAGE_CHARS).toBe(4_000);
  });

  it("keeps the last 48,000 characters of a long rendering", () => {
    // Sixteen messages of 4,500 letters each: 4,000 survive the per-message cut, so the rendering
    // is 16 x 4,008 characters plus 15 separators (64,158), and the bound has to cut into it.
    const letters = "ABCDEFGHIJKLMNOP";
    const long = [...letters].map((letter, index) =>
      entry(`u${index}`, index === 0 ? null : `u${index - 1}`, text("user", letter.repeat(4_500))),
    );

    const rendered = renderConversation(long, "u15", 16);

    expect(CLASSIFIER_CONVERSATION_CHARS).toBe(48_000);
    expect(rendered).toHaveLength(48_000);
    // The newest message is whole at the end; the oldest four are gone.
    expect(rendered.endsWith(`[User]: ${"P".repeat(4_000)}`)).toBe(true);
    expect(rendered).not.toContain("A".repeat(4_000));
    expect(rendered).not.toContain("D".repeat(4_000));
    expect(rendered).toContain("F".repeat(4_000));
  });

  it("renders nothing for an empty branch", () => {
    expect(renderConversation([], "leaf", 16)).toBe("");
    // A null leaf is no path at all.
    expect(renderConversation([], null, 16)).toBe("");
    // A branch whose only message carries no text.
    expect(renderConversation([entry("u1", null, { role: "user", content: [] })], "u1", 16)).toBe(
      "",
    );
  });

  it("renders tool calls and tool results beside the text", () => {
    const branch = [
      entry("u1", null, text("user", "read a.txt")),
      entry("a1", "u1", {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "the user wants the file" },
          { type: "text", text: "Reading it" },
          { type: "toolCall", id: "call-1", name: "read", arguments: { path: "a.txt" } },
        ],
      }),
      entry("t1", "a1", {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "read",
        content: [{ type: "text", text: "contents of a.txt" }],
      }),
      entry("a2", "t1", text("assistant", "It says hello")),
    ];

    // pi's rendering: labelled by role, thinking left out, tool calls and their results kept.
    expect(renderConversation(branch, "a2", 16)).toBe(
      [
        "[User]: read a.txt",
        "[Assistant]: Reading it",
        '[Assistant tool calls]: read(path="a.txt")',
        "[Tool result]: contents of a.txt",
        "[Assistant]: It says hello",
      ].join("\n\n"),
    );
  });

  it("keeps a surrogate pair whole at either cut", () => {
    const emoji = "\u{1F600}";

    // 3,999 letters, then a two-code-unit emoji: the 4,000 cut lands inside the pair.
    const head = renderConversation(
      [entry("u1", null, text("user", `${"a".repeat(3_999)}${emoji}`))],
      "u1",
      16,
    );
    expect(head).toBe(`[User]: ${"a".repeat(3_999)}`);

    // A rendering of 48,009 characters whose first line starts with the emoji right after the
    // 8-character label: the 48,000 cut lands on the emoji's second code unit.
    const tail = renderConversation(
      [
        entry("u1", null, text("user", `${emoji}${"a".repeat(3_998)}`)),
        ...Array.from({ length: 10 }, (_, index) =>
          entry(`u${index + 2}`, `u${index + 1}`, text("user", "b".repeat(4_000))),
        ),
        entry("u12", "u11", text("user", "c".repeat(3_891))),
      ],
      "u12",
      16,
    );

    expect(tail).toHaveLength(47_999);
    expect(tail.startsWith("a")).toBe(true);
    expect(tail.endsWith(`[User]: ${"c".repeat(3_891)}`)).toBe(true);
    expect(head.isWellFormed()).toBe(true);
    expect(tail.isWellFormed()).toBe(true);
  });
});

describe("choiceTable", () => {
  const NONE =
    "No skill is clearly relevant to the latest message; the assistant can answer without loading a skill's instructions";
  const skills = [
    { name: "git-commit", description: "Commit and push the workspace" },
    { name: "deploy", description: "Ship the current project" },
  ];

  it("offers the none option first, then each named option", () => {
    const table = choiceTable("none", NONE, skills);

    expect(table.noneKey).toBe("none");
    expect(Object.keys(table.criteria)).toEqual(["none", "git-commit", "deploy"]);
    expect(table.criteria).toEqual({
      none: NONE,
      "git-commit": "Commit and push the workspace",
      deploy: "Ship the current project",
    });
  });

  it("moves the none key out of the way of a colliding name", () => {
    const table = choiceTable("none", NONE, [
      { name: "none", description: "A skill named none" },
      { name: "_none", description: "A skill named _none" },
      { name: "deploy", description: "Ship the current project" },
    ]);

    expect(table.noneKey).toBe("__none");
    expect(Object.keys(table.criteria)).toEqual(["__none", "none", "_none", "deploy"]);
    expect(table.criteria.__none).toBe(NONE);
    // Each colliding name is still the key of its own option.
    expect(table.pick("none")).toBe("none");
    expect(table.pick("_none")).toBe("_none");
    expect(table.pick("__none")).toBeNull();
  });

  it("maps a returned key to its option, and gives null for the none option or an unknown key", () => {
    const table = choiceTable("none", NONE, skills);

    expect(table.pick("git-commit")).toBe("git-commit");
    expect(table.pick("deploy")).toBe("deploy");
    expect(table.pick("none")).toBeNull();
    expect(table.pick("git")).toBeNull();
    expect(table.pick("")).toBeNull();
  });
});
