import type { Instrumentation } from 'next';

/**
 * Next.js runs `register` once, before the first request: the `web` process's
 * equivalent of the worker's boot.
 *
 * Safety invariant 7: the environment is validated at startup. Invariant 9: a
 * production process with development tools enabled refuses to start, rather
 * than serving requests until something happens to read the config. The refusal
 * itself lives in `loadConfig`; this file is only what makes it happen early.
 */
export async function register(): Promise<void> {
  // The edge runtime has no server environment to validate, and importing the
  // config there would pull the database client into a bundle that cannot use it.
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;

  const { startTracing } = await import('./src/server/tracing');
  // No-op unless OTEL_EXPORTER_OTLP_ENDPOINT is set (docs/.env.example).
  startTracing('web');

  const { getConfig } = await import('./src/server/config');
  const config = getConfig();

  // The web process converts a declared wall-clock time to an instant, and the
  // worker fires the timers for it. If the two runtimes disagree about a zone,
  // a Check-in is due an hour from where the Traveller was told, so neither
  // starts. See src/server/tz-guard.ts.
  const [{ getDb }, { createLogger }, { systemClock }, { assertTimeZoneAgreement }] =
    await Promise.all([
      import('./src/server/db/client'),
      import('./src/server/log'),
      import('./src/server/clock'),
      import('./src/server/tz-guard'),
    ]);

  const log = createLogger(
    { level: config.logLevel, now: () => systemClock.now() },
    { process: 'web' },
  );

  const { startErrorReporting } = await import('./src/server/error-reporting');
  // The Company's own DSN (Settings page) wins over SENTRY_DSN. The database
  // may not be reachable while a dev server is starting: telemetry then falls
  // back to the environment instead of blocking boot.
  let companyDsn: string | undefined;
  try {
    // Dynamic imports like the rest of register: this file is also compiled
    // for the edge runtime, which must not bundle server-only modules.
    const { findFirstSentryDsnEncrypted } = await import('./src/server/db/repo/credential');
    const { openCredential } = await import('./src/server/crypto/credentials');
    const sealed = await findFirstSentryDsnEncrypted(getDb(config.databaseUrl).db);
    companyDsn = sealed ? openCredential(config, sealed) : undefined;
  } catch {
    companyDsn = undefined;
  }
  // No-op unless a DSN is available (the Company's own or SENTRY_DSN).
  startErrorReporting(config, 'web', companyDsn);

  // Kiri's port forwarding can take a few seconds to stabilise after a VM
  // restart. Retry briefly rather than crashing the whole dev server on a
  // transient ECONNREFUSED; the guard itself still fails closed on mismatch.
  const tzGuardArgs = { db: getDb(config.databaseUrl).db, log, process: 'web' as const };
  for (let attempt = 0; ; attempt++) {
    try {
      await assertTimeZoneAgreement(tzGuardArgs);
      break;
    } catch (err) {
      if (attempt >= 30) {
        // In development, Kiri's port forwarding can stay down longer than
        // the retry budget. Log and continue rather than crashing the dev
        // server; production still fails closed via the throw below.
        if (config.nodeEnv !== 'production') {
          log.error('tz-guard startup query failed after all retries, skipping in dev', { error: String(err) });
          return;
        }
        throw err;
      }
      log.warn('tz-guard startup query failed, retrying', { attempt, error: String(err) });
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 2000);
      await promise;
    }
  }
}

/**
 * Next.js calls this for every error it catches while serving a request.
 * Only the route pattern is passed on: the real path, its query string and
 * the headers can carry sign-in and enrolment tokens.
 */
export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;

  // Dynamic import, like register: the file is compiled for the edge runtime
  // too, which must not pull server modules into its bundle.
  const { reportError } = await import('./src/server/error-reporting');
  reportError(error, {
    msg: 'web: a request failed',
    method: request.method,
    routePath: context.routePath,
    routeType: context.routeType,
    ...(typeof error === 'object' && error !== null && 'digest' in error
      ? { digest: String(error.digest) }
      : {}),
  });
};
