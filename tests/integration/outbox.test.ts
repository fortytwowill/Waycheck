import { eq } from 'drizzle-orm';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { MAX_SEND_ATTEMPTS, SWEEP_PENDING_MIN_AGE_MIN } from '@/server/config';
import { insertOutbound } from '@/server/db/repo/message-log';
import { messageLog, type MessageLog } from '@/server/db/schema';
import { runMessageSend } from '@/server/jobs/handlers/message-send';
import { runMessageSweep } from '@/server/jobs/handlers/message-sweep';

import { createHarness, seedFixture, truncateAll, type Fixture, type Harness } from './support/harness';

/**
 * card:
 *   protects: the transactional outbox. A state change announces itself by
 *     inserting a pending message_log row, and exactly one text leaves per row
 *     however many times the job runs or the gateway fails
 *   fails_when: a retry sends twice, a dedupe key inserts twice, a permanently
 *     failing send leaves the row pending with nothing logged, or the sweep
 *     misses a row the worker dropped mid-send
 *   no_claim: does not prove a text reaches a phone (FakeGateway stands in for
 *     Twilio) and does not exercise real pg-boss retries; the Enqueue port is
 *     recorded, and pg-boss itself is proven by the durability test
 */

const START = new Date('2026-11-06T17:00:00.000Z');

let harness: Harness;
let fixture: Fixture;

beforeAll(async () => {
  harness = createHarness(START);
});

beforeEach(async () => {
  await truncateAll(harness.db);
  harness = createHarness(START);
  fixture = await seedFixture(harness.db);
});

async function queuePrompt(dedupeKey = 'checkin_prompt:1'): Promise<MessageLog> {
  const row = await insertOutbound(
    harness.db,
    {
      companyId: fixture.company.id,
      personId: fixture.traveller.id,
      purpose: 'checkin_prompt',
      body: 'Waycheck check-in 1 of 2: reply OK if you are safe.',
      dedupeKey,
    },
    harness.clock.now(),
  );
  if (!row) throw new Error('expected the outbound insert to return a row');
  return row;
}

async function reread(id: string): Promise<MessageLog> {
  const [row] = await harness.db.select().from(messageLog).where(eq(messageLog.id, id));
  if (!row) throw new Error(`message_log row ${id} vanished`);
  return row;
}

describe('inserting an outbound row', () => {
  it('writes it pending, unsent, at the clock instant', async () => {
    const row = await queuePrompt();

    expect(row.status).toBe('pending');
    expect(row.direction).toBe('outbound');
    expect(row.attempts).toBe(0);
    expect(row.providerSid).toBeNull();
    expect(row.createdAt.toISOString()).toBe(START.toISOString());
    expect(harness.gateway.sent).toHaveLength(0);
  });

  it('is a no-op the second time the same dedupe key arrives', async () => {
    const first = await queuePrompt('checkin_prompt:same');
    const second = await insertOutbound(
      harness.db,
      {
        companyId: fixture.company.id,
        personId: fixture.traveller.id,
        purpose: 'checkin_prompt',
        body: 'a duplicate the caller did not know was a duplicate',
        dedupeKey: 'checkin_prompt:same',
      },
      harness.clock.now(),
    );

    expect(second).toBeUndefined();
    const rows = await harness.db.select().from(messageLog);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(first.id);
  });
});

describe('sending a queued message', () => {
  it('sends it once and records the provider SID', async () => {
    const row = await queuePrompt();

    await runMessageSend(harness.deps, { messageId: row.id });

    expect(harness.gateway.sent).toHaveLength(1);
    expect(harness.gateway.sent[0]).toMatchObject({
      to: fixture.traveller.phone,
      from: fixture.company.smsNumber,
      body: row.body,
    });

    const after = await reread(row.id);
    expect(after.status).toBe('sent');
    expect(after.attempts).toBe(1);
    expect(after.providerSid).toBe(harness.gateway.sent[0]?.providerSid);
  });

  it('sends one text when the job runs twice', async () => {
    const row = await queuePrompt();

    await runMessageSend(harness.deps, { messageId: row.id });
    await runMessageSend(harness.deps, { messageId: row.id });

    expect(harness.gateway.sent).toHaveLength(1);
    const after = await reread(row.id);
    expect(after.status).toBe('sent');
    expect(after.attempts).toBe(1);
  });

  it('delivers one text with attempts = 3 when the gateway fails twice first', async () => {
    const row = await queuePrompt();
    harness.gateway.failTimes(2);

    await expect(runMessageSend(harness.deps, { messageId: row.id })).rejects.toThrow();
    expect((await reread(row.id)).status).toBe('pending');

    await expect(runMessageSend(harness.deps, { messageId: row.id })).rejects.toThrow();

    await runMessageSend(harness.deps, { messageId: row.id });

    expect(harness.gateway.sent).toHaveLength(1);
    const after = await reread(row.id);
    expect(after.status).toBe('sent');
    expect(after.attempts).toBe(3);
    expect(after.error).toBeNull();
  });

  it('gives up after MAX_SEND_ATTEMPTS, marks the row failed and logs an error', async () => {
    const row = await queuePrompt();
    harness.gateway.failAlways();

    for (let attempt = 1; attempt < MAX_SEND_ATTEMPTS; attempt += 1) {
      await expect(runMessageSend(harness.deps, { messageId: row.id })).rejects.toThrow();
    }
    // The last attempt is terminal: the row records the failure, so the job
    // must not keep retrying a message nobody will ever accept.
    await runMessageSend(harness.deps, { messageId: row.id });

    const after = await reread(row.id);
    expect(after.status).toBe('failed');
    expect(after.attempts).toBe(MAX_SEND_ATTEMPTS);
    expect(after.error).toBeTruthy();

    const errors = harness.logs.filter((record) => record.level === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.messageId).toBe(row.id);
  });

  it('refuses to send a failed row again', async () => {
    const row = await queuePrompt();
    harness.gateway.failAlways();
    for (let attempt = 1; attempt < MAX_SEND_ATTEMPTS; attempt += 1) {
      await expect(runMessageSend(harness.deps, { messageId: row.id })).rejects.toThrow();
    }
    await runMessageSend(harness.deps, { messageId: row.id });

    harness.gateway.succeedAlways();
    await runMessageSend(harness.deps, { messageId: row.id });

    expect(harness.gateway.sent).toHaveLength(0);
    expect((await reread(row.id)).status).toBe('failed');
  });

  it('rejects a payload that is not a message id', async () => {
    await expect(runMessageSend(harness.deps, { messageId: 'not-a-uuid' })).rejects.toThrow();
  });
});

describe('the sweep', () => {
  it('enqueues a pending row once it is older than the minimum age', async () => {
    const row = await queuePrompt();

    await runMessageSweep(harness.deps);
    expect(harness.enqueued).toHaveLength(0);

    harness.clock.advanceMinutes(SWEEP_PENDING_MIN_AGE_MIN + 1);
    await runMessageSweep(harness.deps);

    expect(harness.enqueued).toEqual([
      { queue: 'message.send', payload: { messageId: row.id }, options: undefined },
    ]);
  });

  it('leaves a sent row alone', async () => {
    const row = await queuePrompt();
    await runMessageSend(harness.deps, { messageId: row.id });
    const afterSend = harness.enqueued.length;

    harness.clock.advanceMinutes(SWEEP_PENDING_MIN_AGE_MIN + 1);
    await runMessageSweep(harness.deps);

    // The sweep queued nothing. Jobs the send itself armed are not the sweep's:
    // a Check-in prompt arms a `message.confirm` so an undelivered prompt can
    // bring the Voice Confirmation forward.
    expect(harness.enqueued).toHaveLength(afterSend);
    expect(harness.enqueued.filter((job) => job.queue === 'message.send')).toEqual([]);
  });

  it('recovers a claim a dead worker left behind, and warns', async () => {
    const row = await queuePrompt();
    // A worker that claims the row and dies leaves it in `sending`. Without
    // recovery the message would never go out and nobody would be told.
    await harness.db
      .update(messageLog)
      .set({ status: 'sending', attempts: 1, updatedAt: harness.clock.now() })
      .where(eq(messageLog.id, row.id));

    harness.clock.advanceMinutes(harness.config.sendClaimTimeoutMin + 1);
    await runMessageSweep(harness.deps);

    expect((await reread(row.id)).status).toBe('pending');
    expect(harness.enqueued).toEqual([
      { queue: 'message.send', payload: { messageId: row.id }, options: undefined },
    ]);
    expect(harness.logs.some((record) => record.level === 'warn')).toBe(true);
  });

  it('leaves a fresh claim alone, so two workers do not both send it', async () => {
    const row = await queuePrompt();
    await harness.db
      .update(messageLog)
      .set({ status: 'sending', attempts: 1, updatedAt: harness.clock.now() })
      .where(eq(messageLog.id, row.id));

    harness.clock.advanceMinutes(harness.config.sendClaimTimeoutMin - 1);
    await runMessageSweep(harness.deps);

    expect((await reread(row.id)).status).toBe('sending');
    expect(harness.enqueued).toHaveLength(0);
  });
});
