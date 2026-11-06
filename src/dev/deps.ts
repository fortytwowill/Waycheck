import { systemClock } from '@/server/clock';
import { getConfig } from '@/server/config';
import { getDb } from '@/server/db/client';
import type { Deps } from '@/server/deps';
import { FakeGateway } from '@/server/gateway/fake-gateway';
import { createMailer } from '@/server/mail/create-mailer';
import { startBoss, type BossHandle } from '@/server/jobs/boss';

import { devLogger } from './guard';

/**
 * The `Deps` the dev console's Simulate tab hands to `handleInbound`, so the
 * console takes exactly the path an inbound text takes (docs/DEVTOOLS.md).
 *
 * The gateway is the FakeGateway because nothing in the web process sends: a
 * text leaves through the `message.send` job in the worker. Invariant 5 holds
 * either way, since no real gateway exists.
 */

const globalForBoss = globalThis as typeof globalThis & {
  __waycheckDevBoss?: Promise<BossHandle>;
};

/**
 * pg-boss in the web process, started once and cached across Next.js module
 * reloads the way the database pool is.
 *
 * The console must queue real jobs or a simulated Journey would never reach its
 * Check-ins, and `startBoss` is the only way to queue one. It also runs pg-boss
 * maintenance here, which is harmless: pg-boss is built to run many instances,
 * and this path exists only while the development tools are switched on.
 */
function devBoss(): Promise<BossHandle> {
  globalForBoss.__waycheckDevBoss ??= startBoss({
    connectionString: getConfig().databaseUrl,
    log: devLogger(),
  });
  return globalForBoss.__waycheckDevBoss;
}

export async function devDeps(): Promise<Deps> {
  const config = getConfig();
  const log = devLogger();
  const boss = await devBoss();

  return {
    db: getDb(config.databaseUrl).db,
    clock: systemClock,
    log,
    gateway: new FakeGateway({ log }),
    mailer: createMailer(getConfig(), log),
    config,
    enqueue: boss.enqueue,
  };
}
