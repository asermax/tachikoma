import { describe, expect, it } from "vitest";

import { cutHead, cutTail, sanitizeText } from "../../src/agent/sanitize.ts";

describe("sanitizeText", () => {
  it("leaves plain text untouched", () => {
    expect(sanitizeText("hello world")).toBe("hello world");
  });

  it("preserves valid surrogate pairs (astral characters)", () => {
    const emoji = "🤖✨";
    expect(sanitizeText(`pi ${emoji} done`)).toBe(`pi ${emoji} done`);
  });

  it("strips a lone high surrogate", () => {
    expect(sanitizeText("ab\uD800cd")).toBe("abcd");
  });

  it("strips a lone low surrogate", () => {
    expect(sanitizeText("ab\uDC00cd")).toBe("abcd");
  });

  it("strips lone surrogates while keeping adjacent valid pairs", () => {
    expect(sanitizeText("\uD800🤖\uDFFF")).toBe("🤖");
  });

  it("produces output that re-encodes as UTF-8 without throwing", () => {
    const sanitized = sanitizeText("payload \uD834 tail");
    expect(() => Buffer.from(sanitized, "utf-8")).not.toThrow();
    expect(sanitized).toBe("payload  tail");
  });
});

describe("cutHead and cutTail", () => {
  it("keep a surrogate pair whole at the cut", () => {
    expect(cutHead("ab🤖cd", 3)).toBe("ab");
    expect(cutTail("ab🤖cd", 3)).toBe("cd");
  });

  it("leave a lone surrogate at the cut out, as a pair's half", () => {
    expect(cutHead("ab\uD83Dcd", 3)).toBe("ab");
    expect(cutTail("ab\uDC00cd", 3)).toBe("cd");
  });

  it("leave a lone surrogate at the end out when nothing is cut", () => {
    expect(cutHead("ab\uD83D", 10)).toBe("ab");
    expect(cutTail("\uDC00ab", 10)).toBe("ab");
  });

  it("return the whole text when it fits, and nothing for a bound of zero", () => {
    expect(cutHead("ab🤖cd", 10)).toBe("ab🤖cd");
    expect(cutTail("ab🤖cd", 10)).toBe("ab🤖cd");
    expect(cutHead("ab🤖cd", 0)).toBe("");
    expect(cutTail("ab🤖cd", 0)).toBe("");
  });
});
