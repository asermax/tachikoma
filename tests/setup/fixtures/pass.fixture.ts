import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { proposalTmpDir } from "../../../src/extensions/skill-evolution/propose.ts";
import { TEST_TMP_ROOT_ENV } from "../temp-dir-global.ts";
import { FIXTURE_MARKER_ENV } from "./marker-helper.ts";

describe("pass fixture", () => {
  it("creates temp dirs via tachi-*, output-test-*, and proposalTmpDir with no manual cleanup", async () => {
    const tachiDir = await mkdtemp(join(tmpdir(), "tachi-pass-"));
    const outputDir = await mkdtemp(join(tmpdir(), "output-test-"));
    const proposalDir = proposalTmpDir(tachiDir);

    await writeFile(join(tachiDir, "a.txt"), "a\n", "utf8");
    await writeFile(join(outputDir, "b.txt"), "b\n", "utf8");
    await mkdir(proposalDir, { recursive: true });
    await writeFile(join(proposalDir, "c.txt"), "c\n", "utf8");

    const markerPath = process.env[FIXTURE_MARKER_ENV];
    if (markerPath) {
      await writeFile(
        markerPath,
        JSON.stringify({
          runRoot: process.env[TEST_TMP_ROOT_ENV],
          fileTmpDir: tmpdir(),
          created: [tachiDir, outputDir, proposalDir],
        }),
        "utf8",
      );
    }

    expect(tachiDir).toContain(tmpdir());
    expect(outputDir).toContain(tmpdir());
    expect(proposalDir).toContain(tmpdir());
  });
});
