import { systemClock } from './clock';
import { getConfig } from './config';
import { getDb } from './db/client';
import type { Deps } from './deps';
import { FakeGateway } from './gateway/fake-gateway';
import { createMailer } from './mail/create-mailer';
import { startBoss, type BossHandle } from './jobs/boss';
import { createLogger, type Logger } from './log';

/**
 * The `Deps` the web process hands to `handleInbound` when a real inbound text
 * arrives from Twilio.
 *
 * The gateway is deliberately `FakeGateway`: nothing in the web process sends.
 * An inbound text commits a `message_log` row and the `message.send` job in the
 * worker is what reaches a phone (the outbox, invariant 2). A web process that
 * could send would be a second path to a Traveller with no outbox behind it.
 *
 * pg-boss is started once and cached on `globalThis`, the way the database pool
 * is, because Next.js re-evaluates modules on every edit in development and a
 * new pool per save exhausts the connections within minutes.
 */

const globalForWeb = globalThis as typeof globalThis & {
  __waycheckWebBoss?: Promise<BossHandle>;
  __waycheckWebLog?: Logger;
};

function webLogger(): Logger {
  globalForWeb.__waycheckWebLog ??= createLogger(
    { level: getConfig().logLevel, now: () => systemClock.now() },
    { process: 'web' },
  );
  return globalForWeb.__waycheckWebLog;
}

function webBoss(): Promise<BossHandle> {
  globalForWeb.__waycheckWebBoss ??= startBoss({
    connectionString: getConfig().databaseUrl,
    log: webLogger(),
  });
  return globalForWeb.__waycheckWebBoss;
}

export async function webDeps(): Promise<Deps> {
  const config = getConfig();
  const log = webLogger();
  const boss = await webBoss();

  return {
    db: getDb(config.databaseUrl).db,
    clock: systemClock,
    log,
    gateway: new FakeGateway({ log }),
    mailer: createMailer(config, log),
    config,
    enqueue: boss.enqueue,
  };
}
