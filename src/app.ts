import { join } from "node:path";
import { AgentManager } from "./agent/manager.ts";
import { applyConfigEnv } from "./config/env.ts";
import { loadConfig } from "./config/load.ts";
import { Coordinator } from "./coordinator.ts";
import { createDatabase, runMigrations } from "./db/index.ts";
import { KeyValueState } from "./db/state.ts";
import { EventBus } from "./events.ts";
import { ExtensionHost } from "./extensions/host.ts";
import { firstPartyExtensions } from "./extensions/index.ts";
import { createRegistrations } from "./extensions/registrations.ts";
import { acquireInstanceLock } from "./instance-lock.ts";
import { componentLogger, createRootLogger, retainedFiles } from "./log.ts";
import { adaptConfig, adaptWorkspace, adaptWorkspaceData } from "./migration/index.ts";
import { Scheduler } from "./scheduler.ts";
import { TrunkState } from "./sessions/trunk.ts";
import { ShutdownController } from "./shutdown.ts";
import { Workspace } from "./workspace.ts";

export interface RunOptions {
  configPath?: string;
  channel?: string;
}

export const runApp = async (options: RunOptions = {}): Promise<void> => {
  const { config, path: configPath, created } = await loadConfig(options.configPath);

  const workspace = new Workspace(config.workspace.path);
  await workspace.ensure();

  // Single-instance guard: two processes on one workspace duplicate scheduled actions,
  // conflict over Telegram polling, and corrupt shared trunk/session state. Acquired
  // before the logger and database so a conflict fails fast — the error surfaces via
  // main.ts's console.error startup-failure path (see src/instance-lock.ts).
  const lock = await acquireInstanceLock(workspace.instanceLockFile);

  try {
    const log = await createRootLogger({
      level: config.logging.level,
      pretty: config.logging.pretty,
      file: config.logging.toFile
        ? {
            path: join(workspace.logsDir, "tachikoma"),
            frequency: config.logging.rotateFrequency,
            retainedFiles: retainedFiles(
              config.logging.retentionDays,
              config.logging.rotateFrequency,
            ),
          }
        : undefined,
    });
    if (created) log.info({ configPath }, "generated default configuration");

    const migrationLog = componentLogger(log, "migration");
    const adapted = await adaptConfig(configPath, migrationLog);

    // config is shared by reference with everything constructed below; assign in
    // place so the translated values flow through without re-wiring runApp.
    if (adapted != null) Object.assign(config, adapted);

    // Apply config-defined env vars before any runtime service or pi session is built,
    // so they are visible app-wide and to anything inheriting the process environment.
    applyConfigEnv(config.env, log);

    await adaptWorkspace(workspace, migrationLog);

    const dbLog = componentLogger(log, "db");
    const db = createDatabase(workspace.databaseFile, dbLog);
    runMigrations(db, dbLog);

    await adaptWorkspaceData(db, workspace, migrationLog);

    const events = new EventBus(componentLogger(log, "events"));
    const scheduler = new Scheduler(componentLogger(log, "scheduler"), config.scheduler.timezone);
    const regs = createRegistrations();

    const agent = await AgentManager.create(workspace, config, regs, componentLogger(log, "agent"));
    // The coordinator owns a daily trunk via a STABLE `app_state` namespace ("trunk") rather than a
    // session record — the `sessions` table and registry were dropped under the daily-trunk model.
    const trunkState = new TrunkState(new KeyValueState(db, "trunk", dbLog));
    const coordinator = new Coordinator(
      trunkState,
      agent,
      regs,
      events,
      componentLogger(log, "coordinator"),
      config.scheduler.timezone,
      undefined, // now — use the default real-time clock; the pending-input TTL is configured below
      config.coordinator.pendingInputTtlMs,
      undefined, // finalTurnTimeoutMs — the built-in two-minute bound on the turn before a restart
      { generatingStatuses: config.coordinator.generatingStatuses },
    );

    const host = new ExtensionHost({
      config,
      workspace,
      log,
      db,
      events,
      scheduler,
      agent,
      coordinator,
      regs,
    });

    log.debug("loading extensions");
    await host.load(firstPartyExtensions);

    log.debug("running bootstrap hooks");
    await host.bootstrap();

    log.debug("recovering stale trunks");
    await coordinator.recoverStaleTrunks();

    // Nightly trunk close in the scheduler timezone: fires the close pipeline only when no
    // exchange is in flight and no trunk has already closed today, so the nightly close runs at
    // most once per local day. The lazy stale-day backstop in `ensureTrunk` remains the
    // correctness path if the process is down at this hour.
    scheduler.cron("trunk-nightly-close", `0 ${config.scheduler.nightlyCloseHour} * * *`, () =>
      coordinator.closeTrunkIfDue(),
    );

    const channelName = options.channel ?? config.channels.default;
    const channel = regs.channels.get(channelName);

    if (channel == null) {
      const available = [...regs.channels.keys()].join(", ");
      throw new Error(`Unknown channel "${channelName}" — available: ${available}`);
    }

    coordinator.attachChannel(channel);

    const abort = new AbortController();
    const shutdown = new ShutdownController({ abort, log });
    process.once("SIGINT", () => shutdown.trigger("SIGINT"));
    process.once("SIGTERM", () => shutdown.trigger("SIGTERM"));
    process.once("uncaughtException", (err) => shutdown.trigger("uncaughtException", err));
    process.once("unhandledRejection", (reason) => shutdown.trigger("unhandledRejection", reason));

    await channel.start({
      log: componentLogger(log, channelName),
      submit: (message) => coordinator.submit(message),
    });

    log.info({ channel: channelName, workspace: workspace.root }, "tachikoma ready");

    try {
      await coordinator.run(abort.signal);
    } finally {
      await channel.stop();
      scheduler.stopAll();
      // Wait for any in-flight OAuth credential refresh writes to finish before exit/re-exec
      // (mirrors pi's AgentSessionRuntime.dispose so rotated refresh tokens are never lost).
      await agent.modelRuntime.settleCredentialWrites().catch((err) => {
        log.warn({ err }, "failed to settle credential writes on shutdown");
      });
      // Teardown in reverse construction order. Releasing here (not only in the outer
      // finally) also covers the never-returning re-exec below: it replaces this process,
      // so the outer finally never runs, and the successor starts with no lock file at
      // all. (A re-exec keeps the pid, so a lock left behind would be reclaimed too —
      // the path a boot-time rollback takes.)
      await lock.release();
    }

    // A deferred restart (restart_self / upgrade_self) was requested mid-exchange: the
    // coordinator's run loop exited after the exchange completed and the graceful drain ran
    // above. Re-exec now, as the last thing the process does — the restarter replaces this
    // process with the successor and never returns.
    const restart = coordinator.consumeRestartRequest();
    if (restart != null) restart();

    // A crash-initiated drain completed: exit non-zero so supervisors (e.g. systemd) restart us.
    // exitCode (not process.exit) lets the event loop empty and pino flush; the controller's own
    // timeout/second-signal backstop still uses process.exit(1).
    if (shutdown.didCrash) process.exitCode = 1;
  } finally {
    // Idempotent, and never removes a successor's lock file (see InstanceLock.release).
    await lock.release();
  }
};
