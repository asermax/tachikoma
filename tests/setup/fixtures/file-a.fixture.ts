import { describe, expect, it } from "vitest";

import { recordFileRun } from "./marker-helper.ts";

describe("file-a fixture", () => {
  it("records its isolated tmpdir and verifies any prior file dir is already gone", () => {
    const record = recordFileRun("file-a");
    expect(record.tmpdir).toBeTruthy();
  });
});
