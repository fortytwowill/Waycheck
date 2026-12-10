import { eq } from 'drizzle-orm';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { MAX_SEND_ATTEMPTS, SWEEP_PENDING_MIN_AGE_MIN } from '@/server/config';
import { insertOutbound, recordDeliveryReceipt } from '@/server/db/repo/message-log';
import { messageLog, type MessageLog } from '@/server/db/schema';
import { runMessageSend } from '@/server/jobs/handlers/message-send';
import { runMessageSweep } from '@/server/jobs/handlers/message-sweep';
import type { MessageGateway } from '@/server/gateway/message-gateway';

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

const START = new Date('2026-07-15T16:00:00.000Z');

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
      companyId: fixture.company.id,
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

/**
 * A gateway whose one call outlives the send claim. `duringCall` runs while the
 * call is "on the wire", which is where the sweep and a second worker get in.
 */
function stallingGateway(
  duringCall: () => Promise<void>,
  outcome: { readonly providerSid: string } | Error,
): MessageGateway {
  const answer = async (): Promise<{ providerSid: string }> => {
    await duringCall();
    if (outcome instanceof Error) throw outcome;
    return { providerSid: outcome.providerSid };
  };
  return {
    sendSms: answer,
    placeCall: answer,
    probe: () => Promise.reject(new Error('the outbox test does not check messaging')),
  };
}

describe('a worker whose gateway call outlives its claim', () => {
  // protects: invariant 3 when the sweep recovers a claim whose gateway call is merely slow,
  //   not dead: the first worker's late answer must not undo the second worker's send
  // fails_when: a stale worker's retry release reopens a sent row (a second text), its give-up
  //   marks a sent row failed, its late success pulls a delivered row back to sent (and so
  //   re-arms escalation for an alert that arrived), or a late success after the retry failed
  //   is dropped and the text goes out twice
  // no_claim: does not prove pg-boss timing; the sweep and the second worker run inside the
  //   stalled call so the interleaving is deterministic
  async function recoverAndSendAgain(row: MessageLog): Promise<void> {
    harness.clock.advanceMinutes(harness.config.sendClaimTimeoutMin + 1);
    await runMessageSweep(harness.deps);
    await runMessageSend(harness.deps, { messageId: row.id });
  }

  it.each([
    ['releases it for a retry', 0],
    ['gives up on it', MAX_SEND_ATTEMPTS - 1],
  ])('leaves the second worker\'s send standing when the stale one %s', async (_label, priorAttempts) => {
    const row = await queuePrompt();
    await harness.db.update(messageLog).set({ attempts: priorAttempts }).where(eq(messageLog.id, row.id));
    const stalled = stallingGateway(() => recoverAndSendAgain(row), new Error('gateway timed out'));

    await runMessageSend({ ...harness.deps, gateway: stalled }, { messageId: row.id }).catch(() => undefined);

    const after = await reread(row.id);
    expect(harness.gateway.sent).toHaveLength(1);
    expect(after.status).toBe('sent');
    expect(after.providerSid).toBe(harness.gateway.sent[0]?.providerSid);
    const lostClaim = harness.logs.filter(
      (record) => record.messageId === row.id && /another worker/.test(String(record.msg)),
    );
    expect(lostClaim.map((record) => record.level)).toEqual(['warn']);
  });

  it('never pulls a delivered row back to sent', async () => {
    const row = await queuePrompt();
    const stalled = stallingGateway(async () => {
      await recoverAndSendAgain(row);
      const secondSid = harness.gateway.sent[0]?.providerSid ?? '';
      await recordDeliveryReceipt(harness.db, secondSid, 'delivered', null, harness.clock.now());
    }, { providerSid: 'STALE-FIRST-CALL' });

    await runMessageSend({ ...harness.deps, gateway: stalled }, { messageId: row.id });

    const after = await reread(row.id);
    expect(after.status).toBe('delivered');
    expect(after.providerSid).toBe(harness.gateway.sent[0]?.providerSid);
  });

  it('records its late success when the retry failed, so the text is not sent twice', async () => {
    const row = await queuePrompt();
    const stalled = stallingGateway(async () => {
      harness.gateway.failTimes(1);
      await recoverAndSendAgain(row).catch(() => undefined);
    }, { providerSid: 'LATE-FIRST-CALL' });

    await runMessageSend({ ...harness.deps, gateway: stalled }, { messageId: row.id });
    harness.clock.advanceMinutes(SWEEP_PENDING_MIN_AGE_MIN + 1);
    const before = harness.enqueued.length;
    await runMessageSweep(harness.deps);

    const after = await reread(row.id);
    expect(after.status).toBe('sent');
    expect(after.providerSid).toBe('LATE-FIRST-CALL');
    expect(harness.enqueued.slice(before).filter((job) => job.queue === 'message.send')).toEqual([]);
  });
});

describe('an outbound row with nobody to send to', () => {
  // protects: invariant 1 at the database: an outbound text always names a person or a phone
  // fails_when: the message_log_outbound_has_recipient check is dropped and such a row inserts
  // no_claim: does not prove the send job's behaviour for a row it finds without a recipient
  it('is refused by the database', async () => {
    await expect(
      harness.db.insert(messageLog).values({
        companyId: fixture.company.id,
        direction: 'outbound',
        purpose: 'checkin_prompt',
        body: 'nobody',
        status: 'pending',
        dedupeKey: 'no-recipient',
      }),
    ).rejects.toThrow();
  });
});
