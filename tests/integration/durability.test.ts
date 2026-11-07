import { sql } from 'drizzle-orm';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { messageLog } from '@/server/db/schema';
import type { Deps } from '@/server/deps';
import { handleInbound } from '@/server/inbound/handle-inbound';
import { startBoss, type BossHandle } from '@/server/jobs/boss';
import { createRegistry } from '@/server/jobs/registry';

import {
  createHarness,
  seedFixture,
  testDbUrl,
  truncateAll,
  type Fixture,
  type Harness,
} from './support/harness';

/**
 * card:
 *   protects: the promise that a timer survives the process. A job queued
 *     through real pg-boss is still there after the worker stops, runs exactly
 *     once when a new worker picks it up, and leaves nothing behind for a second
 *     run to send again
 *   fails_when: a job is lost on shutdown, a restarted worker re-sends a message
 *     that already went out, or a queue declared in queues.ts has no handler
 *   no_claim: does not prove pg-boss's own retry timing or its cron, and does
 *     not prove a text reaches a phone (FakeGateway stands in for Twilio). The
 *     polling loop `boss.work` installs is not exercised: jobs are fetched
 *     directly, so this says nothing about poll intervals
 */

/** In the past, so every `start_after` a handler writes is already due here. */
const START = new Date('2026-01-05T17:00:00.000Z');

let harness: Harness;
let fixture: Fixture;
let boss: BossHandle;

/**
 * Empties pg-boss's own queue. `truncateAll` only clears Waycheck's tables, and
 * a job left by an earlier test would be counted by the next one.
 */
async function purgeJobs(): Promise<void> {
  await harness.db.execute(sql`truncate table pgboss.job`);
}

/** The deps a worker has: the harness, with jobs going to real pg-boss. */
function workerDeps(): Deps {
  return { ...harness.deps, enqueue: boss.enqueue };
}

beforeEach(async () => {
  harness = createHarness(START);
  await truncateAll(harness.db);
  fixture = await seedFixture(harness.db);
  boss = await startBoss({ connectionString: testDbUrl(), log: harness.log });
  await purgeJobs();
});

afterEach(async () => {
  await boss.stop();
});

describe('a job outlives the worker that queued it', () => {
  it('runs exactly once after a stop and a restart', async () => {
    // One inbound text, so a real `message.send` job is waiting in the database.
    await handleInbound(workerDeps(), {
      to: fixture.company.smsNumber,
      from: fixture.traveller.phone,
      body: 'JOURNEY',
      providerSid: 'SM-durability-1',
    });

    const [queuedRow] = await harness.db.select().from(messageLog).where(eq(messageLog.direction, 'outbound'));
    expect(queuedRow?.status).toBe('pending');

    // The worker stops with the job due and nothing sent.
    await boss.stop();
    expect(harness.gateway.sent).toHaveLength(0);

    // A new worker starts against the same database.
    boss = await startBoss({ connectionString: testDbUrl(), log: harness.log });
    const registry = createRegistry(workerDeps());

    expect(await boss.runDue('message.send', registry['message.send'])).toBe(1);
    expect(harness.gateway.sent).toHaveLength(1);
    expect(harness.gateway.sent[0]?.body).toContain('Where are you starting from?');

    // Nothing is left for a third run to send.
    expect(await boss.runDue('message.send', registry['message.send'])).toBe(0);
    expect(harness.gateway.sent).toHaveLength(1);

    const [sentRow] = await harness.db.select().from(messageLog).where(eq(messageLog.id, queuedRow?.id ?? ''));
    expect(sentRow?.status).toBe('sent');
    expect(sentRow?.attempts).toBe(1);
  });

  it('keeps the message queued when the gateway is down, and the sweep gets it out', async () => {
    await handleInbound(workerDeps(), {
      to: fixture.company.smsNumber,
      from: fixture.traveller.phone,
      body: 'JOURNEY',
      providerSid: 'SM-durability-2',
    });

    const registry = createRegistry(workerDeps());
    harness.gateway.failTimes(1);

    // Invariant 1: the failed attempt is not swallowed. It reaches the test the
    // way it reaches pg-boss, which is what schedules the retry.
    await expect(boss.runDue('message.send', registry['message.send'])).rejects.toThrow();
    expect(harness.gateway.sent).toHaveLength(0);

    const [afterFailure] = await harness.db.select().from(messageLog).where(eq(messageLog.direction, 'outbound'));
    expect(afterFailure?.status).toBe('pending');
    expect(afterFailure?.attempts).toBe(1);
    expect(afterFailure?.error).toBeTruthy();

    // pg-boss holds the retry for JOB_RETRY_DELAY_SECONDS, so nothing is due yet.
    expect(await boss.runDue('message.send', registry['message.send'])).toBe(0);

    // The sweep is the safety net that does not depend on that retry surviving:
    // a pending row older than a minute is queued again, and goes out once.
    harness.clock.advanceMinutes(2);
    await boss.enqueue('message.sweep', {});
    expect(await boss.runDue('message.sweep', registry['message.sweep'])).toBe(1);
    expect(await boss.runDue('message.send', registry['message.send'])).toBe(1);
    expect(harness.gateway.sent).toHaveLength(1);

    const [afterSweep] = await harness.db.select().from(messageLog).where(eq(messageLog.direction, 'outbound'));
    expect(afterSweep?.status).toBe('sent');
  });
});
