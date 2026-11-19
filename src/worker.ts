import { MS_PER_SECOND, systemClock } from './server/clock';
import { getConfig } from './server/config';
import { startErrorReporting } from './server/error-reporting';
import { getDb } from './server/db/client';
import { findFirstSentryDsnEncrypted } from './server/db/repo/credential';
import { openCredential } from './server/crypto/credentials';
import { recordBeat, WORKER_PROCESS } from './server/db/repo/watchdog';
import type { Deps } from './server/deps';
import { createGateway } from './server/gateway/create-gateway';
import { createMailer } from './server/mail/create-mailer';
import { assertTimeZoneAgreement } from './server/tz-guard';
import { startTracing } from './server/tracing';
import { startBoss } from './server/jobs/boss';
import { createRegistry } from './server/jobs/registry';
import { createLogger } from './server/log';

/**
 * The `worker` process: the half of Waycheck that watches the clock. Nothing
 * here answers a request; every alert a Monitor ever receives comes from a job
 * this process runs.
 *
 * It fails loudly on a bad environment (invariant 7) and sends only through a
 * `MessageGateway` (invariant 5). Which one is `createGateway`'s decision: the
 * default prints the text, and only `SMS_PROVIDER=twilio` delivers it.
 */

async function main(): Promise<void> {
  // No-op unless OTEL_EXPORTER_OTLP_ENDPOINT is set (docs/.env.example).
  startTracing('worker');
  const config = getConfig();

  const { db, close } = getDb(config.databaseUrl);

  // The Company's own DSN (Settings page) wins over SENTRY_DSN. A failed read
  // falls back to the environment: a worker that cannot read it still boots.
  let companyDsn: string | undefined;
  try {
    const sealed = await findFirstSentryDsnEncrypted(db);
    companyDsn = sealed ? openCredential(config, sealed) : undefined;
  } catch {
    companyDsn = undefined;
  }
  // No-op unless a DSN is available (the Company's own or SENTRY_DSN).
  startErrorReporting(config, 'worker', companyDsn);
  const log = createLogger(
    { level: config.logLevel, now: () => systemClock.now() },
    { process: 'worker' },
  );

  // Before any job runs: a worker that disagrees with the web process about a
  // zone would fire Check-ins an hour from where the Traveller was told.
  await assertTimeZoneAgreement({ db, log, process: 'worker' });

  const boss = await startBoss({ connectionString: config.databaseUrl, log });

  const deps: Deps = {
    db,
    clock: systemClock,
    log,
    gateway: createGateway(config, log),
    mailer: createMailer(config, log),
    config,
    enqueue: boss.enqueue,
  };

  await boss.work(createRegistry(deps));

  /**
   * The heartbeat the Watchdog reads. Written on a plain timer rather than as a
   * job, because a job proves only that the queue runs jobs: the point of the
   * beat is to be written by this process, so its absence means this process is
   * gone.
   */
  const beat = async (): Promise<void> => {
    try {
      await recordBeat(db, WORKER_PROCESS, systemClock.now());
    } catch (error: unknown) {
      // Invariant 1. A missed beat makes the Watchdog declare Degraded Mode, so
      // the reason it was missed has to be readable afterwards.
      log.error('worker: the heartbeat write failed', { error });
    }
  };

  await beat();
  const heartbeatTimer = setInterval(
    () => void beat(),
    config.workerHeartbeatSec * MS_PER_SECOND,
  );

  let stopping = false;

  /**
   * Finishes the jobs in flight before the pool closes. A job killed mid-send
   * leaves a `sending` row, which costs the sweep a `SEND_CLAIM_TIMEOUT_MIN`
   * wait before anyone is told, so a clean stop is worth waiting for.
   */
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (stopping) return;
    stopping = true;
    log.info('worker stopping', { signal });
    clearInterval(heartbeatTimer);
    try {
      await boss.stop();
    } finally {
      await close();
      log.info('worker stopped');
    }
  };

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      void shutdown(signal);
    });
  }
}

await main();
