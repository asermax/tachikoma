import { describe, expect, it } from "vitest";

import { recordFileRun } from "./marker-helper.ts";

describe("file-b fixture", () => {
  it("records its isolated tmpdir and verifies any prior file dir is already gone", () => {
    const record = recordFileRun("file-b");
    expect(record.tmpdir).toBeTruthy();
  });
});
