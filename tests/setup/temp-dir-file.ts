import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

import { redirectEnv, TEMP_ENV_KEYS, TEST_TMP_ROOT_ENV } from "./temp-dir-global.ts";

const runRoot = process.env[TEST_TMP_ROOT_ENV] ?? tmpdir();

// Tagging with `process.pid` lets `temp-dir-global.ts` identify active forked workers when the
// main process exits (under `--pool=threads`, `process.pid` equals the main PID and is skipped).
const fileRoot = mkdtempSync(join(runRoot, `file-${process.pid}-`));
const restoreEnv = redirectEnv(process.env, TEMP_ENV_KEYS, fileRoot);

afterAll(() => {
  restoreEnv();
  try {
    rmSync(fileRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 10 });
  } catch {
    // Best-effort; globalSetup teardown removes the enclosing run root, as does its exit
    // handler when something outlives the teardown.
  }
});
