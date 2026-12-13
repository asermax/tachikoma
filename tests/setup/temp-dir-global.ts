import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { isAlive } from "../../src/util/is-alive.ts";

/** Env var pinning the active run root so per-file setup always nests under it. */
export const TEST_TMP_ROOT_ENV = "TACHIKOMA_TEST_TMP_ROOT";

const RUN_NAMESPACE_PREFIX = "tachikoma-test-runs";
// Node's `mkdtemp` random suffix contains no `-`, so the optional `t<ticks>-` tag is unambiguous.
const RUN_DIR_PATTERN = /^run-(\d+)-(?:t(\d+)-)?/;
const FILE_DIR_PATTERN = /^file-(\d+)-/;
const ENV_KEYS = ["TMPDIR", "TMP", "TEMP", TEST_TMP_ROOT_ENV] as const;

/** Linux `/proc/<pid>/stat` fields needed for ownership, zombie, and PID-reuse checks. */
export interface ProcStat {
  state: string;
  ppid: number;
  startTimeTicks: number;
}

/**
 * Per-user namespace directory name under the OS temp dir (see DES-012).
 * Scoping by UID on POSIX prevents permission collisions on shared `/tmp` mounts.
 */
export const namespaceName = (uid: number | null = process.getuid?.() ?? null): string =>
  uid === null ? RUN_NAMESPACE_PREFIX : `${RUN_NAMESPACE_PREFIX}-${uid}`;

/**
 * Reads `/proc/<pid>/stat` for `state` (field 3), `ppid` (field 4), and `startTimeTicks`
 * (field 22) — the same parsing strategy used by `src/instance-lock.ts`.
 * Returns `null` when `/proc` is unavailable or the process no longer exists.
 */
export const readProcStat = (pid: number): ProcStat | null => {
  try {
    const raw = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = raw.lastIndexOf(")");
    if (close === -1) return null;
    const fields = raw.slice(close + 2).split(/\s+/);
    const state = fields[0];
    const ppid = Number(fields[1]);
    const startTimeTicks = Number(fields[19]);
    if (
      state == null ||
      state === "" ||
      !Number.isInteger(ppid) ||
      !Number.isFinite(startTimeTicks)
    ) {
      return null;
    }
    return { state, ppid, startTimeTicks };
  } catch {
    return null;
  }
};

export interface SweepDeps {
  isAlive?: (pid: number) => boolean;
  readProcStat?: (pid: number) => ProcStat | null;
  /** Entry name inside `namespaceDir` to skip unconditionally (e.g. this run's own dir). */
  exclude?: string;
}

/**
 * Sweeps orphaned `run-<pid>-*` directories in `namespaceDir` whose owning process has died,
 * exited as an unreaped zombie, or had its PID reused (start-time mismatch on Linux).
 * Leaves live concurrent runs and unrelated entries untouched (DES-012).
 */
export const sweepDeadRunDirs = (namespaceDir: string, deps: SweepDeps = {}): void => {
  const isProcessAlive = deps.isAlive ?? isAlive;
  const getProcStat = deps.readProcStat ?? readProcStat;

  let entries: string[];
  try {
    entries = readdirSync(namespaceDir);
  } catch {
    return;
  }

  for (const name of entries) {
    if (name === deps.exclude) continue;
    const match = name.match(RUN_DIR_PATTERN);
    if (!match) continue;

    const pid = Number(match[1]);
    const recordedTicks = match[2] !== undefined ? Number(match[2]) : undefined;

    let stale = !isProcessAlive(pid);
    if (!stale && recordedTicks !== undefined) {
      const stat = getProcStat(pid);
      if (stat !== null && (stat.state === "Z" || stat.startTimeTicks !== recordedTicks)) {
        stale = true;
      }
    }

    if (!stale) continue;
    try {
      rmSync(join(namespaceDir, name), { recursive: true, force: true });
    } catch {
      // Best-effort sweep; another run will retry if a handle is transiently held.
    }
  }
};

const sleepSync = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

const readParentPid = (
  pid: number,
  platform: NodeJS.Platform,
  getProcStat: (pid: number) => ProcStat | null,
): number | null => {
  if (platform === "linux") return getProcStat(pid)?.ppid ?? null;
  if (platform === "win32") return null;
  try {
    const out = execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 100,
    }).trim();
    const parsed = Number(out);
    return Number.isInteger(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

export interface StopWorkersDeps {
  selfPid?: number;
  platform?: NodeJS.Platform;
  isAlive?: (pid: number) => boolean;
  readProcStat?: (pid: number) => ProcStat | null;
  readPpid?: (pid: number) => number | null;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  isRunning?: (pid: number) => boolean;
  waitMs?: (ms: number) => void;
  maxWaitMs?: number;
}

/**
 * Terminates active direct-child Vitest workers recorded as `file-<pid>-*` under `runRoot`.
 * Called only when the Vitest main process exits via `SIGINT`/`SIGTERM`: Vitest's own watchdog
 * kills workers after the main process disconnects, leaving a window where a live worker's
 * `mkdir({ recursive: true })` can recreate `runRoot` after `process.on("exit")` removes it.
 *
 * Under `--pool=threads`, worker threads share `process.pid`, so `file-<selfPid>-*` is skipped
 * intentionally — worker threads terminate automatically with the main process.
 */
export const stopActiveWorkers = (runRoot: string, deps: StopWorkersDeps = {}): void => {
  const selfPid = deps.selfPid ?? process.pid;
  const platform = deps.platform ?? process.platform;
  const isProcessAlive = deps.isAlive ?? isAlive;
  const getProcStat = deps.readProcStat ?? readProcStat;
  const getPpid = deps.readPpid ?? ((pid: number) => readParentPid(pid, platform, getProcStat));
  const killPid = deps.kill ?? ((pid: number, signal: NodeJS.Signals) => process.kill(pid, signal));
  const waitMs = deps.waitMs ?? sleepSync;
  const maxWaitMs = deps.maxWaitMs ?? 200;
  // Inside `process.on("exit")`, the event loop cannot reap killed children, so on Linux they
  // become unreaped zombies (`State: Z`) while `kill(pid, 0)` still reports alive.
  const isRunning =
    deps.isRunning ??
    ((pid: number) => {
      if (!isProcessAlive(pid)) return false;
      if (platform === "linux") {
        const stat = getProcStat(pid);
        return stat !== null && stat.state !== "Z";
      }
      return true;
    });

  let entries: string[];
  try {
    entries = readdirSync(runRoot);
  } catch {
    return;
  }

  const candidatePids = new Set<number>();
  for (const name of entries) {
    const match = name.match(FILE_DIR_PATTERN);
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid !== selfPid) candidatePids.add(pid);
  }

  const killed: number[] = [];
  for (const pid of candidatePids) {
    if (getPpid(pid) !== selfPid) continue;
    try {
      killPid(pid, "SIGKILL");
      killed.push(pid);
    } catch {
      // Worker already exited.
    }
  }

  if (killed.length === 0) return;

  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline && killed.some((pid) => isRunning(pid))) {
    waitMs(5);
  }
};

export interface RunTempSandboxOptions {
  baseTmpDir?: string;
  pid?: number;
  uid?: number | null;
  env?: NodeJS.ProcessEnv;
  isAlive?: (pid: number) => boolean;
  readProcStat?: (pid: number) => ProcStat | null;
  /** Test seam invoked between `mkdirSync(namespaceDir)` and `mkdtempSync` to simulate a concurrent `rmdirSync`. */
  beforeMkdtemp?: (namespaceDir: string, attempt: number) => void;
}

const createRunDirWithRetry = (
  namespaceDir: string,
  runPrefix: string,
  beforeMkdtemp?: (namespaceDir: string, attempt: number) => void,
): string => {
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    mkdirSync(namespaceDir, { recursive: true });
    beforeMkdtemp?.(namespaceDir, attempt);
    try {
      return mkdtempSync(join(namespaceDir, runPrefix));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && attempt < maxAttempts) {
        continue;
      }
      throw error;
    }
  }
  throw new Error(`Failed to create test temp root under ${namespaceDir}`);
};

const restoreEnv = (
  env: NodeJS.ProcessEnv,
  snapshot: Record<(typeof ENV_KEYS)[number], string | undefined>,
): void => {
  for (const key of ENV_KEYS) {
    const prev = snapshot[key];
    if (prev === undefined) delete env[key];
    else env[key] = prev;
  }
};

/**
 * Creates a per-run temp directory under `<baseTmpDir>/tachikoma-test-runs[-<uid>]/`,
 * sweeps dead-PID orphans, redirects `TMPDIR`/`TMP`/`TEMP` (+ `TACHIKOMA_TEST_TMP_ROOT`),
 * registers synchronous `exit` cleanup (including signal-path worker shutdown), and returns
 * a Vitest `globalSetup` teardown function.
 */
export const createRunTempSandbox = (options: RunTempSandboxOptions = {}): (() => void) => {
  const env = options.env ?? process.env;
  const pid = options.pid ?? process.pid;
  const getProcStat = options.readProcStat ?? readProcStat;
  const isProcessAlive = options.isAlive ?? isAlive;
  const baseTmpDir = options.baseTmpDir ?? tmpdir();
  const namespaceDir = join(baseTmpDir, namespaceName(options.uid));

  const startTicks = getProcStat(pid)?.startTimeTicks;
  const runPrefix = startTicks !== undefined ? `run-${pid}-t${startTicks}-` : `run-${pid}-`;
  const runRoot = createRunDirWithRetry(namespaceDir, runPrefix, options.beforeMkdtemp);

  sweepDeadRunDirs(namespaceDir, {
    isAlive: isProcessAlive,
    readProcStat: getProcStat,
    exclude: basename(runRoot),
  });

  const prevEnv: Record<(typeof ENV_KEYS)[number], string | undefined> = {
    TMPDIR: env.TMPDIR,
    TMP: env.TMP,
    TEMP: env.TEMP,
    [TEST_TMP_ROOT_ENV]: env[TEST_TMP_ROOT_ENV],
  };

  for (const key of ENV_KEYS) {
    env[key] = runRoot;
  }

  let interrupted = false;
  const markInterrupted = (): void => {
    interrupted = true;
  };
  process.once("SIGINT", markInterrupted);
  process.once("SIGTERM", markInterrupted);

  const cleanupSync = (): void => {
    if (interrupted) {
      try {
        stopActiveWorkers(runRoot, {
          selfPid: pid,
          isAlive: isProcessAlive,
          readProcStat: getProcStat,
        });
      } catch {
        // Best-effort; never mask Vitest's exit code.
      }
    }
    try {
      rmSync(runRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    } catch {
      // Best-effort; never mask Vitest's exit code.
    }
    try {
      rmdirSync(namespaceDir);
    } catch {
      // Non-empty (concurrent run active) or already removed.
    }
  };

  const onExit = (): void => {
    cleanupSync();
  };
  process.on("exit", onExit);

  return () => {
    process.off("SIGINT", markInterrupted);
    process.off("SIGTERM", markInterrupted);
    restoreEnv(env, prevEnv);
    cleanupSync();
    // Vitest invokes globalSetup teardown before `pool.close()`; retain `onExit` only if
    // `runRoot` survived teardown (e.g. a lingering worker handle), avoiding listener leaks
    // across normal or repeated in-process invocations.
    if (!existsSync(runRoot)) {
      process.off("exit", onExit);
    }
  };
};

export default function setup(): () => void {
  return createRunTempSandbox();
}
