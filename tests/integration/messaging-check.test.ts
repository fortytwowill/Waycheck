import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';

import { findMessagingHealth } from '@/server/db/repo/messaging-health';
import {
  authMember,
  authOrganization,
  authUser,
  journey,
  messageLog,
  type Journey,
} from '@/server/db/schema';
import { startRefusedDegraded } from '@/server/domain/messages';
import type { RouteOffer } from '@/server/domain/route';
import { handleInbound } from '@/server/inbound/handle-inbound';
import { runMessagingCheck } from '@/server/jobs/handlers/messaging-check';

import {
  createHarness,
  seedFixture,
  truncateAll,
  type Fixture,
  type Harness,
} from './support/harness';
import { checkSourcesInDaylight } from './support/declare';

/**
 * card:
 *   protects: the hourly messaging health check. A Company whose Twilio account
 *     cannot send is recorded as failing, its Admins are mailed once when that
 *     starts and once when it clears, and a START is refused while it fails, so no
 *     Journey starts that nobody could be alerted about
 *   fails_when: a failing check mails on every run instead of once, the recovery
 *     mail is missing or repeated, the failing-since instant is reset by a repeat
 *     failure, START goes underway while the last check failed, or START is refused
 *     when no check has ever failed
 *   no_claim: does not prove Twilio is reachable. FakeGateway answers each probe
 *     with whatever the test set, and the Twilio probe is covered only up to the
 *     SDK call (no real account exists to test against)
 */

const NOW = new Date('2026-07-15T16:00:00.000Z');
const MS_PER_MINUTE = 60_000;
const ADMIN_ONE = 'admin-one@example.com';
const ADMIN_TWO = 'admin-two@example.com';

let harness: Harness;
let fixture: Fixture;

beforeEach(async () => {
  harness = createHarness(NOW);
  await truncateAll(harness.db);
  fixture = await seedFixture(harness.db);
  await seedAdmins();
});

async function seedAdmins(): Promise<void> {
  await harness.db.insert(authOrganization).values({
    id: fixture.company.id,
    name: 'Test Co',
    slug: 'test-co',
    createdAt: NOW,
  });
  for (const [index, email] of [ADMIN_ONE, ADMIN_TWO].entries()) {
    const userId = `auth-admin-${String(index)}`;
    await harness.db.insert(authUser).values({
      id: userId,
      name: email,
      email,
      emailVerified: true,
      createdAt: NOW,
      updatedAt: NOW,
    });
    await harness.db.insert(authMember).values({
      id: `member-admin-${String(index)}`,
      organizationId: fixture.company.id,
      userId,
      role: 'admin',
      createdAt: NOW,
    });
  }
}

/** The one Route a Traveller can choose in this file: 2 h 34 min of driving. */
const ROUTE_OFFER: RouteOffer = {
  places: {
    start: { address: 'Calgary, AB, Canada', lat: 51.0447, lng: -114.0719 },
    destination: { address: 'Red Deer, AB, Canada', lat: 52.2681, lng: -113.8112 },
  },
  routes: [
    {
      description: 'Highway 2',
      durationSec: 9240,
      distanceKm: 255,
      estimatedDurationSec: 10800,
      polyline: null,
    },
  ],
};

async function readyJourney(): Promise<Journey> {
  const [row] = await harness.db
    .insert(journey)
    .values({
      companyId: fixture.company.id,
      travellerId: fixture.traveller.id,
      monitorId: fixture.monitor.id,
      state: 'ready',
      startPoint: 'Calgary',
      destination: 'Red Deer',
      plannedDeparture: new Date(NOW.getTime() + 30 * MS_PER_MINUTE),
      expectedArrival: new Date(NOW.getTime() + 3 * 60 * MS_PER_MINUTE),
      handsFree: true,
      routeOffer: ROUTE_OFFER,
      routeChoice: 1,
    })
    .returning();
  if (!row) throw new Error('fixture: the Journey insert returned no row');
  return row;
}

function failingAccount(): void {
  harness.gateway.setProbe({
    kind: 'answered',
    accountStatus: 'suspended',
    numberFound: true,
    smsCapable: true,
  });
}

function mailedTo(subjectPart: string): readonly string[] {
  return harness.mailer.sent
    .filter((mail) => mail.subject.includes(subjectPart))
    .map((mail) => mail.to)
    .sort();
}

describe('the scheduled check', () => {
  /**
   * card:
   *   protects: a failing verdict is stored, its Admins are mailed once, and the
   *     recovery mail goes out once when the check passes again
   *   fails_when: a repeat failure mails again, the failing-since instant moves, or
   *     the recovery is not mailed
   */
  it('records a failure, mails each Admin once, and mails the recovery once', async () => {
    failingAccount();
    await runMessagingCheck(harness.deps, {});

    const failed = await findMessagingHealth(harness.db, fixture.company.id);
    expect(failed).toMatchObject({ ok: false, detail: 'The Twilio account is suspended.' });
    expect(failed?.failingSince).toEqual(NOW);
    expect(mailedTo('messaging is down')).toEqual([ADMIN_ONE, ADMIN_TWO]);

    harness.clock.advanceMinutes(60);
    await runMessagingCheck(harness.deps, {});
    expect(mailedTo('messaging is down')).toEqual([ADMIN_ONE, ADMIN_TWO]);
    const stillFailing = await findMessagingHealth(harness.db, fixture.company.id);
    expect(stillFailing?.failingSince).toEqual(NOW);

    harness.gateway.setProbe({
      kind: 'answered',
      accountStatus: 'active',
      numberFound: true,
      smsCapable: true,
    });
    await runMessagingCheck(harness.deps, {});

    const recovered = await findMessagingHealth(harness.db, fixture.company.id);
    expect(recovered).toMatchObject({ ok: true, failingSince: null });
    expect(mailedTo('working again')).toEqual([ADMIN_ONE, ADMIN_TWO]);
  });
});

describe('START while the check fails', () => {
  /**
   * card:
   *   protects: START is refused with the Degraded Mode wording and the Journey stays
   *     ready with no Check-in armed, while the Company's last check failed
   *   fails_when: a Journey starts for a Company whose texts cannot be sent
   */
  it('refuses START and leaves the Journey ready', async () => {
    const ready = await readyJourney();
    failingAccount();
    await runMessagingCheck(harness.deps, {});

    await handleInbound(harness.deps, {
      to: fixture.company.smsNumber,
      from: fixture.traveller.phone,
      body: 'START',
      providerSid: 'SM0101',
    });

    const [after] = await harness.db.select().from(journey).where(eq(journey.id, ready.id));
    expect(after?.state).toBe('ready');
    expect(after?.startedAt).toBeNull();

    const refusals = await harness.db
      .select()
      .from(messageLog)
      .where(eq(messageLog.purpose, 'start_refused_degraded'));
    expect(refusals).toHaveLength(1);
    expect(refusals[0]?.body).toBe(startRefusedDegraded());
    expect(harness.enqueued.filter((job) => job.queue === 'checkin.prompt')).toEqual([]);
  });

  /**
   * card:
   *   protects: a passing verdict does not block START
   *   fails_when: START is refused for a Company whose last check passed
   */
  it('lets START go underway after a passing check', async () => {
    const ready = await readyJourney();
    await checkSourcesInDaylight(harness, ready.id);
    await runMessagingCheck(harness.deps, {});

    await handleInbound(harness.deps, {
      to: fixture.company.smsNumber,
      from: fixture.traveller.phone,
      body: 'START',
      providerSid: 'SM0102',
    });

    const [after] = await harness.db.select().from(journey).where(eq(journey.id, ready.id));
    expect(after?.state).toBe('underway');
  });

  /**
   * card:
   *   protects: a Company that has never been checked is not refused START
   *   fails_when: START is refused for a Company with no health row
   */
  it('lets START go underway when no check has ever run', async () => {
    const ready = await readyJourney();
    await checkSourcesInDaylight(harness, ready.id);

    await handleInbound(harness.deps, {
      to: fixture.company.smsNumber,
      from: fixture.traveller.phone,
      body: 'START',
      providerSid: 'SM0103',
    });

    const [after] = await harness.db.select().from(journey).where(eq(journey.id, ready.id));
    expect(after?.state).toBe('underway');
  });
});
