import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

import { TEST_TMP_ROOT_ENV } from "./temp-dir-global.ts";

const ENV_KEYS = ["TMPDIR", "TMP", "TEMP"] as const;

const runRoot = process.env[TEST_TMP_ROOT_ENV] ?? tmpdir();
const prevEnv: Record<(typeof ENV_KEYS)[number], string | undefined> = {
  TMPDIR: process.env.TMPDIR,
  TMP: process.env.TMP,
  TEMP: process.env.TEMP,
};

// Tagging with `process.pid` lets `temp-dir-global.ts` identify active forked workers on
// `SIGINT`/`SIGTERM` (under `--pool=threads`, `process.pid` equals the main PID and is skipped).
const fileRoot = mkdtempSync(join(runRoot, `file-${process.pid}-`));
for (const key of ENV_KEYS) {
  process.env[key] = fileRoot;
}

afterAll(() => {
  for (const key of ENV_KEYS) {
    const prev = prevEnv[key];
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
  try {
    rmSync(fileRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 10 });
  } catch {
    // Best-effort; globalSetup teardown removes the enclosing run root after workers exit.
  }
});
