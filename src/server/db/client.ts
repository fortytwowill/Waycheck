import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

/**
 * Postgres client factory. Safety invariant: parameterised queries only, which
 * both the `postgres` tagged template and Drizzle give by construction.
 *
 * In development Next.js re-evaluates modules on every edit, so the client is
 * cached on globalThis. Without that cache each save opens a new pool and the
 * database runs out of connections within a few minutes.
 */

export type Sql = ReturnType<typeof postgres>;
export type Database = ReturnType<typeof drizzle<Record<string, never>>>;

/** The handle inside `db.transaction(...)`. */
export type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

/**
 * Anything that can run a query. Repository functions take this so the same
 * function works standalone and inside the transaction that safety invariant 2
 * requires around a state change and the message it announces.
 */
export type Executor = Database | Tx;

export interface DbHandle {
  readonly sql: Sql;
  readonly db: Database;
  /** Closes the pool. Used by tests and by the worker's shutdown path. */
  close(): Promise<void>;
}

/** Connection pool size. One pool per process: web, worker and watchdog. */
const MAX_POOL_CONNECTIONS = 10;

/** Seconds a pooled connection may sit idle before it is dropped. */
const IDLE_TIMEOUT_SECONDS = 30;

/**
 * Seconds to wait for a connection before giving up. Without this the health
 * check hangs on an unreachable host instead of reporting 503, and a hung
 * health check reads as healthy to anything with its own timeout.
 */
const CONNECT_TIMEOUT_SECONDS = 5;

function createHandle(connectionString: string): DbHandle {
  const sql = postgres(connectionString, {
    max: MAX_POOL_CONNECTIONS,
    idle_timeout: IDLE_TIMEOUT_SECONDS,
    connect_timeout: CONNECT_TIMEOUT_SECONDS,
    // The driver's own notices are not structured and would bypass the logger.
    onnotice: () => {},
  });

  return {
    sql,
    db: drizzle(sql),
    close: async () => {
      await sql.end({ timeout: 5 });
    },
  };
}

const globalForDb = globalThis as typeof globalThis & {
  __waycheckDb?: Map<string, DbHandle>;
};

/**
 * Returns the pooled handle for a connection string, creating it once per
 * process. Pass the test database URL to get a separate pool.
 */
export function getDb(connectionString: string): DbHandle {
  globalForDb.__waycheckDb ??= new Map<string, DbHandle>();
  const existing = globalForDb.__waycheckDb.get(connectionString);
  if (existing) {
    return existing;
  }
  const handle = createHandle(connectionString);
  globalForDb.__waycheckDb.set(connectionString, handle);
  return handle;
}

/** Closes every pool this process opened. */
export async function closeAllDb(): Promise<void> {
  const handles = globalForDb.__waycheckDb;
  if (!handles) {
    return;
  }
  await Promise.all([...handles.values()].map((handle) => handle.close()));
  handles.clear();
}
