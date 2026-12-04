import { parseArgs } from 'node:util';

import { asc, eq } from 'drizzle-orm';
import { z } from 'zod';

import { systemClock } from '../src/server/clock';
import { getConfig } from '../src/server/config';
import { assertLocalDatabaseTarget } from '../src/server/db/target';
import { getDb } from '../src/server/db/client';
import { company, messageLog } from '../src/server/db/schema';
import type { Deps } from '../src/server/deps';
import { parsePhone } from '../src/server/domain/phone';
import { FakeGateway } from '../src/server/gateway/fake-gateway';
import { handleInbound } from '../src/server/inbound/handle-inbound';
import { startBoss } from '../src/server/jobs/boss';
import { createLogger } from '../src/server/log';
import { LogMailer } from '../src/server/mail/log-mailer';

/**
 * Stands in for the Twilio webhook, which is a later child issue. Delivers one
 * inbound text to `handleInbound` exactly as the real webhook will, so the whole
 * Journey loop can be driven by hand before any real number exists.
 *
 *   bun run sim --from +14035550101 --body START
 *
 * The replies are queued, not sent: `bun run worker` sends them through
 * FakeGateway and prints each one. Run both.
 */

const argsSchema = z.object({
  from: z.string().min(1, { error: '--from is required, for example +14035550101' }),
  body: z.string().min(1, { error: '--body is required, for example START' }),
  to: z.string().optional(),
  sid: z.string().optional(),
});

function readArgs(): z.infer<typeof argsSchema> {
  const { values } = parseArgs({
    options: {
      from: { type: 'string' },
      body: { type: 'string' },
      to: { type: 'string' },
      sid: { type: 'string' },
    },
  });

  const parsed = argsSchema.safeParse(values);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => issue.message).join('; ');
    throw new Error(`bun run sim: ${problems}`);
  }
  return parsed.data;
}

async function main(): Promise<void> {
  assertLocalDatabaseTarget('sim');
  const args = readArgs();
  const config = getConfig();
  const { db, close } = getDb(config.databaseUrl);
  const log = createLogger({ level: config.logLevel, now: () => systemClock.now() });

  const boss = await startBoss({ connectionString: config.databaseUrl, log });

  try {
    const to = args.to ?? (await soleCompanySmsNumber(db));
    const from = parsePhone(args.from);
    if (!from.ok) {
      throw new Error(`bun run sim: --from is not a usable number (${from.error.code})`);
    }

    // A synthetic SID stands in for Twilio's. Re-running with the same --sid
    // exercises the duplicate path, which is why it is an option.
    const providerSid = args.sid ?? `SIM${systemClock.now().getTime()}`;

    const deps: Deps = {
      db,
      clock: systemClock,
      log,
      // Invariant 5: even the operator tool cannot reach a real provider.
      gateway: new FakeGateway({ log }),
      // The simulator sends no email either: a simulated text cannot reach the
      // escalation that ends in one, and `LogMailer` would print it if it did.
      mailer: new LogMailer({ log }),
      config,
      enqueue: boss.enqueue,
    };

    const before = systemClock.now();
    const result = await handleInbound(deps, { to, from: from.value, body: args.body, providerSid });

    console.log(`sim -> ${to}: ${JSON.stringify(args.body)} (sid ${providerSid})`);
    console.log(`result: ${JSON.stringify(result)}`);
    await printQueuedReplies(db, before);
  } finally {
    await boss.stop();
    await close();
  }
}

async function soleCompanySmsNumber(db: ReturnType<typeof getDb>['db']): Promise<string> {
  const rows = await db.select().from(company);
  const only = rows[0];
  if (rows.length !== 1 || !only) {
    throw new Error(
      `bun run sim: found ${rows.length} Companies, so --to is required. Run bun run seed first.`,
    );
  }
  return only.smsNumber;
}

/** Shows what the text earned, so a manual run is readable without the worker. */
async function printQueuedReplies(
  db: ReturnType<typeof getDb>['db'],
  since: Date,
): Promise<void> {
  const rows = await db
    .select()
    .from(messageLog)
    .where(eq(messageLog.direction, 'outbound'))
    .orderBy(asc(messageLog.createdAt));

  const fresh = rows.filter((row) => row.createdAt >= since);
  if (fresh.length === 0) {
    console.log('queued: nothing (an unknown sender, a duplicate, or no reply was due)');
    return;
  }

  for (const row of fresh) {
    console.log(`queued [${row.purpose}] ${row.body}`);
  }
  console.log('Run bun run worker to send them.');
}

await main();
