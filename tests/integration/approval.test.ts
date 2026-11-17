import { and, eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';

import { findApprovalById, insertPendingApproval } from '@/server/db/repo/approval';
import { insertArrivalExtension } from '@/server/db/repo/arrival-extension';
import {
  approval,
  authUser,
  fallback,
  journey,
  messageLog,
  person,
  type Approval,
  type Journey,
  type MessageLog,
  type Person,
} from '@/server/db/schema';
import { approvalAnswerAck, approvalReprompt } from '@/server/domain/messages';
import { askApprover } from '@/server/approval-flow';
import { findList } from '@/server/db/repo/person';
import { handleInbound } from '@/server/inbound/handle-inbound';
import { runApprovalTimeout } from '@/server/jobs/handlers/approval-timeout';
import type { PendingJob } from '@/server/jobs/queues';

import { createHarness, seedFixture, truncateAll, type Fixture, type Harness } from './support/harness';

/**
 * card:
 *   protects: Approval by text. An Approver asked about an Arrival Extension
 *     answers YES or NO; silence moves on to the next Approver and, past the
 *     last, denies it; the Monitor is told either way. The decision is
 *     recorded once, however an answer and a timeout interleave
 *   fails_when: a late or repeated text flips a decided Approval, an Approver
 *     who was never asked can decide, a timeout asks the wrong person, or an
 *     Approval stays pending after the Journey closes
 *   no_claim: does not prove a text reaches a phone (FakeGateway), the Console
 *     route that opens the Approval, or real pg-boss scheduling
 */

const START = new Date('2026-07-15T16:00:00.000Z');
const FIRST = '+14035550104';
const SECOND = '+14035550105';

let harness: Harness;
let fixture: Fixture;
let alex: Person;
let pat: Person;
let underway: Journey;
let sid = 0;

beforeEach(async () => {
  harness = createHarness(START);
  await truncateAll(harness.db);
  fixture = await seedFixture(harness.db);
  sid = 0;

  const approvers = await harness.db
    .insert(person)
    .values([
      { companyId: fixture.company.id, name: 'Alex Approver', phone: FIRST, role: 'approver', consent: 'granted' },
      { companyId: fixture.company.id, name: 'Pat Approver', phone: SECOND, role: 'approver', consent: 'granted' },
    ])
    .returning();
  alex = approvers.find((p) => p.phone === FIRST)!;
  pat = approvers.find((p) => p.phone === SECOND)!;
  await harness.db.insert(fallback).values([
    { companyId: fixture.company.id, ladder: 'approver', personId: alex.id, position: 1 },
    { companyId: fixture.company.id, ladder: 'approver', personId: pat.id, position: 2 },
  ]);

  await harness.db.insert(authUser).values({
    id: 'auth-monitor',
    name: 'Morgan Monitor',
    email: 'monitor@example.com',
    emailVerified: true,
    createdAt: START,
    updatedAt: START,
  });

  const [row] = await harness.db
    .insert(journey)
    .values({
      companyId: fixture.company.id,
      travellerId: fixture.traveller.id,
      monitorId: fixture.monitor.id,
      state: 'underway',
      startPoint: 'Calgary',
      destination: 'Red Deer',
      plannedDeparture: START,
      expectedArrival: new Date(START.getTime() + 180 * 60_000),
      handsFree: true,
      startedAt: START,
      lastInboundAt: START,
      createdAt: START,
      updatedAt: START,
      riskScore: 5,
    })
    .returning();
  underway = row!;
});

/** An extension to 5 h with an Approval open and the first Approver asked, as the Console route leaves it. */
async function openApproval(): Promise<Approval> {
  const extension = await insertArrivalExtension(
    harness.db,
    {
      journeyId: underway.id,
      seq: 1,
      requestedByUserId: 'auth-monitor',
      previousArrival: new Date(START.getTime() + 180 * 60_000),
      newArrival: new Date(START.getTime() + 300 * 60_000),
      reason: 'Traffic at Airdrie',
      riskScoreBefore: 5,
      riskScoreAfter: 6,
    },
    START,
  );
  const pending = await insertPendingApproval(
    harness.db,
    { companyId: fixture.company.id, journeyId: underway.id, arrivalExtensionId: extension.id },
    START,
  );
  const jobs: PendingJob[] = [];
  const list = await findList(harness.db, fixture.company.id, 'approver');
  await askApprover(
    { exec: harness.db, jobs, now: START, config: harness.config, log: harness.log },
    pending,
    list[0]!,
  );
  return (await findApprovalById(harness.db, pending.id))!;
}

async function textFrom(phone: string, body: string) {
  sid += 1;
  return handleInbound(harness.deps, {
    to: fixture.company.smsNumber,
    from: phone,
    body,
    providerSid: `SMA${String(sid).padStart(4, '0')}`,
  });
}

async function outbound(purpose: string): Promise<readonly MessageLog[]> {
  return harness.db
    .select()
    .from(messageLog)
    .where(and(eq(messageLog.direction, 'outbound'), eq(messageLog.purpose, purpose)));
}

async function reread(id: string): Promise<Approval> {
  return (await findApprovalById(harness.db, id))!;
}

describe('an Approver answers', () => {
  // protects: YES approves, tells the Monitor, thanks the Approver, and ties the reply to the Journey
  // fails_when: the state, the decider, either text or the inbound link is missing
  // no_claim: does not cover the Console route that opened the Approval
  it('approves on YES', async () => {
    const pending = await openApproval();
    expect(await outbound('approval_request')).toHaveLength(1);

    const result = await textFrom(FIRST, 'yes');
    expect(result).toEqual({ handled: true });

    const after = await reread(pending.id);
    expect(after).toMatchObject({ state: 'approved', decidedByPersonId: alex.id });
    expect(after.decidedAt).not.toBeNull();

    const [notice] = await outbound('monitor_extension_approved');
    expect(notice).toMatchObject({ personId: fixture.monitor.id, journeyId: underway.id });
    expect(notice?.body).toContain('Alex Approver approved Taylor Traveller');
    const [ack] = await outbound('approval_answer_ack');
    expect(ack?.personId).toBe(alex.id);
    expect(ack?.body).toBe(
      approvalAnswerAck({
        approved: true,
        travellerName: 'Taylor Traveller',
        newArrival: new Date(START.getTime() + 300 * 60_000),
        zone: fixture.company.timeZone,
        monitorName: fixture.monitor.name,
      }),
    );
    const [inbound] = await harness.db
      .select()
      .from(messageLog)
      .where(and(eq(messageLog.direction, 'inbound'), eq(messageLog.personId, alex.id)));
    expect(inbound?.journeyId).toBe(underway.id);
  });

  // protects: NO denies, records why, and alerts the Monitor to call
  // fails_when: a NO leaves the Approval pending or sends no alert
  // no_claim: does not say the extension is undone; it is not
  it('denies on NO and alerts the Monitor', async () => {
    const pending = await openApproval();
    await textFrom(FIRST, 'NO');

    expect(await reread(pending.id)).toMatchObject({ state: 'denied', denialCause: 'approver_no' });
    const [alert] = await outbound('monitor_alert_extension_denied');
    expect(alert).toMatchObject({ personId: fixture.monitor.id });
    expect(alert?.body).toContain('Alex Approver did not approve');
    expect(alert?.body).toContain(fixture.traveller.phone);
  });

  // protects: an unclear reply gets one reminder and leaves the Approval open
  // fails_when: it decides, or sends nothing
  // no_claim: does not cover repeated unclear replies
  it('reminds once on an unclear reply and stays pending', async () => {
    const pending = await openApproval();
    await textFrom(FIRST, 'maybe?');

    expect((await reread(pending.id)).state).toBe('pending');
    const [reprompt, ...extra] = await outbound('approval_reprompt');
    expect(extra).toHaveLength(0);
    expect(reprompt?.body).toBe(
      approvalReprompt({
        travellerName: 'Taylor Traveller',
        newArrival: new Date(START.getTime() + 300 * 60_000),
        zone: fixture.company.timeZone,
      }),
    );
  });

  // protects: an Approver with nothing waiting is not mistaken for a Traveller and gets no reply
  // fails_when: the text is handled, or a reply is queued
  // no_claim: does not cover Monitors, who keep not_a_traveller
  it('ignores an Approver text when nothing is pending', async () => {
    const result = await textFrom(FIRST, 'YES');
    expect(result).toEqual({ handled: false, reason: 'no_pending_approval' });
    expect(await outbound('approval_answer_ack')).toHaveLength(0);
  });

  // protects: an Approver who was never asked cannot decide
  // fails_when: Pat's YES approves while only Alex was asked
  // no_claim: does not cover an Approver asked earlier (see the late YES test)
  it('ignores a YES from an Approver who was never asked', async () => {
    const pending = await openApproval();
    const result = await textFrom(SECOND, 'YES');

    expect(result).toEqual({ handled: false, reason: 'no_pending_approval' });
    expect((await reread(pending.id)).state).toBe('pending');
  });
});

describe('approval.timeout', () => {
  // protects: silence moves on to the next Approver, once, and arms the next timeout
  // fails_when: the wrong person is asked, the key is wrong, or no further timeout is armed
  // no_claim: does not cover real scheduling
  it('asks position 2 after the first timeout', async () => {
    const pending = await openApproval();
    harness.clock.advanceMinutes(harness.config.approvalTimeoutMin);
    await runApprovalTimeout(harness.deps, { approvalId: pending.id, position: 1 });

    const after = await reread(pending.id);
    expect(after).toMatchObject({ state: 'pending', askedPosition: 2, askedPersonId: pat.id });
    const requests = await outbound('approval_request');
    expect(requests.map((r) => r.dedupeKey).sort()).toEqual([
      `approval_request:${pending.id}:p1`,
      `approval_request:${pending.id}:p2`,
    ]);
    expect(
      harness.enqueued.filter((j) => j.queue === 'approval.timeout').map((j) => j.payload),
    ).toEqual([{ approvalId: pending.id, position: 2 }]);
  });

  // protects: with nobody left, the extension is recorded as denied by timeout and the Monitor is alerted
  // fails_when: the Approval stays pending forever, or the cause is wrong
  // no_claim: does not undo the extension
  it('denies after the last Approver stays silent', async () => {
    const pending = await openApproval();
    await runApprovalTimeout(harness.deps, { approvalId: pending.id, position: 1 });
    await runApprovalTimeout(harness.deps, { approvalId: pending.id, position: 2 });

    expect(await reread(pending.id)).toMatchObject({
      state: 'denied',
      denialCause: 'timeout',
      decidedByPersonId: null,
    });
    const [alert, ...extra] = await outbound('monitor_alert_extension_denied');
    expect(extra).toHaveLength(0);
    expect(alert?.body).toContain('no Approver answered');
  });

  // protects: a timer that fires after the answer, or for an earlier Approver, does nothing
  // fails_when: a stale job asks again or flips a decision
  // no_claim: does not cover two jobs running at the same instant
  it('does nothing when stale', async () => {
    const pending = await openApproval();
    await runApprovalTimeout(harness.deps, { approvalId: pending.id, position: 2 });
    expect((await reread(pending.id)).askedPosition).toBe(1);

    await textFrom(FIRST, 'YES');
    await runApprovalTimeout(harness.deps, { approvalId: pending.id, position: 1 });
    expect((await reread(pending.id)).state).toBe('approved');
    expect(await outbound('monitor_alert_extension_denied')).toHaveLength(0);
  });

  // protects: an Approver asked earlier still counts if they answer late
  // fails_when: the YES from position 1 is ignored after position 2 was asked
  // no_claim: does not say which answer wins when both Approvers answer
  it('accepts a late YES from the first Approver', async () => {
    const pending = await openApproval();
    await runApprovalTimeout(harness.deps, { approvalId: pending.id, position: 1 });
    await textFrom(FIRST, 'YES');

    expect(await reread(pending.id)).toMatchObject({ state: 'approved', decidedByPersonId: alex.id });
  });
});

describe('a Journey that closes', () => {
  // protects: ARRIVED while an Approval is open leaves nothing to approve
  // fails_when: the Approval stays pending, so an Approver is asked about a finished Journey
  // no_claim: does not cover a Monitor close from the Console (journey-actions.test.ts)
  it('withdraws a pending Approval on ARRIVED', async () => {
    const pending = await openApproval();
    harness.clock.advanceMinutes(120);
    await handleInbound(harness.deps, {
      to: fixture.company.smsNumber,
      from: fixture.traveller.phone,
      body: 'ARRIVED',
      providerSid: 'SMT0001',
    });

    expect((await reread(pending.id)).state).toBe('withdrawn');
    const rows = await harness.db.select().from(approval).where(eq(approval.id, pending.id));
    expect(rows[0]?.decidedAt).not.toBeNull();
  });
});
