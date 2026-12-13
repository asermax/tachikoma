import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  FIXTURE_MARKER_ENV,
  type FileRunRecord,
  readFileRunRecords,
} from "./fixtures/marker-helper.ts";
import {
  createRunTempSandbox,
  namespaceName,
  readProcStat,
  stopActiveWorkers,
  sweepDeadRunDirs,
  TEST_TMP_ROOT_ENV,
} from "./temp-dir-global.ts";

const VITEST_ENTRY = resolve("node_modules/vitest/vitest.mjs");
const FIXTURE_CONFIG = resolve("tests/setup/fixtures/vitest.config.ts");

/** An empty stand-in for the OS temp dir, outside every sandbox a nested run creates. */
const isolatedSysTmp = (prefix: string): { outer: string; isolatedTmp: string } => {
  const outer = mkdtempSync(join(tmpdir(), prefix));
  const isolatedTmp = join(outer, "sys-tmp");
  mkdirSync(isolatedTmp);
  return { outer, isolatedTmp };
};

const cleanChildEnv = (isolatedTmpDir: string, markerPath?: string): NodeJS.ProcessEnv => {
  const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: isolatedTmpDir };
  delete env.TMP;
  delete env.TEMP;
  delete env[TEST_TMP_ROOT_ENV];
  if (markerPath !== undefined) env[FIXTURE_MARKER_ENV] = markerPath;
  else delete env[FIXTURE_MARKER_ENV];
  return env;
};

interface NestedRunOptions {
  args: string[];
  isolatedTmpDir: string;
  /** Vitest config to run: the fixture config unless a case brings its own. */
  config?: string;
  markerPath?: string;
  /** Sees the accumulated stdout as it arrives; a case interrupts the child from here. */
  onStdout?: (stdout: string, child: ChildProcess) => void;
}

const runNestedVitest = ({
  args,
  isolatedTmpDir,
  config = FIXTURE_CONFIG,
  markerPath,
  onStdout,
}: NestedRunOptions): Promise<{ code: number | null; stdout: string; stderr: string }> =>
  new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [VITEST_ENTRY, "run", "--config", config, ...args], {
      cwd: process.cwd(),
      env: cleanChildEnv(isolatedTmpDir, markerPath),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      onStdout?.(stdout, child);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolvePromise({ code, stdout, stderr }));
  });

const deadPid = (): number => {
  const result = spawnSync("true");
  if (result.pid == null || result.pid === 0) {
    throw new Error("failed to obtain a dead pid");
  }
  return result.pid;
};

describe("namespaceName", () => {
  it("scopes the namespace directory by uid when provided and omits it when absent", () => {
    expect(namespaceName(1000)).toBe("tachikoma-test-runs-1000");
    expect(namespaceName(0)).toBe("tachikoma-test-runs-0");
    expect(namespaceName(null)).toBe("tachikoma-test-runs");
  });
});

describe("readProcStat", () => {
  it("reads state, ppid, and startTimeTicks for the current process on Linux and returns null for missing pids", () => {
    const stat = readProcStat(process.pid);
    if (process.platform === "linux") {
      expect(stat).not.toBeNull();
      expect(stat?.state.length).toBeGreaterThan(0);
      expect(stat?.ppid).toBe(process.ppid);
      expect(stat?.startTimeTicks).toBeGreaterThanOrEqual(0);
    }
    expect(readProcStat(999_999_999)).toBeNull();
  });
});

describe("sweepDeadRunDirs", () => {
  it("removes dead, zombie, and PID-reused run dirs while keeping live runs, excluded dirs, and unrelated entries", () => {
    const ns = mkdtempSync(join(tmpdir(), "sweep-ns-"));
    mkdirSync(join(ns, "run-101-dead01"));
    mkdirSync(join(ns, "run-202-t1000-reused"));
    mkdirSync(join(ns, "run-203-t2000-zombie"));
    mkdirSync(join(ns, "run-204-t3000-live01"));
    mkdirSync(join(ns, "run-205-liveNoProc"));
    mkdirSync(join(ns, "run-106-excluded"));
    mkdirSync(join(ns, "unrelated-entry"));

    sweepDeadRunDirs(ns, {
      exclude: "run-106-excluded",
      isAlive: (pid) => pid >= 200,
      readProcStat: (pid) => {
        if (pid === 202) return { state: "S", ppid: 1, startTimeTicks: 9999 };
        if (pid === 203) return { state: "Z", ppid: 1, startTimeTicks: 2000 };
        if (pid === 204) return { state: "S", ppid: 1, startTimeTicks: 3000 };
        return null;
      },
    });

    expect(readdirSync(ns).sort()).toEqual([
      "run-106-excluded",
      "run-204-t3000-live01",
      "run-205-liveNoProc",
      "unrelated-entry",
    ]);
  });

  it("is a no-op when the namespace directory does not exist", () => {
    expect(() => sweepDeadRunDirs(join(tmpdir(), "does-not-exist-ns"))).not.toThrow();
  });
});

describe("stopActiveWorkers", () => {
  it("kills only verified direct-child workers and skips selfPid, non-children, and non-matching entries", () => {
    const runRoot = mkdtempSync(join(tmpdir(), "workers-root-"));
    mkdirSync(join(runRoot, "file-500-self"));
    mkdirSync(join(runRoot, "file-501-child"));
    mkdirSync(join(runRoot, "file-502-unrelated"));
    mkdirSync(join(runRoot, "other-dir"));

    const killed: [number, NodeJS.Signals][] = [];
    let checks = 0;

    stopActiveWorkers(runRoot, {
      selfPid: 500,
      readPpid: (pid) => (pid === 501 ? 500 : 1),
      kill: (pid, sig) => {
        killed.push([pid, sig]);
      },
      isRunning: () => {
        checks += 1;
        return checks < 2;
      },
      waitMs: vi.fn(),
      maxWaitMs: 50,
    });

    expect(killed).toEqual([[501, "SIGKILL"]]);
    expect(checks).toBe(2);
  });

  it("treats unreaped Linux zombies as stopped without burning the wait budget", () => {
    const runRoot = mkdtempSync(join(tmpdir(), "workers-zombie-"));
    mkdirSync(join(runRoot, "file-601-child"));

    const waitMs = vi.fn();
    stopActiveWorkers(runRoot, {
      selfPid: 600,
      platform: "linux",
      readPpid: () => 600,
      kill: vi.fn(),
      isAlive: () => true,
      readProcStat: () => ({ state: "Z", ppid: 600, startTimeTicks: 42 }),
      waitMs,
      maxWaitMs: 200,
    });

    expect(waitMs).not.toHaveBeenCalled();
  });
});

describe("createRunTempSandbox", () => {
  it("redirects env vars, removes runRoot and empty namespace on teardown, restores env, and cleans up listeners", () => {
    const base = mkdtempSync(join(tmpdir(), "sandbox-base-"));
    const env: NodeJS.ProcessEnv = {
      TMPDIR: "/original/tmp",
      [TEST_TMP_ROOT_ENV]: "/stale/override",
    };

    const exitBefore = process.listenerCount("exit");

    const teardown = createRunTempSandbox({
      baseTmpDir: base,
      pid: 4242,
      uid: 777,
      env,
      readProcStat: () => ({ state: "R", ppid: 1, startTimeTicks: 12345 }),
    });

    const runRoot = env.TMPDIR as string;
    expect(runRoot).toMatch(/tachikoma-test-runs-777\/run-4242-t12345-/);
    expect(env.TMP).toBe(runRoot);
    expect(env.TEMP).toBe(runRoot);
    expect(env[TEST_TMP_ROOT_ENV]).toBe(runRoot);
    expect(existsSync(runRoot)).toBe(true);

    teardown();

    expect(existsSync(runRoot)).toBe(false);
    expect(readdirSync(base)).toEqual([]);
    // `toStrictEqual`: a key that was unset must be deleted, not left holding `undefined`.
    expect(env).toStrictEqual({ TMPDIR: "/original/tmp", [TEST_TMP_ROOT_ENV]: "/stale/override" });
    expect(process.listenerCount("exit")).toBe(exitBefore);
  });

  // AC3 reaches the same handler through a real signal, but whether a worker that was NOT stopped
  // recreates the run root in time is a race; this case calls the handler directly.
  it.skipIf(process.platform === "win32")(
    "stops verified direct-child workers and removes the run root from the exit handler",
    async () => {
      const base = mkdtempSync(join(tmpdir(), "sandbox-exit-"));
      const env: NodeJS.ProcessEnv = {};
      // Stands in for a forked Vitest worker: a real direct child whose `file-<pid>-*` directory
      // is what `temp-dir-file.ts` would have created.
      const worker = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
      });
      const workerExit = once(worker, "exit");
      const listenersBefore = process.listeners("exit");

      const teardown = createRunTempSandbox({ baseTmpDir: base, pid: process.pid, uid: 111, env });
      try {
        const runRoot = env.TMPDIR as string;
        mkdirSync(join(runRoot, `file-${worker.pid}-worker`));
        const onExit = process
          .listeners("exit")
          .find((listener) => !listenersBefore.includes(listener));
        expect(onExit).toBeDefined();

        (onExit as () => void)();
        expect(await workerExit).toEqual([null, "SIGKILL"]);
        expect(existsSync(runRoot)).toBe(false);
        expect(readdirSync(base)).toEqual([]);
      } finally {
        worker.kill("SIGKILL");
        await workerExit.catch(() => undefined);
        teardown();
      }
    },
  );

  it("retries run-dir creation when a concurrent sibling removes the empty namespace before mkdtemp", () => {
    const base = mkdtempSync(join(tmpdir(), "sandbox-race-"));
    const env: NodeJS.ProcessEnv = {};
    let attempts = 0;

    const teardown = createRunTempSandbox({
      baseTmpDir: base,
      pid: 5151,
      uid: 888,
      env,
      readProcStat: () => null,
      beforeMkdtemp: (namespaceDir, attempt) => {
        attempts = attempt;
        if (attempt === 1) rmdirSync(namespaceDir);
      },
    });

    expect(attempts).toBe(2);
    expect(existsSync(env.TMPDIR as string)).toBe(true);

    teardown();
    expect(readdirSync(base)).toEqual([]);
  });

  it("preserves the namespace directory on teardown when a concurrent live run remains inside it", () => {
    const base = mkdtempSync(join(tmpdir(), "sandbox-concurrent-"));
    const ns = join(base, namespaceName(999));
    const sibling = join(ns, "run-7777-sibling");
    mkdirSync(sibling, { recursive: true });

    const env: NodeJS.ProcessEnv = {};
    const teardown = createRunTempSandbox({
      baseTmpDir: base,
      pid: 6262,
      uid: 999,
      env,
      isAlive: (pid) => pid === 7777,
      readProcStat: () => null,
    });

    teardown();

    expect(existsSync(sibling)).toBe(true);
    expect(readdirSync(ns)).toEqual(["run-7777-sibling"]);
  });
});

describe("Vitest temp-dir harness integration", () => {
  it("AC1: routes passing tests and proposalTmpDir into the run namespace and leaves the original TMPDIR empty", async () => {
    const { outer, isolatedTmp } = isolatedSysTmp("ac1-");
    const marker = join(outer, "marker.json");

    const result = await runNestedVitest({
      args: ["pass.fixture.ts"],
      isolatedTmpDir: isolatedTmp,
      markerPath: marker,
    });

    expect(result.code, result.stderr || result.stdout).toBe(0);
    const recorded = JSON.parse(readFileSync(marker, "utf8")) as {
      runRoot: string;
      fileTmpDir: string;
      created: string[];
    };
    const expectedNamespace = join(isolatedTmp, namespaceName());
    expect(recorded.runRoot.startsWith(`${expectedNamespace}/`)).toBe(true);
    expect(recorded.fileTmpDir.startsWith(`${recorded.runRoot}/`)).toBe(true);
    expect(recorded.created).toHaveLength(3);
    for (const path of recorded.created) {
      expect(path.startsWith(`${recorded.fileTmpDir}/`)).toBe(true);
    }
    expect(readdirSync(isolatedTmp)).toEqual([]);
  }, 30_000);

  it("AC2: cleans up all temp dirs after failing tests (including un-restored fake timers) and throwing beforeAll", async () => {
    const { isolatedTmp } = isolatedSysTmp("ac2-");

    const result = await runNestedVitest({
      args: ["fail.fixture.ts"],
      isolatedTmpDir: isolatedTmp,
    });

    expect(result.code).not.toBe(0);
    expect(readdirSync(isolatedTmp)).toEqual([]);
  }, 30_000);

  it.each([
    { signal: "SIGINT" as const, expectedCode: 130 },
    { signal: "SIGTERM" as const, expectedCode: 143 },
  ])(
    "AC3: cleans up all temp dirs when interrupted mid-run by $signal",
    async ({ signal, expectedCode }) => {
      const { isolatedTmp } = isolatedSysTmp(`ac3-${signal}-`);

      let signalled = false;
      const result = await runNestedVitest({
        args: ["--silent=false", "signal-hammer.fixture.ts"],
        isolatedTmpDir: isolatedTmp,
        onStdout: (stdout, child) => {
          if (!signalled && stdout.includes("READY_FOR_SIGNAL")) {
            signalled = true;
            child.kill(signal);
          }
        },
      });

      expect(
        signalled,
        `worker never signalled readiness:\n${result.stdout}\n${result.stderr}`,
      ).toBe(true);
      expect(result.code).toBe(expectedCode);
      expect(readdirSync(isolatedTmp)).toEqual([]);
    },
    30_000,
  );

  it("AC4: sweeps dead and PID-reused orphans while preserving live concurrent runs and unrelated entries", async () => {
    const { outer, isolatedTmp } = isolatedSysTmp("ac4-");
    const ns = join(isolatedTmp, namespaceName());
    mkdirSync(ns, { recursive: true });

    const dead = deadPid();
    const deadDir = `run-${dead}-dead01`;
    mkdirSync(join(ns, deadDir));

    const selfStat = readProcStat(process.pid);
    const liveDir =
      selfStat !== null
        ? `run-${process.pid}-t${selfStat.startTimeTicks}-live01`
        : `run-${process.pid}-live01`;
    mkdirSync(join(ns, liveDir));

    const reusedDir =
      selfStat !== null ? `run-${process.pid}-t${selfStat.startTimeTicks + 99_999}-reused` : null;
    if (reusedDir !== null) mkdirSync(join(ns, reusedDir));

    const unrelated = "unrelated-entry";
    mkdirSync(join(ns, unrelated));

    // The criterion only needs a nested run that boots the harness and finishes; `pass.fixture.ts`
    // would load the pi SDK through `proposalTmpDir` for nothing.
    const result = await runNestedVitest({
      args: ["file-a.fixture.ts"],
      isolatedTmpDir: isolatedTmp,
      markerPath: join(outer, "marker.jsonl"),
    });

    expect(result.code, result.stderr || result.stdout).toBe(0);
    expect(readdirSync(ns).sort()).toEqual([liveDir, unrelated].sort());
  }, 30_000);

  it.each([
    { mode: "forks", extraArgs: [] as string[] },
    { mode: "threads", extraArgs: ["--pool=threads"] },
    { mode: "no-isolate", extraArgs: ["--no-isolate"] },
  ])(
    "AC5: isolates per-file tmpdir and eagerly cleans up between files under $mode",
    async ({ mode, extraArgs }) => {
      const { outer, isolatedTmp } = isolatedSysTmp(`ac5-${mode}-`);
      const marker = join(outer, "file-records.jsonl");

      const result = await runNestedVitest({
        args: ["--no-file-parallelism", ...extraArgs, "file-a.fixture.ts", "file-b.fixture.ts"],
        isolatedTmpDir: isolatedTmp,
        markerPath: marker,
      });

      expect(result.code, result.stderr || result.stdout).toBe(0);

      const records = readFileRunRecords(marker);
      expect(records).toHaveLength(2);
      const [first, second] = records as [FileRunRecord, FileRunRecord];
      expect([first.file, second.file].sort()).toEqual(["file-a", "file-b"]);
      expect(first.tmpdir).not.toBe(second.tmpdir);
      expect(first.runRoot).toBeDefined();
      expect(second.runRoot).toBe(first.runRoot);
      expect(dirname(first.tmpdir)).toBe(first.runRoot);
      expect(dirname(second.tmpdir)).toBe(second.runRoot);
      // Whichever file ran second must observe that the first file's directory was already
      // removed by `afterAll` and that `TMPDIR` was restored to `runRoot` before it ran.
      expect(first.priorDirsStillPresent).toEqual([]);
      expect(second.priorDirsStillPresent).toEqual([]);
      expect(readdirSync(isolatedTmp)).toEqual([]);
    },
    30_000,
  );

  it("AC5: restores TMPDIR/TMP/TEMP in setupFiles afterAll so --no-isolate works even without globalSetup", async () => {
    const { outer, isolatedTmp } = isolatedSysTmp("ac5-file-only-");
    const marker = join(outer, "file-only-records.jsonl");
    const setupOnlyConfig = join(outer, "vitest.config.mjs");

    const setupFilePath = resolve("tests/setup/temp-dir-file.ts");
    writeFileSync(
      setupOnlyConfig,
      `export default { test: { include: ["tests/setup/fixtures/file-*.fixture.ts"], setupFiles: [${JSON.stringify(setupFilePath)}] } };\n`,
      "utf8",
    );

    const result = await runNestedVitest({
      args: ["--no-isolate", "--no-file-parallelism"],
      config: setupOnlyConfig,
      isolatedTmpDir: isolatedTmp,
      markerPath: marker,
    });

    expect(result.code, result.stderr || result.stdout).toBe(0);
    const records = readFileRunRecords(marker);
    expect(records).toHaveLength(2);
    expect(records[0]?.priorDirsStillPresent).toEqual([]);
    expect(records[1]?.priorDirsStillPresent).toEqual([]);
    expect(dirname(records[0]?.tmpdir as string)).toBe(isolatedTmp);
    expect(dirname(records[1]?.tmpdir as string)).toBe(isolatedTmp);
    expect(readdirSync(isolatedTmp)).toEqual([]);
  }, 30_000);
});
