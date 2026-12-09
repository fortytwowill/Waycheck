import { beforeEach, describe, expect, it } from 'vitest';

import { saveWatchdogIntervalSec } from '@/server/db/repo/platform-setting';
import { recordBeat, WATCHDOG_PROCESS, WORKER_PROCESS, openOutage } from '@/server/db/repo/watchdog';
import { readLiveBoard } from '@/server/db/repo/live-board';
import { insertOutbound } from '@/server/db/repo/message-log';
import { insertPendingApproval } from '@/server/db/repo/approval';
import { insertArrivalExtension } from '@/server/db/repo/arrival-extension';
import {
  authUser,
  checkIn,
  journey,
  messageLog,
  messagingHealth,
  type Journey,
} from '@/server/db/schema';
import { eq } from 'drizzle-orm';

import {
  createHarness,
  seedFixture,
  truncateAll,
  type Fixture,
  type Harness,
} from './support/harness';

/**
 * card:
 *   protects: what the Live Board shows (`SPEC.md` Reliability 7): every Journey
 *     underway with its last and next Check-in, its flags and any alert that
 *     reached nobody, plus the health the banner needs. A Journey that is not
 *     underway never appears, and the Watchdog's own Degraded Mode texts are not
 *     counted as alerts about a Journey
 *   fails_when: a closed Journey is listed, a confirmed Check-in is read as the
 *     next one due, a flag is missed, a Degraded Mode text inflates the
 *     undelivered count, or the heartbeat age is reported as fresh when the
 *     worker has never written one
 *   no_claim: does not prove anything renders. There is deliberately no HTTP
 *     surface yet: the board lists where people are driving, so it must not be
 *     served before Better Auth exists
 */

const NOW = new Date('2026-07-15T16:00:00.000Z');
const MS_PER_MINUTE = 60_000;

let harness: Harness;
let fixture: Fixture;

beforeEach(async () => {
  harness = createHarness(NOW);
  await truncateAll(harness.db);
  fixture = await seedFixture(harness.db);
});

async function underwayJourney(): Promise<Journey> {
  const [row] = await harness.db
    .insert(journey)
    .values({
      companyId: fixture.company.id,
      travellerId: fixture.traveller.id,
      monitorId: fixture.monitor.id,
      state: 'underway',
      startPoint: 'Calgary',
      destination: 'Red Deer',
      plannedDeparture: new Date(NOW.getTime() - 30 * MS_PER_MINUTE),
      expectedArrival: new Date(NOW.getTime() + 120 * MS_PER_MINUTE),
      handsFree: true,
      startedAt: new Date(NOW.getTime() - 30 * MS_PER_MINUTE),
    })
    .returning();
  if (!row) throw new Error('fixture: the Journey insert returned no row');
  return row;
}

describe('the rows', () => {
  it('lists a Journey underway with its people and its times', async () => {
    const active = await underwayJourney();

    const board = await readLiveBoard(harness.db, NOW, fixture.company.id);

    expect(board.rows).toHaveLength(1);
    expect(board.rows[0]).toMatchObject({
      journeyId: active.id,
      travellerName: fixture.traveller.name,
      travellerPhone: fixture.traveller.phone,
      monitorName: fixture.monitor.name,
      startPoint: 'Calgary',
      destination: 'Red Deer',
      lastCheckInAt: null,
      nextCheckInDueAt: null,
      flaggedCount: 0,
      undeliveredAlertCount: 0,
    });
    expect(board.readAt).toEqual(NOW);
  });

  it('lists no Journey that is not underway', async () => {
    const active = await underwayJourney();
    await harness.db
      .update(journey)
      .set({ state: 'arrived', arrivedAt: NOW, closeReason: 'arrived' })
      .where(eq(journey.id, active.id));

    expect((await readLiveBoard(harness.db, NOW, fixture.company.id)).rows).toEqual([]);
  });

  it('separates the last answered Check-in from the next one due', async () => {
    const active = await underwayJourney();
    const answeredAt = new Date(NOW.getTime() - 20 * MS_PER_MINUTE);
    const nextDue = new Date(NOW.getTime() + 40 * MS_PER_MINUTE);

    await harness.db.insert(checkIn).values([
      {
        journeyId: active.id,
        seq: 1,
        total: 3,
        dueAt: new Date(NOW.getTime() - 25 * MS_PER_MINUTE),
        state: 'confirmed',
        repliedAt: answeredAt,
      },
      { journeyId: active.id, seq: 2, total: 3, dueAt: nextDue, state: 'scheduled' },
      {
        journeyId: active.id,
        seq: 3,
        total: 3,
        dueAt: new Date(NOW.getTime() + 80 * MS_PER_MINUTE),
        state: 'scheduled',
      },
    ]);

    const [row] = (await readLiveBoard(harness.db, NOW, fixture.company.id)).rows;
    expect(row?.lastCheckInAt).toEqual(answeredAt);
    // The earliest still scheduled, not the earliest of all.
    expect(row?.nextCheckInDueAt).toEqual(nextDue);
    expect(row?.flaggedCount).toBe(0);
  });

  it('counts the Check-ins nobody answered', async () => {
    const active = await underwayJourney();
    await harness.db.insert(checkIn).values([
      {
        journeyId: active.id,
        seq: 1,
        total: 2,
        dueAt: new Date(NOW.getTime() - 25 * MS_PER_MINUTE),
        state: 'flagged',
        flagAlertedAt: NOW,
      },
      { journeyId: active.id, seq: 2, total: 2, dueAt: NOW, state: 'prompted' },
    ]);

    const [row] = (await readLiveBoard(harness.db, NOW, fixture.company.id)).rows;
    expect(row?.flaggedCount).toBe(1);
    // A Check-in waiting for a keypress is prompted, not flagged, and must not
    // be shown in red before T2 decides.
    expect(row?.nextCheckInDueAt).toBeNull();
  });

  it('counts acknowledged Check-ins apart from flagged ones', async () => {
    const active = await underwayJourney();
    await harness.db.insert(checkIn).values({
      journeyId: active.id,
      seq: 1,
      total: 1,
      dueAt: new Date(NOW.getTime() - 25 * MS_PER_MINUTE),
      state: 'acknowledged',
      flagAlertedAt: NOW,
      acknowledgedAt: NOW,
    });

    const [row] = (await readLiveBoard(harness.db, NOW, fixture.company.id)).rows;
    expect(row?.acknowledgedCount).toBe(1);
    expect(row?.flaggedCount).toBe(0);
  });

  it('counts an alert that reached nobody, and not the Watchdog texts', async () => {
    const active = await underwayJourney();

    for (const [purpose, status] of [
      ['monitor_alert_missed_checkin', 'undelivered'],
      ['monitor_alert_not_arrived', 'failed'],
      // Degraded Mode is not an alert about this Journey, and a failed one must
      // not make the board claim a Monitor alert went unheard.
      ['degraded_mode_traveller', 'failed'],
      // Delivered alerts are not red.
      ['monitor_will_call', 'delivered'],
    ] as const) {
      const row = await insertOutbound(
        harness.db,
        {
          companyId: fixture.company.id,
          personId: fixture.monitor.id,
          journeyId: active.id,
          purpose,
          body: 'a test message',
          dedupeKey: `${purpose}:${active.id}`,
        },
        NOW,
      );
      if (!row) throw new Error('fixture: the insert returned no row');
      await harness.db.update(messageLog).set({ status }).where(eq(messageLog.id, row.id));
    }

    const [row] = (await readLiveBoard(harness.db, NOW, fixture.company.id)).rows;
    expect(row?.undeliveredAlertCount).toBe(2);
  });
});

describe('the Expected time', () => {
  // protects: a late START shows the moment Waycheck will ask "Have you arrived?", not the declared arrival
  // fails_when: Expected still reads the declared 12:00 after a 30-minute-late START
  // no_claim: does not cover how the browser formats the time
  it('is the real start plus the declared duration', async () => {
    // Declared departure NOW-60 min, declared arrival NOW+120 min: 180 minutes. Started at NOW-30 min.
    const startedAt = new Date(NOW.getTime() - 30 * MS_PER_MINUTE);
    await underwayJourney();
    await harness.db
      .update(journey)
      .set({ plannedDeparture: new Date(NOW.getTime() - 60 * MS_PER_MINUTE), startedAt });

    const [row] = (await readLiveBoard(harness.db, NOW, fixture.company.id)).rows;

    expect(row?.expectedArrival.getTime()).toBe(startedAt.getTime() + 180 * MS_PER_MINUTE);
  });

  // protects: an extended Journey shows the extended time, how many extensions, and its newest Approval
  // fails_when: the board keeps the old time, loses the count, or reads an older Approval
  // no_claim: does not cover denied or withdrawn Approvals (their badge logic is the page's)
  it('is the Arrival Extension, with its count and pending Approval', async () => {
    const active = await underwayJourney();
    const extended = new Date(NOW.getTime() + 300 * MS_PER_MINUTE);
    await harness.db.insert(authUser).values({
      id: 'auth-monitor', name: 'Morgan', email: 'm@example.com', emailVerified: true, createdAt: NOW, updatedAt: NOW,
    });
    await harness.db
      .update(journey)
      .set({ arrivalExtendedTo: extended, extensionCount: 1 })
      .where(eq(journey.id, active.id));
    const extension = await insertArrivalExtension(
      harness.db,
      {
        journeyId: active.id, seq: 1, requestedByUserId: 'auth-monitor',
        previousArrival: new Date(NOW.getTime() + 120 * MS_PER_MINUTE), newArrival: extended,
        reason: 'Traffic', riskScoreBefore: 5, riskScoreAfter: 6,
      },
      NOW,
    );
    await insertPendingApproval(
      harness.db,
      { companyId: fixture.company.id, journeyId: active.id, arrivalExtensionId: extension.id },
      NOW,
    );

    const [row] = (await readLiveBoard(harness.db, NOW, fixture.company.id)).rows;

    expect(row).toMatchObject({ extensionCount: 1, approvalState: 'pending' });
    expect(row?.expectedArrival.getTime()).toBe(extended.getTime());
  });
});

describe('the health banner', () => {
  it('reports the heartbeat age in seconds', async () => {
    await recordBeat(harness.db, WORKER_PROCESS, new Date(NOW.getTime() - 12_000));

    const board = await readLiveBoard(harness.db, NOW, fixture.company.id);

    expect(board.health.heartbeatAgeSec).toBe(12);
    expect(board.health.outageOpen).toBe(false);
    expect(board.health.outageSince).toBeNull();
  });

  it('reports a missing heartbeat as null rather than as fresh', async () => {
    const board = await readLiveBoard(harness.db, NOW, fixture.company.id);

    expect(board.health.heartbeatAgeSec).toBeNull();
  });

  it('reports an open outage and when it began', async () => {
    const since = new Date(NOW.getTime() - 5 * MS_PER_MINUTE);
    await openOutage(harness.db, 'worker_heartbeat_stale', since);

    const board = await readLiveBoard(harness.db, NOW, fixture.company.id);

    expect(board.health.outageOpen).toBe(true);
    expect(board.health.outageSince).toEqual(since);
  });

  it('says when the Watchdog next checks, from its last check and the Settings interval', async () => {
    await recordBeat(harness.db, WATCHDOG_PROCESS, new Date(NOW.getTime() - 20_000));
    await saveWatchdogIntervalSec(harness.db, 90, 'test', NOW);

    const { health } = await readLiveBoard(harness.db, NOW, fixture.company.id);

    expect(health.watchdogNextCheckInSec).toBe(70);
    expect(health.watchdogIntervalSec).toBe(90);
  });

  it('goes negative when the Watchdog is overdue, and null when it never ran, on the default interval', async () => {
    const never = await readLiveBoard(harness.db, NOW, fixture.company.id);
    expect(never.health.watchdogNextCheckInSec).toBeNull();
    expect(never.health.watchdogIntervalSec).toBe(60);

    await recordBeat(harness.db, WATCHDOG_PROCESS, new Date(NOW.getTime() - 100_000));
    const overdue = await readLiveBoard(harness.db, NOW, fixture.company.id);
    expect(overdue.health.watchdogNextCheckInSec).toBe(-40);
  });

  /**
   * card:
   *   protects: a failing messaging check reaches the banner with its detail, so the
   *     Monitor sees that no Journey can start
   *   fails_when: a Company with a failing check reads as messaging up, or a Company
   *     with no check reads as messaging down
   */
  it('shows messaging down with its detail while the check fails', async () => {
    const before = await readLiveBoard(harness.db, NOW, fixture.company.id);
    expect(before.health).toMatchObject({ messagingDown: false, messagingDetail: null });

    await harness.db.insert(messagingHealth).values({
      companyId: fixture.company.id,
      ok: false,
      detail: 'The Twilio account is suspended.',
      checkedAt: NOW,
      failingSince: NOW,
    });

    const failing = await readLiveBoard(harness.db, NOW, fixture.company.id);
    expect(failing.health).toMatchObject({
      messagingDown: true,
      messagingDetail: 'The Twilio account is suspended.',
      messagingSince: NOW,
    });
  });
});
