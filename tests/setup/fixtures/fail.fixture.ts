import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

describe("failing test under un-restored fake timers", () => {
  it("fails after creating a temp dir without restoring real timers", () => {
    vi.useFakeTimers();
    const dir = mkdtempSync(join(tmpdir(), "tachi-fail-"));
    writeFileSync(join(dir, "fail.txt"), "boom\n", "utf8");
    expect(1).toBe(2);
  });
});

describe("throwing beforeAll hook", () => {
  beforeAll(() => {
    const dir = mkdtempSync(join(tmpdir(), "tachi-beforeall-"));
    writeFileSync(join(dir, "beforeall.txt"), "boom\n", "utf8");
    throw new Error("beforeAll boom");
  });

  it("never executes", () => {
    expect(true).toBe(true);
  });
});
