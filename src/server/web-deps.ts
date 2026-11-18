import type { Deps } from './deps';
import { FakeGateway } from './gateway/fake-gateway';
import { createMailer } from './mail/create-mailer';
import { startBoss, type BossHandle } from './jobs/boss';
import { webContext } from './web-context';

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
};

function webBoss(): Promise<BossHandle> {
  const { config, log } = webContext();
  globalForWeb.__waycheckWebBoss ??= startBoss({ connectionString: config.databaseUrl, log });
  return globalForWeb.__waycheckWebBoss;
}

export async function webDeps(): Promise<Deps> {
  const context = webContext();
  const boss = await webBoss();

  return {
    ...context,
    gateway: new FakeGateway({ log: context.log }),
    mailer: createMailer(context.config, context.log),
    enqueue: boss.enqueue,
  };
}
