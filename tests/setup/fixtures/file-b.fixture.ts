import { describe, it } from "vitest";

import { recordFileRun } from "./marker-helper.ts";

describe("file-b fixture", () => {
  it("records its isolated tmpdir and any prior file dir still present", () => {
    recordFileRun("file-b");
  });
});
