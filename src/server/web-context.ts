import { systemClock, type Clock } from './clock';
import { getConfig, type Config } from './config';
import { getDb, type Database } from './db/client';
import { createLogger, type Logger } from './log';

/**
 * What every web entry point (a route handler or a Console page) needs: the
 * configuration, the database, the clock and the logger. One place builds them,
 * so a route never repeats `getDb(getConfig().databaseUrl)` or hand-builds a
 * logger.
 *
 * Deliberately without pg-boss: starting the job queue is `webDeps`' job
 * (`./web-deps.ts`), and most routes never enqueue anything.
 *
 * The logger is cached on `globalThis`, as the database pool is, because
 * Next.js re-evaluates modules on every edit in development.
 */

export interface WebContext {
  readonly config: Config;
  readonly db: Database;
  readonly clock: Clock;
  readonly log: Logger;
}

const globalForWeb = globalThis as typeof globalThis & { __waycheckWebLog?: Logger };

export function webContext(): WebContext {
  const config = getConfig();
  globalForWeb.__waycheckWebLog ??= createLogger(
    { level: config.logLevel, now: () => systemClock.now() },
    { process: 'web' },
  );
  return { config, db: getDb(config.databaseUrl).db, clock: systemClock, log: globalForWeb.__waycheckWebLog };
}
