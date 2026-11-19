import * as Sentry from '@sentry/node';

import { ConfigError, type Config } from './config';
import type { LogFields } from './log';

/**
 * Optional error reporting to Sentry, opt-in by environment.
 *
 * Without `SENTRY_DSN` the SDK never starts and `reportError` does nothing.
 * With it, the SDK is a passive sink: no default integrations, no module
 * patching, no data collection of its own. It sends only what this module
 * hands it: error-level log lines (`log.ts`), errors Next.js catches while
 * serving a request (`instrumentation.ts`), and a crash of the worker or the
 * Watchdog.
 *
 * Safety invariant 7 applies to telemetry too: request data is never attached
 * and phone-like digit runs are masked before an event leaves the process.
 *
 * This is the only module allowed to import the SDK; an eslint rule enforces
 * that everywhere else. See docs/adr/0013.
 */

export type ReportingProcess = 'web' | 'worker' | 'watchdog';

/** An E.164-shaped run of digits that is not part of an id. */
const PHONE_RUN = /(?<![\w-])\+?\d{10,15}(?![\w-])/g;

/** Event parts that can carry free text. The rest is SDK bookkeeping. */
const TEXT_PARTS: ReadonlySet<string> = new Set([
  'message',
  'logentry',
  'exception',
  'extra',
  'tags',
  'contexts',
  'breadcrumbs',
]);

/** Event parts that describe a request or a person. Never sent. */
const DROPPED_PARTS: ReadonlySet<string> = new Set(['request', 'user']);

function maskText(value: unknown): unknown {
  if (typeof value === 'string') {
    // Same shape as maskPhone in log.ts, which cannot be imported here: the
    // logger imports this module.
    return value.replace(PHONE_RUN, (run) => `***${run.slice(-4)}`);
  }
  if (Array.isArray(value)) {
    return value.map(maskText);
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, maskText(inner)]));
  }
  return value;
}

/**
 * The last thing an event passes before it leaves. Exported for its test.
 * Only the text parts are walked: the others hold live SDK objects.
 */
export function scrubEvent(event: Sentry.ErrorEvent): Sentry.ErrorEvent {
  return Object.fromEntries(
    Object.entries(event)
      .filter(([key]) => !DROPPED_PARTS.has(key))
      .map(([key, value]) => [key, TEXT_PARTS.has(key) ? maskText(value) : value]),
  ) as Sentry.ErrorEvent;
}

/**
 * Starts reporting for one process. A no-op without a DSN (the Company's own
 * via `dsnOverride`, else `SENTRY_DSN`), and idempotent per process: Next.js
 * re-runs `register` on hot reload.
 */
export function startErrorReporting(
  config: Pick<Config, 'sentryDsn' | 'nodeEnv'>,
  processName: ReportingProcess,
  // A Company's own DSN (Settings page) wins over the platform's env var.
  dsnOverride?: string,
): void {
  const dsn = dsnOverride ?? config.sentryDsn;
  if (!dsn || Sentry.getClient()) {
    return;
  }

  const client = Sentry.init({
    dsn,
    environment: config.nodeEnv,
    // Passive: nothing is collected or patched on the SDK's own initiative.
    defaultIntegrations: false,
    enableRuntimeChannelInjection: false,
    sendClientReports: false,
    maxBreadcrumbs: 0,
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false,
    },
    integrations: [
      Sentry.linkedErrorsIntegration(),
      Sentry.dedupeIntegration(),
      // Next.js owns the web process's exit. The worker and the Watchdog die
      // on an uncaught error today, and still do: these two report first,
      // then exit with code 1.
      ...(processName === 'web'
        ? []
        : [
            Sentry.onUncaughtExceptionIntegration(),
            Sentry.onUnhandledRejectionIntegration({ mode: 'strict' }),
          ]),
    ],
    initialScope: { tags: { process: processName } },
    beforeSend: scrubEvent,
  });

  // Invariant 1: the SDK ignores a DSN it cannot parse without saying so.
  if (!client?.getDsn()) {
    throw new ConfigError('SENTRY_DSN was not accepted by the Sentry SDK.');
  }
}

/**
 * Hands one failure to Sentry. Does nothing until `startErrorReporting` has
 * run with a DSN, so every caller may call it unconditionally.
 */
// ponytail: no local rate cap. The SDK drops a consecutive duplicate and backs
// off when Sentry answers 429; add a per-minute cap here if an outage is ever
// seen draining a quota.
export function reportError(error: unknown, context: LogFields): void {
  if (error instanceof Error) {
    Sentry.captureException(error, { extra: context });
    return;
  }
  Sentry.captureMessage(String(error), { level: 'error', extra: context });
}

/** Test seam: sends what is queued, then switches reporting off. */
export async function stopErrorReporting(timeoutMs: number): Promise<void> {
  await Sentry.close(timeoutMs);
  Sentry.getCurrentScope().setClient(undefined);
}
