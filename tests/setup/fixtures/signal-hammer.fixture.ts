import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "vitest";

describe("signal hammer fixture", () => {
  it("continuously creates nested directories until interrupted", async () => {
    for (let i = 0; i < 50_000; i++) {
      const dir = join(tmpdir(), "nested", `dir-${i % 20}`);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "data.txt"), "x", "utf8");
      if (i === 5) process.stdout.write("READY_FOR_SIGNAL\n");
    }
  }, 30_000);
});
