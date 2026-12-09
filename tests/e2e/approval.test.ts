import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { extendArrival } from '@/server/console/journey-actions';
import { findApprovalById } from '@/server/db/repo/approval';
import { readLiveBoard } from '@/server/db/repo/live-board';
import { upsertDeclaredCondition } from '@/server/db/repo/declared-condition';
import {
  approval,
  authUser,
  checkIn,
  fallback,
  journey,
  messageLog,
  person,
  type Approval,
} from '@/server/db/schema';
import { handleInbound } from '@/server/inbound/handle-inbound';
import { startBoss, type BossHandle, type HandlerRegistry } from '@/server/jobs/boss';
import { createRegistry } from '@/server/jobs/registry';
import type { QueueName } from '@/server/jobs/queues';

import {
  createHarness,
  seedFixture,
  testDbUrl,
  truncateAll,
  type Fixture,
  type Harness,
} from '../integration/support/harness';

/**
 * card:
 *   protects: Approval by text, end to end on real pg-boss. An Arrival Extension
 *     asks the first Approver through the queue; YES or NO from that Approver is
 *     recorded once and the Monitor is told; silence climbs to the second
 *     Approver and, past the last, denies by timeout. The Live Board shows the
 *     same state the Approver saw
 *   fails_when: an Approver is texted but the text is never sent, the timeout
 *     job is not armed or asks the wrong person, a late timeout changes a
 *     decided Approval, or the Board disagrees with the Approval row
 *   no_claim: does not prove a text reaches a phone (FakeGateway stands in for
 *     Twilio), does not cover an Approver answering from a Console card, and
 *     does not prove pg-boss's polling: each job is run once, when the test
 *     asks for it
 */

/** 10:00 in America/Edmonton. In the past, so every queued job is due in database time. */
const START = new Date('2026-07-15T16:00:00.000Z');
const FIRST = '+14035550104';
const SECOND = '+14035550105';
const MS_PER_MINUTE = 60_000;

let harness: Harness;
let fixture: Fixture;
let boss: BossHandle;
let registry: HandlerRegistry;
let underwayId: string;
let firstApprover: string;
let secondApprover: string;
let sid = 0;

beforeEach(async () => {
  harness = createHarness(START);
  await truncateAll(harness.db);
  fixture = await seedFixture(harness.db);
  sid = 0;

  boss = await startBoss({ connectionString: testDbUrl(), log: harness.log });
  // truncateAll leaves pg-boss's own queue alone; a job from an earlier test would run against deleted rows.
  await harness.db.execute(sql`truncate table pgboss.job`);
  registry = createRegistry({ ...harness.deps, enqueue: boss.enqueue });

  const approvers = await harness.db
    .insert(person)
    .values([
      { companyId: fixture.company.id, name: 'Alex Approver', phone: FIRST, role: 'approver', consent: 'granted' },
      { companyId: fixture.company.id, name: 'Pat Approver', phone: SECOND, role: 'approver', consent: 'granted' },
    ])
    .returning();
  const alex = approvers.find((p) => p.phone === FIRST)!;
  const pat = approvers.find((p) => p.phone === SECOND)!;
  firstApprover = alex.id;
  secondApprover = pat.id;
  await harness.db.insert(fallback).values([
    { companyId: fixture.company.id, ladder: 'approver', personId: alex.id, position: 1 },
    { companyId: fixture.company.id, ladder: 'approver', personId: secondApprover, position: 2 },
  ]);

  await harness.db.insert(authUser).values({
    id: 'auth-monitor',
    name: 'Morgan Monitor',
    email: 'monitor@example.com',
    emailVerified: true,
    createdAt: START,
    updatedAt: START,
  });

  underwayId = await underwayJourney();
});

afterEach(async () => {
  await boss.stop();
});

/** An underway 3 h Journey started at 10:00, scoring 5, with its two Check-ins. Mirrors underwayJourney in journey-actions.test.ts. */
async function underwayJourney(): Promise<string> {
  const at = (minutes: number) => new Date(START.getTime() + minutes * MS_PER_MINUTE);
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
      expectedArrival: at(180),
      handsFree: true,
      declaredWeather: 'snow',
      declaredRoad: 'snow',
      nightTravel: 'no',
      phoneCoverage: 'unsure',
      riskScore: 5,
      startedAt: START,
      lastInboundAt: START,
      createdAt: START,
      updatedAt: START,
    })
    .returning();
  await upsertDeclaredCondition(harness.db, row!.id, { minutesSlept: 480, physicalCondition: 1, mentalCondition: 1 }, START);
  await harness.db.insert(checkIn).values(
    [60, 120].map((m, i) => ({
      journeyId: row!.id,
      seq: i + 1,
      total: 2,
      dueAt: at(m),
      createdAt: START,
      updatedAt: START,
    })),
  );
  return row!.id;
}

/** Runs the next job due on one queue, as a worker fetching one job would. */
async function step(queue: QueueName): Promise<number> {
  return boss.runDue(queue, registry[queue], 1);
}

/** Sends every queued text. The worker does this continuously. */
async function deliver(): Promise<void> {
  let ran = 0;
  do {
    ran = await boss.runDue('message.send', registry['message.send'], 1);
  } while (ran > 0);
}

/** The Monitor's Arrival Extension, through the Console action, with its jobs written to pg-boss. */
async function extendTo(arrivalText: string) {
  return extendArrival(
    { ...harness.deps, enqueue: boss.enqueue },
    {
      companyId: fixture.company.id,
      journeyId: underwayId,
      userId: 'auth-monitor',
      arrivalText,
      reason: 'Traffic at Airdrie',
    },
  );
}

/** One inbound text from an Approver, routed exactly as the Twilio webhook will. */
async function textFrom(phone: string, body: string) {
  sid += 1;
  return handleInbound({ ...harness.deps, enqueue: boss.enqueue }, {
    to: fixture.company.smsNumber,
    from: phone,
    body,
    providerSid: `SM-approval-${String(sid).padStart(3, '0')}`,
  });
}

/** The one Approval the Journey opened. */
async function approvalRow(): Promise<Approval> {
  const [found] = await harness.db.select().from(approval).where(eq(approval.journeyId, underwayId));
  return (await findApprovalById(harness.db, found!.id))!;
}

async function outbound(purpose: string) {
  return harness.db
    .select()
    .from(messageLog)
    .where(eq(messageLog.purpose, purpose));
}

describe('the Approver reply path, on real pg-boss', () => {
  // protects: YES approves once, tells the Monitor, acknowledges the Approver, and leaves the timeout that fires afterwards with nothing to do
  // fails_when: the Approval is not approved, the Monitor or Approver is not texted, the Board disagrees, or the late timeout changes the row
  // no_claim: does not cover the Console card an Approver could answer from
  it('YES approves, and a later timeout changes nothing', async () => {
    const outcome = await extendTo('14:30');
    expect(outcome).toMatchObject({ kind: 'extended', approval: { state: 'pending', denialCause: null } });
    await deliver();

    const requests = await outbound('approval_request');
    expect(requests.map((m) => m.personId)).toEqual([firstApprover]);
    expect((await readLiveBoard(harness.db, START, fixture.company.id)).rows[0]?.approvalState).toBe('pending');

    expect(await textFrom(FIRST, 'YES')).toEqual({ handled: true });
    await deliver();

    expect(await approvalRow()).toMatchObject({ state: 'approved', decidedByPersonId: firstApprover });
    expect(await outbound('monitor_extension_approved')).toHaveLength(1);
    expect(await outbound('approval_answer_ack')).toHaveLength(1);
    expect((await readLiveBoard(harness.db, START, fixture.company.id)).rows[0]?.approvalState).toBe('approved');

    expect(await step('approval.timeout')).toBe(1);
    expect(await approvalRow()).toMatchObject({ state: 'approved', denialCause: null });
  });

  // protects: NO denies once by the Approver's word, and the Monitor is alerted to call the Traveller
  // fails_when: NO leaves the Approval pending, the cause is wrong, or no alert goes to the Monitor
  // no_claim: does not undo the extension
  it('NO denies, and the Monitor is alerted', async () => {
    await extendTo('14:30');
    await deliver();

    expect(await textFrom(FIRST, 'NO')).toEqual({ handled: true });
    await deliver();

    expect(await approvalRow()).toMatchObject({ state: 'denied', denialCause: 'approver_no' });
    expect(await outbound('monitor_alert_extension_denied')).toHaveLength(1);
    expect((await readLiveBoard(harness.db, START, fixture.company.id)).rows[0]?.approvalState).toBe('denied');
  });

  // protects: silence moves to the second Approver, and silence from the last one denies by timeout
  // fails_when: the second Approver is not asked, the first timeout does not ask them, or the last timeout does not deny
  // no_claim: does not cover an Approver answering after the second is asked
  it('silence climbs the ladder and then denies by timeout', async () => {
    await extendTo('14:30');
    await deliver();

    expect(await step('approval.timeout')).toBe(1);
    await deliver();
    expect(await approvalRow()).toMatchObject({ state: 'pending', askedPosition: 2, askedPersonId: secondApprover });
    const requests = await outbound('approval_request');
    expect(requests.map((m) => m.personId).sort()).toEqual([firstApprover, secondApprover].sort());

    expect(await step('approval.timeout')).toBe(1);
    await deliver();
    expect(await approvalRow()).toMatchObject({ state: 'denied', denialCause: 'timeout' });
    expect(await outbound('monitor_alert_extension_denied')).toHaveLength(1);
  });
});
