import { getConfig } from '@/server/config';
import { getDb } from '@/server/db/client';
import { readBeat, WORKER_PROCESS } from '@/server/db/repo/watchdog';
import { systemClock } from '@/server/clock';
import { createLogger } from '@/server/log';

/**
 * Liveness and readiness in one endpoint: 200 only when a trivial query
 * actually reaches Postgres, 503 otherwise. A process that cannot read the
 * database cannot watch a Journey, so it must not report itself healthy.
 */

// The check must run per request. Static optimisation would freeze the answer
// at build time, when no database exists.
export const dynamic = 'force-dynamic';

export async function GET(): Promise<Response> {
  const config = getConfig();
  const log = createLogger({ level: config.logLevel, now: () => systemClock.now() });

  try {
    const { sql, db } = getDb(config.databaseUrl);
    // Both reads are independent: one round trip to the database instead of
    // two. Either failing leaves the process unhealthy (invariant 1).
    const [, beatAt] = await Promise.all([
      sql`select 1`,
      readBeat(db, WORKER_PROCESS),
    ]);
    const heartbeatAgeSec =
      beatAt === null
        ? null
        : Math.max(0, Math.round((systemClock.now().getTime() - beatAt.getTime()) / 1000));

    return Response.json(
      {
        status: 'ok',
        database: 'up',
        heartbeatAgeSec,
        // Whether the Watchdog considers this age fresh. The Watchdog, not this
        // endpoint, decides what to do about it.
        heartbeatFresh: heartbeatAgeSec !== null && heartbeatAgeSec <= config.heartbeatStaleSec,
      },
      { status: 200 },
    );
  } catch (error: unknown) {
    // Invariant 1: no silent failure. A failed health check leaves a log line.
    log.error('health check failed', { error });
    return Response.json({ status: 'unhealthy', database: 'down' }, { status: 503 });
  }
}
