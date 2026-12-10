import { MS_PER_SECOND, systemClock } from './server/clock';
import { getConfig } from './server/config';
import { assertLocalDatabaseTarget } from './server/db/target';
import { startErrorReporting } from './server/error-reporting';
import { getDb } from './server/db/client';
import { createGateway } from './server/gateway/create-gateway';
import { createMailer } from './server/mail/create-mailer';
import { createLogger } from './server/log';
import { assertTimeZoneAgreement } from './server/tz-guard';
import { startTracing, withSpan } from './server/tracing';
import { claimWatchdogCheckRequest, readWatchdogIntervalSec } from './server/db/repo/platform-setting';
import { runWatchdogCycle, type WatchdogDeps } from './server/watchdog/cycle';
import { startWatchdogLoop } from './server/watchdog/loop';

/**
 * The `watchdog` process: the fourth process, alongside `web`, `worker` and
 * `db`. It is started independently of the worker on purpose, because a
 * supervisor that restarts them together would lose the only witness to the
 * worker's death (`docs/adr/0006-independent-watchdog-and-fail-closed.md`).
 *
 * It builds its own gateway instance rather than sharing the worker's, so a
 * Degraded Mode text does not depend on anything in the process that died
 * (invariant 5 still decides which gateway: the default prints).
 */

/** Seconds to wait for the dead-man URL before giving up on the ping. */
const DEADMAN_TIMEOUT_SECONDS = 5;

async function pingDeadman(url: string): Promise<void> {
  const response = await fetch(url, {
    method: 'GET',
    signal: AbortSignal.timeout(DEADMAN_TIMEOUT_SECONDS * MS_PER_SECOND),
  });

  if (!response.ok) {
    throw new Error(`the dead-man URL answered ${String(response.status)}`);
  }
}

async function main(): Promise<void> {
  // No-op unless OTEL_EXPORTER_OTLP_ENDPOINT is set (docs/.env.example).
  startTracing('watchdog');
  assertLocalDatabaseTarget('watchdog');
  const config = getConfig();

  // No-op unless SENTRY_DSN is set (.env.example).
  startErrorReporting(config, 'watchdog');
  const { db, close } = getDb(config.databaseUrl);
  const log = createLogger(
    { level: config.logLevel, now: () => systemClock.now() },
    { process: 'watchdog' },
  );

  const deps: WatchdogDeps = {
    db,
    clock: systemClock,
    log,
    gateway: createGateway(config, log, db),
    mailer: createMailer(config, log),
    config,
    pingDeadman,
  };

  await assertTimeZoneAgreement({ db, log, process: 'watchdog' });

  if (!config.deadmanUrl) {
    // Not fatal, but it is the one failure nothing inside the host can catch.
    log.warn('watchdog: DEADMAN_URL is not set, so no outside service watches this host');
  }

  log.info('watchdog started', {
    heartbeatStaleSec: config.heartbeatStaleSec,
    jobOverdueGraceMin: config.jobOverdueGraceMin,
  });

  let stopping = false;

  const tick = async (): Promise<void> => {
    if (stopping) return;
    // One span per cycle: a Watchdog that slows down or fails every pass is a
    // latency spike or an error rate on this span, not a silent drift.
    return withSpan('watchdog.cycle', async () => {
      try {
        await runWatchdogCycle(deps);
      } catch (error: unknown) {
        // A cycle that throws means the Watchdog itself is broken. It keeps
        // ticking rather than exiting: a Watchdog that quits on one bad cycle
        // leaves nobody watching, which is worse than a logged error.
        log.error('watchdog: the cycle failed', { error });
      }
    });
  };

  const loop = startWatchdogLoop({
    runCycle: tick,
    readIntervalSec: () => readWatchdogIntervalSec(db),
    claimCheckRequest: () => claimWatchdogCheckRequest(db),
    nowMs: () => systemClock.now().getTime(),
    log,
    schedule: (callback, delayMs) => {
      const timer = setTimeout(callback, delayMs);
      return () => clearTimeout(timer);
    },
  });

  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (stopping) return;
    stopping = true;
    log.info('watchdog stopping', { signal });
    loop.stop();
    await close();
    log.info('watchdog stopped');
  };

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      void shutdown(signal);
    });
  }
}

await main();
