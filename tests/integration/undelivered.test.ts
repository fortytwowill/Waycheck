import { asc, eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';

import { insertOutbound, recordDeliveryReceipt } from '@/server/db/repo/message-log';
import { reorderList } from '@/server/db/repo/person';
import {
  checkIn,
  fallback,
  journey,
  messageLog,
  person,
  authMember,
  authOrganization,
  authUser,
  type Journey,
  type MessageLog,
} from '@/server/db/schema';
import { runMessageConfirm } from '@/server/jobs/handlers/message-confirm';
import { runMessageSend } from '@/server/jobs/handlers/message-send';

import {
  createHarness,
  seedFixture,
  truncateAll,
  type Fixture,
  type Harness,
} from './support/harness';

/**
 * card:
 *   protects: `SPEC.md` Reliability 1 and 2. An alert counts as delivered only
 *     on a `delivered` receipt; silence for the delivery wait makes it
 *     unconfirmed, earns exactly one SMS retry, and then raises the Undelivered
 *     Alert to the operator. A confirmed alert escalates no further
 *   fails_when: a sent alert is treated as delivered, an unconfirmed alert
 *     escalates twice or not at all, the retry loops, the Undelivered Alert is
 *     silent when no operator address is configured, a delivery receipt that
 *     arrives during the wait still escalates, or a non-alert text arms a
 *     confirmation timer
 *   no_claim: does not prove an email leaves the host (`LogMailer` records
 *     instead of sending; SMTP is exercised by hand against Mailpit), and does
 *     not cover the voice call or the Fallback list that `SPEC.md` places
 *     between the retry and the Undelivered Alert: both are later child issues
 */

const NOW = new Date('2026-07-15T16:00:00.000Z');
const OPERATOR = 'ops@waycheck.example.com';

let harness: Harness;
let fixture: Fixture;

beforeEach(async () => {
  harness = createHarness(NOW, { OPERATOR_EMAIL: OPERATOR });
  await truncateAll(harness.db);
  fixture = await seedFixture(harness.db);
});

/** An alert queued the way a Check-in window job queues one. */
async function queueAlert(
  purpose = 'monitor_alert_missed_checkin',
  journeyId?: string,
): Promise<MessageLog> {
  const row = await insertOutbound(
    harness.db,
    {
      companyId: fixture.company.id,
      personId: fixture.monitor.id,
      journeyId,
      purpose,
      body: 'Waycheck ALERT: Taylor Traveller did not answer check-in 1.',
      dedupeKey: `${purpose}:test-check-in`,
    },
    NOW,
  );
  if (!row) throw new Error('fixture: the outbound insert returned no row');
  return row;
}

/** A Journey underway, declared with the fixture Monitor. */
async function underwayJourney(): Promise<Journey> {
  const [active] = await harness.db
    .insert(journey)
    .values({
      companyId: fixture.company.id,
      travellerId: fixture.traveller.id,
      monitorId: fixture.monitor.id,
      state: 'underway',
      startPoint: 'Calgary',
      destination: 'Red Deer',
      plannedDeparture: new Date(NOW.getTime() - 30 * 60_000),
      expectedArrival: new Date(NOW.getTime() + 120 * 60_000),
      handsFree: true,
      startedAt: new Date(NOW.getTime() - 30 * 60_000),
    })
    .returning();
  if (!active) throw new Error('fixture: the Journey insert returned no row');
  return active;
}

/** A Journey underway with one Check-in prompted and its prompt text queued. */
async function underwayWithPromptedCheckIn(): Promise<{
  readonly checkInId: string;
  readonly promptId: string;
}> {
  const active = await underwayJourney();

  const [prompted] = await harness.db
    .insert(checkIn)
    .values({
      journeyId: active.id,
      seq: 1,
      total: 1,
      dueAt: NOW,
      state: 'prompted',
      promptSentAt: NOW,
    })
    .returning();
  if (!prompted) throw new Error('fixture: the Check-in insert returned no row');

  const prompt = await insertOutbound(
    harness.db,
    {
      companyId: fixture.company.id,
      personId: fixture.traveller.id,
      journeyId: active.id,
      purpose: 'checkin_prompt',
      body: 'Waycheck check-in 1 of 1: reply OK if you are safe.',
      dedupeKey: `checkin_prompt:${prompted.id}`,
    },
    NOW,
  );
  if (!prompt) throw new Error('fixture: the prompt insert returned no row');

  return { checkInId: prompted.id, promptId: prompt.id };
}

async function rows(): Promise<readonly MessageLog[]> {
  return harness.db.select().from(messageLog).orderBy(asc(messageLog.createdAt));
}

async function statusOf(id: string): Promise<string> {
  const [row] = await harness.db.select().from(messageLog).where(eq(messageLog.id, id));
  if (!row) throw new Error('the row vanished');
  return row.status;
}

function confirmJobs() {
  return harness.enqueued.filter((job) => job.queue === 'message.confirm');
}

describe('arming the confirmation', () => {
  it('schedules a confirmation one delivery wait after an alert is sent', async () => {
    const alert = await queueAlert();

    await runMessageSend(harness.deps, { messageId: alert.id });

    expect(confirmJobs()).toHaveLength(1);
    expect(confirmJobs()[0]?.payload).toEqual({ messageId: alert.id });
    expect(confirmJobs()[0]?.options?.startAfter).toEqual(
      new Date(NOW.getTime() + harness.config.deliveryWaitMin * 60_000),
    );
  });

  it('brings the Voice Confirmation forward when a Check-in prompt is not delivered', async () => {
    // `SPEC.md` Reliability 2: an unconfirmed Check-in prompt skips straight to
    // the Voice Confirmation. It never climbs the alert ladder, because the
    // Check-in ladder already ends in a Monitor alert.
    const active = await underwayWithPromptedCheckIn();

    await runMessageSend(harness.deps, { messageId: active.promptId });
    harness.clock.advanceMinutes(harness.config.deliveryWaitMin);
    await runMessageConfirm(harness.deps, { messageId: active.promptId });

    const windows = harness.enqueued.filter((job) => job.queue === 'checkin.window');
    expect(windows).toHaveLength(1);
    expect(windows[0]?.payload).toEqual({ checkInId: active.checkInId });

    // No SMS retry, no second alert path, no email.
    expect(await rows()).toHaveLength(1);
    expect(harness.mailer.sent).toEqual([]);
  });

  it('brings nothing forward when the Traveller answered anyway', async () => {
    const active = await underwayWithPromptedCheckIn();
    await runMessageSend(harness.deps, { messageId: active.promptId });
    await harness.db
      .update(checkIn)
      .set({ state: 'confirmed', repliedAt: NOW })
      .where(eq(checkIn.id, active.checkInId));

    harness.clock.advanceMinutes(harness.config.deliveryWaitMin);
    await runMessageConfirm(harness.deps, { messageId: active.promptId });

    expect(harness.enqueued.filter((job) => job.queue === 'checkin.window')).toEqual([]);
  });

  it('arms nothing for a text that is not an alert or a Check-in prompt', async () => {
    const confirmation = await insertOutbound(
      harness.db,
      {
        companyId: fixture.company.id,
        personId: fixture.traveller.id,
        purpose: 'start_confirmation',
        body: 'Waycheck: Journey started.',
        dedupeKey: 'start_confirmation:test',
      },
      NOW,
    );
    if (!confirmation) throw new Error('fixture: the insert returned no row');

    await runMessageSend(harness.deps, { messageId: confirmation.id });

    expect(confirmJobs()).toEqual([]);
  });

  it('arms a confirmation for a Check-in prompt, which is tracked for its own reason', async () => {
    const active = await underwayWithPromptedCheckIn();

    await runMessageSend(harness.deps, { messageId: active.promptId });

    expect(confirmJobs()).toHaveLength(1);
    expect(confirmJobs()[0]?.payload).toEqual({ messageId: active.promptId });
  });
});

describe('the Fallback list', () => {
  /** Adds a person and puts them at `position` on the Monitor list; position 1 is the Monitor. */
  async function addFallback(
    position = 2,
  ): Promise<{ readonly id: string; readonly phone: string }> {
    const phone = `+1403555020${String(position)}`;
    const [extra] = await harness.db
      .insert(person)
      .values({
        companyId: fixture.company.id,
        name: `Frankie Fallback ${String(position)}`,
        phone,
        role: 'monitor',
        consent: 'granted',
      })
      .returning();
    if (!extra) throw new Error('fixture: the person insert returned no row');

    await harness.db
      .insert(fallback)
      .values({ companyId: fixture.company.id, personId: extra.id, position });

    return { id: extra.id, phone };
  }

  /** Sends one attempt and lets its delivery wait expire unconfirmed. */
  async function exhaust(messageId: string): Promise<void> {
    await runMessageSend(harness.deps, { messageId });
    harness.clock.advanceMinutes(harness.config.deliveryWaitMin);
    await runMessageConfirm(harness.deps, { messageId });
  }

  it('tries the next person after the Monitor has had all three channels', async () => {
    const frankie = await addFallback();
    const alert = await queueAlert();

    // The Monitor: the text, the SMS retry, then the call.
    await exhaust(alert.id);
    await exhaust((await rows())[1]?.id ?? '');
    await exhaust((await rows())[2]?.id ?? '');

    const toFallback = (await rows())[3];
    expect(toFallback?.dedupeKey).toBe(`${alert.dedupeKey ?? ''}:f1`);
    expect(toFallback?.personId).toBe(frankie.id);
    expect(toFallback?.channel).toBe('sms');
    expect(toFallback?.body).toBe(alert.body);
    // Not the operator yet: a person who has not been tried is still a chance.
    expect(harness.mailer.sent).toEqual([]);

    await runMessageSend(harness.deps, { messageId: toFallback?.id ?? '' });
    expect(harness.gateway.sent.at(-1)?.to).toBe(frankie.phone);
  });

  it('reaches the Undelivered Alert only once every person and channel has failed', async () => {
    await addFallback();
    const alert = await queueAlert();

    // Two people, three channels each.
    for (const index of [0, 1, 2, 3, 4, 5]) {
      await exhaust((await rows())[index]?.id ?? '');
    }

    expect(await rows()).toHaveLength(6);
    expect(alert.dedupeKey).not.toBeNull();
    expect(harness.mailer.sent).toHaveLength(1);
    expect(harness.mailer.sent[0]?.subject).toContain('UNDELIVERED ALERT');
  });

  it('ends the ladder and tells the operator when the list is emptied mid-ladder', async () => {
    await addFallback();
    const alert = await queueAlert();
    await exhaust(alert.id);
    await exhaust((await rows())[1]?.id ?? '');

    // The Fallback is removed between the call and the escalation that would
    // have reached them, so there is no longer anybody to try.
    await harness.db.delete(fallback);

    await exhaust((await rows())[2]?.id ?? '');

    expect(await rows()).toHaveLength(3);
    expect(harness.mailer.sent).toHaveLength(1);
  });

  // protects: `SPEC.md` Company configuration: an Admin may move someone else to the top of the Monitor list while a Journey is underway; that Journey's alert still goes to the Monitor it was declared with, then to everyone else once each
  // fails_when: the Journey's own Monitor is alerted a second time as if they were a Fallback, or the person moved to the top is never tried
  // no_claim: does not prove a text reaches a phone (FakeGateway stands in for Twilio)
  it("skips the Journey's own Monitor when the list was reordered during the Journey", async () => {
    const frankie = await addFallback();
    const active = await underwayJourney();
    // Declared with Morgan as Monitor; an Admin then moves Frankie to the top.
    await reorderList(harness.db, fixture.company.id, 'monitor', [frankie.id, fixture.monitor.id]);
    const alert = await queueAlert('monitor_alert_missed_checkin', active.id);

    // Morgan, the Journey's own Monitor: the text, the SMS retry, then the call.
    for (const index of [0, 1, 2]) {
      await exhaust((await rows())[index]?.id ?? '');
    }

    const toFrankie = (await rows())[3];
    expect(toFrankie?.dedupeKey).toBe(`${alert.dedupeKey ?? ''}:f1`);
    expect(toFrankie?.personId).toBe(frankie.id);

    // Frankie's three channels, then the operator: nobody is alerted twice.
    for (const index of [3, 4, 5]) {
      await exhaust((await rows())[index]?.id ?? '');
    }

    const all = await rows();
    expect(all).toHaveLength(6);
    expect(all.filter((row) => row.personId === fixture.monitor.id)).toHaveLength(3);
    expect(harness.mailer.sent).toHaveLength(1);
  });
});

describe('a confirmed alert', () => {
  it('escalates no further once a delivered receipt has arrived', async () => {
    const alert = await queueAlert();
    await runMessageSend(harness.deps, { messageId: alert.id });
    const sid = harness.gateway.sent[0]?.providerSid;
    if (!sid) throw new Error('the gateway recorded no send');
    await recordDeliveryReceipt(harness.db, sid, 'delivered', null, NOW);

    harness.clock.advanceMinutes(harness.config.deliveryWaitMin);
    await runMessageConfirm(harness.deps, { messageId: alert.id });

    expect(await rows()).toHaveLength(1);
    expect(harness.mailer.sent).toEqual([]);
    expect(await statusOf(alert.id)).toBe('delivered');
  });
});

describe('an unconfirmed alert', () => {
  it('is marked undelivered and retried once by SMS', async () => {
    const alert = await queueAlert();
    await runMessageSend(harness.deps, { messageId: alert.id });

    harness.clock.advanceMinutes(harness.config.deliveryWaitMin);
    await runMessageConfirm(harness.deps, { messageId: alert.id });

    expect(await statusOf(alert.id)).toBe('undelivered');

    const all = await rows();
    expect(all).toHaveLength(2);
    expect(all[1]?.dedupeKey).toBe(`${alert.dedupeKey ?? ''}:retry`);
    expect(all[1]?.status).toBe('pending');
    expect(all[1]?.body).toBe(alert.body);

    // The retry is queued to send, and its own confirmation is armed.
    expect(harness.enqueued.filter((job) => job.queue === 'message.send')).toHaveLength(1);
    expect(confirmJobs()).toHaveLength(2);
    expect(harness.mailer.sent).toEqual([]);
  });

  it('switches to a voice call when the SMS retry is not confirmed either', async () => {
    const alert = await queueAlert();
    await runMessageSend(harness.deps, { messageId: alert.id });
    harness.clock.advanceMinutes(harness.config.deliveryWaitMin);
    await runMessageConfirm(harness.deps, { messageId: alert.id });

    const retry = (await rows())[1];
    if (!retry) throw new Error('no retry row was created');
    await runMessageSend(harness.deps, { messageId: retry.id });
    harness.clock.advanceMinutes(harness.config.deliveryWaitMin);
    await runMessageConfirm(harness.deps, { messageId: retry.id });

    const voice = (await rows())[2];
    expect(voice?.dedupeKey).toBe(`${alert.dedupeKey ?? ''}:retry:voice`);
    expect(voice?.channel).toBe('voice');
    expect(voice?.body).toBe(alert.body);
    // Not the operator yet: a Monitor whose phone drops texts may answer a ring.
    expect(harness.mailer.sent).toEqual([]);

    // The voice row goes out as a call, not a text.
    await runMessageSend(harness.deps, { messageId: voice?.id ?? '' });
    expect(harness.gateway.calls).toHaveLength(1);
    expect(harness.gateway.calls[0]?.to).toBe(fixture.monitor.phone);
    expect(harness.gateway.calls[0]?.twimlUrl).toContain(`messageId=${voice?.id ?? ''}`);
    // Two texts, one call: the alert and its SMS retry.
    expect(harness.gateway.sent).toHaveLength(2);
  });

  it('escalates to the Undelivered Alert only once the call is unconfirmed too', async () => {
    const alert = await queueAlert();
    await runMessageSend(harness.deps, { messageId: alert.id });
    harness.clock.advanceMinutes(harness.config.deliveryWaitMin);
    await runMessageConfirm(harness.deps, { messageId: alert.id });

    const retry = (await rows())[1];
    if (!retry) throw new Error('no retry row was created');
    await runMessageSend(harness.deps, { messageId: retry.id });
    harness.clock.advanceMinutes(harness.config.deliveryWaitMin);
    await runMessageConfirm(harness.deps, { messageId: retry.id });

    const voice = (await rows())[2];
    if (!voice) throw new Error('no voice row was created');
    await runMessageSend(harness.deps, { messageId: voice.id });
    harness.clock.advanceMinutes(harness.config.deliveryWaitMin);
    await runMessageConfirm(harness.deps, { messageId: voice.id });

    expect(await statusOf(voice.id)).toBe('undelivered');
    // Three attempts, then the operator. No fourth.
    expect(await rows()).toHaveLength(3);

    expect(harness.mailer.sent).toHaveLength(1);
    const email = harness.mailer.sent[0];
    expect(email?.to).toBe(OPERATOR);
    expect(email?.subject).toContain('UNDELIVERED ALERT');
    // The operator must be able to act by hand, so the unmasked number and the
    // words that never arrived are both in the body.
    expect(email?.text).toContain(fixture.monitor.phone);
    expect(email?.text).toContain('did not answer check-in 1');

    expect(
      harness.logs.some(
        (line) =>
          line.level === 'error' &&
          line.msg === 'UNDELIVERED ALERT: a safety alert reached nobody',
      ),
    ).toBe(true);
  });

  it('escalates immediately when a receipt already said undelivered', async () => {
    const alert = await queueAlert();
    await runMessageSend(harness.deps, { messageId: alert.id });
    const sid = harness.gateway.sent[0]?.providerSid;
    if (!sid) throw new Error('the gateway recorded no send');
    await recordDeliveryReceipt(harness.db, sid, 'undelivered', 'Twilio error 30006', NOW);

    harness.clock.advanceMinutes(harness.config.deliveryWaitMin);
    await runMessageConfirm(harness.deps, { messageId: alert.id });

    const all = await rows();
    expect(all).toHaveLength(2);
    expect(all[1]?.dedupeKey).toBe(`${alert.dedupeKey ?? ''}:retry`);
    // The receipt's own error is preserved: it says why, and the wait did not.
    expect(all[0]?.error).toBe('Twilio error 30006');
  });

  it('still records the failure when no operator address is configured', async () => {
    harness = createHarness(NOW);
    await truncateAll(harness.db);
    fixture = await seedFixture(harness.db);

    const alert = await queueAlert();

    // The whole ladder: the alert, the SMS retry, then the call.
    for (const index of [0, 1, 2]) {
      const row = (await rows())[index];
      if (!row) throw new Error(`no row at rung ${String(index)}`);
      await runMessageSend(harness.deps, { messageId: row.id });
      harness.clock.advanceMinutes(harness.config.deliveryWaitMin);
      await runMessageConfirm(harness.deps, { messageId: row.id });
    }

    expect(await rows()).toHaveLength(3);
    expect(alert.dedupeKey).not.toBeNull();
    expect(harness.mailer.sent).toEqual([]);
    const errors = harness.logs.filter((line) => line.level === 'error').map((line) => line.msg);
    expect(errors).toContain('UNDELIVERED ALERT: a safety alert reached nobody');
    expect(errors).toContain(
      'the Undelivered Alert was not emailed: no Admin and no OPERATOR_EMAIL to send it to',
    );
  });

  it('judges nothing while the send is still in flight', async () => {
    const alert = await queueAlert();

    // Never sent: the row is still `pending`, so the wait has not started.
    await runMessageConfirm(harness.deps, { messageId: alert.id });

    expect(await rows()).toHaveLength(1);
    expect(await statusOf(alert.id)).toBe('pending');
    expect(harness.mailer.sent).toEqual([]);
  });

  it('runs twice without escalating twice', async () => {
    const alert = await queueAlert();
    await runMessageSend(harness.deps, { messageId: alert.id });
    harness.clock.advanceMinutes(harness.config.deliveryWaitMin);

    await runMessageConfirm(harness.deps, { messageId: alert.id });
    await runMessageConfirm(harness.deps, { messageId: alert.id });

    // Invariant 3: the dedupe key on the retry row makes the second run a no-op.
    expect(await rows()).toHaveLength(2);
    expect(harness.enqueued.filter((job) => job.queue === 'message.send')).toHaveLength(1);
  });

  it('throws for a message that does not exist rather than passing quietly', async () => {
    await expect(
      runMessageConfirm(harness.deps, { messageId: '00000000-0000-4000-8000-000000000000' }),
    ).rejects.toThrow(/does not exist/);
  });
});

describe('the Undelivered Alert reaches every Admin', () => {
  /** Seeds the Console members the alert is emailed to. Each member is one row of auth_member. */
  async function seedMembers(
    members: readonly { readonly email: string; readonly role: string; readonly organizationId: string }[],
  ): Promise<void> {
    await harness.db.insert(authOrganization).values([
      { id: fixture.company.id, name: 'Test Co', slug: 'test-co', createdAt: NOW },
      { id: 'other-co', name: 'Other Co', slug: 'other-co', createdAt: NOW },
    ]);
    for (const [index, member] of members.entries()) {
      const userId = `auth-member-${String(index)}`;
      await harness.db.insert(authUser).values({
        id: userId,
        name: member.email,
        email: member.email,
        emailVerified: true,
        createdAt: NOW,
        updatedAt: NOW,
      });
      await harness.db.insert(authMember).values({
        id: `member-${String(index)}`,
        organizationId: member.organizationId,
        userId,
        role: member.role,
        createdAt: NOW,
      });
    }
  }

  /** The alert through every rung, the send then the confirmation, each left unconfirmed. */
  async function escalateToUndelivered(): Promise<void> {
    await queueAlert();
    for (const index of [0, 1, 2]) {
      const row = (await rows())[index];
      if (!row) throw new Error(`no row at rung ${String(index)}`);
      await runMessageSend(harness.deps, { messageId: row.id });
      harness.clock.advanceMinutes(harness.config.deliveryWaitMin);
      await runMessageConfirm(harness.deps, { messageId: row.id });
    }
  }

  // protects: each Admin of the Company gets the Undelivered Alert once, and the operator gets it once
  // fails_when: an Admin is left out, the Monitor is emailed, or another Company's Admin is emailed
  // no_claim: does not prove the email leaves the host (LogMailer records it)
  it('emails the Company Admins and the operator once each, and nobody else', async () => {
    await seedMembers([
      { email: 'a@example.com', role: 'admin', organizationId: fixture.company.id },
      { email: 'b@example.com', role: 'admin', organizationId: fixture.company.id },
      { email: 'monitor@example.com', role: 'monitor', organizationId: fixture.company.id },
      { email: 'other@example.com', role: 'admin', organizationId: 'other-co' },
    ]);

    await escalateToUndelivered();

    expect(harness.mailer.sent.map((m) => m.to).sort()).toEqual([
      'a@example.com',
      'b@example.com',
      OPERATOR,
    ]);
  });

  // protects: an operator who is also an Admin is emailed once, not twice
  // fails_when: the same address gets two copies of the alert
  // no_claim: does not cover address case beyond lower-casing at the query
  it('emails an address that is both an Admin and the operator once', async () => {
    await seedMembers([{ email: OPERATOR, role: 'admin', organizationId: fixture.company.id }]);

    await escalateToUndelivered();

    expect(harness.mailer.sent.map((m) => m.to)).toEqual([OPERATOR]);
  });
});
