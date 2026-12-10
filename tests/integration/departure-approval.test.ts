import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';

import { MS_PER_HOUR, MS_PER_MINUTE } from '@/server/clock';
import { findById } from '@/server/db/repo/journey';
import {
  approval,
  fallback,
  journey,
  messageLog,
  person,
  type Approval,
  type Journey,
  type PhoneCoverage,
  type Person,
} from '@/server/db/schema';
import type { RouteOffer } from '@/server/domain/route';
import { handleInbound } from '@/server/inbound/handle-inbound';
import { runApprovalTimeout } from '@/server/jobs/handlers/approval-timeout';
import { runReadyExpire } from '@/server/jobs/handlers/ready-expire';
import { runSourceCheck } from '@/server/jobs/handlers/source-check';

import { sunFetch } from './support/declare';
import { createHarness, seedFixture, truncateAll, type Fixture, type Harness } from './support/harness';

/**
 * card:
 *   protects: Approval before START for a declared Journey (SPEC.md Journey
 *     lifecycle 4). A drive outside the Daylight Window, a failed sun lookup, a
 *     Risk Score above the threshold or poor phone coverage sends the Journey to
 *     an Approver before it can start. A YES lets START through; a NO, or silence
 *     past the last Approver, cancels it and tells the Traveller once. A pending
 *     Approval is withdrawn when the Journey is cancelled or its window closes
 *   fails_when: a Journey starts without Approval when the drive is outside
 *     daylight, START goes through on a pending or denied Approval, a denial leaves
 *     the Journey live, the Monitor is texted about a denied departure, a second
 *     source check opens a second Approval, or a late YES counts after withdrawal
 *   no_claim: uses the fake gateway and a stub sun service shaped from its public
 *     documentation; does not prove a text reaches a phone, and does not drive the
 *     real pg-boss queue (the whole-Journey run in tests/e2e covers that)
 */

const START = new Date('2026-07-15T19:00:00.000Z');
const DEPARTURE = new Date('2026-07-15T20:30:00.000Z');
const ARRIVAL = new Date('2026-07-15T23:30:00.000Z');
const FIRST = '+14035550104';
const SECOND = '+14035550105';
const THRESHOLD_EXCEEDED = 6;

/** One Route, 2 h 34 min of driving, offered by the declaration. */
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

/** Sunrise before the departure, sunset after the arrival: the whole drive is daylit. */
const COVERED = {
  sunrise: new Date(DEPARTURE.getTime() - 6 * MS_PER_HOUR),
  sunset: new Date(ARRIVAL.getTime() + 6 * MS_PER_HOUR),
};
/** Sunset a minute before the arrival: the drive ends in the dark. */
const SETS_BEFORE_ARRIVAL = {
  sunrise: COVERED.sunrise,
  sunset: new Date(ARRIVAL.getTime() - MS_PER_MINUTE),
};
/** The sun lookup is down: every outside host is refused too. */
const SUN_DOWN: typeof fetch = () => Promise.reject(new TypeError('the sun lookup is offline'));

let harness: Harness;
let fixture: Fixture;
let first: Person;
let second: Person;
let sid = 0;

beforeEach(async () => {
  harness = createHarness(START);
  await truncateAll(harness.db);
  fixture = await seedFixture(harness.db);
  sid = 0;
});

/** Two Approvers, first and second on the Approver list, as the seed sets them. */
async function seedApprovers(): Promise<void> {
  const people = await harness.db
    .insert(person)
    .values([
      { companyId: fixture.company.id, name: 'Alex Approver', phone: FIRST, role: 'approver', consent: 'granted' },
      { companyId: fixture.company.id, name: 'Pat Approver', phone: SECOND, role: 'approver', consent: 'granted' },
    ])
    .returning();
  first = people.find((p) => p.phone === FIRST)!;
  second = people.find((p) => p.phone === SECOND)!;
  await harness.db.insert(fallback).values([
    { companyId: fixture.company.id, ladder: 'approver', personId: first.id, position: 1 },
    { companyId: fixture.company.id, ladder: 'approver', personId: second.id, position: 2 },
  ]);
}

/** A declared Journey waiting for START, with the answers the Risk Score and coverage read. */
async function readyJourney(
  answers: { readonly riskScore?: number; readonly phoneCoverage?: PhoneCoverage } = {},
): Promise<Journey> {
  const [row] = await harness.db
    .insert(journey)
    .values({
      companyId: fixture.company.id,
      travellerId: fixture.traveller.id,
      monitorId: fixture.monitor.id,
      state: 'ready',
      startPoint: 'Calgary',
      destination: 'Red Deer',
      plannedDeparture: DEPARTURE,
      expectedArrival: ARRIVAL,
      handsFree: true,
      riskScore: answers.riskScore ?? 2,
      phoneCoverage: answers.phoneCoverage ?? 'yes',
      routeOffer: ROUTE_OFFER,
      routeChoice: 1,
    })
    .returning();
  if (!row) throw new Error('fixture: the Journey insert returned no row');
  return row;
}

/** Runs the sources.check job for a Journey with the given sun lookup. */
async function checkSources(journeyId: string, fetchImpl: typeof fetch): Promise<void> {
  await runSourceCheck(harness.deps, { journeyId }, fetchImpl);
}

async function approvalsOf(journeyId: string): Promise<Approval[]> {
  return harness.db.select().from(approval).where(eq(approval.journeyId, journeyId));
}

async function sent(purpose: string): Promise<{ readonly personId: string | null; readonly body: string }[]> {
  return harness.db
    .select({ personId: messageLog.personId, body: messageLog.body })
    .from(messageLog)
    .where(eq(messageLog.purpose, purpose));
}

async function stateOf(journeyId: string): Promise<Journey> {
  const row = await findById(harness.db, journeyId);
  if (!row) throw new Error(`Journey ${journeyId} vanished`);
  return row;
}

/** The Traveller starts the Journey at `when`. */
async function startAt(when: Date): Promise<void> {
  harness.clock.set(when);
  sid += 1;
  await handleInbound(harness.deps, {
    to: fixture.company.smsNumber,
    from: fixture.traveller.phone,
    body: 'START',
    providerSid: `SMSTART${sid}`,
  });
}

/** An Approver texts `body` from their own phone. */
async function approverText(from: string, body: string) {
  sid += 1;
  return handleInbound(harness.deps, {
    to: fixture.company.smsNumber,
    from,
    body,
    providerSid: `SMAPPR${sid}`,
  });
}

/** The drive falls outside daylight: one pending departure Approval, asked of the first Approver. */
async function outsideDaylight(): Promise<{ readonly journeyId: string; readonly pending: Approval }> {
  await seedApprovers();
  const declared = await readyJourney();
  await checkSources(declared.id, sunFetch(SETS_BEFORE_ARRIVAL));
  const [pending] = await approvalsOf(declared.id);
  if (!pending) throw new Error('fixture: no departure Approval was opened');
  return { journeyId: declared.id, pending };
}

describe('a Journey inside daylight', () => {
  it('needs no Approval and starts straight away', async () => {
    await seedApprovers();
    const declared = await readyJourney();
    await checkSources(declared.id, sunFetch(COVERED));

    expect(await approvalsOf(declared.id)).toHaveLength(0);
    await startAt(DEPARTURE);
    expect((await stateOf(declared.id)).state).toBe('underway');
    expect(await sent('start_confirmation')).toHaveLength(1);
  });
});

describe('a drive outside the Daylight Window', () => {
  it('opens one pending Approval, asks the first Approver, and holds START', async () => {
    const { journeyId, pending } = await outsideDaylight();

    expect(pending.state).toBe('pending');
    expect(pending.departureAt?.getTime()).toBe(DEPARTURE.getTime());
    expect(pending.arrivalAt?.getTime()).toBe(ARRIVAL.getTime());
    expect(pending.reasons).toBe('daylight_outside');
    const asks = await sent('approval_request');
    expect(asks.map((ask) => ask.personId)).toEqual([first.id]);
    expect(asks[0]?.body).toContain('outside the Daylight Window');
    expect(await sent('departure_approval_requested')).toHaveLength(1);

    await startAt(DEPARTURE);
    expect(await sent('start_refused_approval_pending')).toHaveLength(1);
    expect((await stateOf(journeyId)).state).toBe('ready');
  });

  it('lets START through once the first Approver says YES', async () => {
    const { journeyId } = await outsideDaylight();
    await approverText(FIRST, 'YES');

    const [decided] = await approvalsOf(journeyId);
    expect(decided?.state).toBe('approved');
    expect(decided?.decidedByPersonId).toBe(first.id);
    expect(await sent('departure_approved')).toHaveLength(1);

    await startAt(DEPARTURE);
    expect((await stateOf(journeyId)).state).toBe('underway');
  });

  it('cancels the Journey on NO, tells the Traveller once, and leaves the Monitor out', async () => {
    const { journeyId } = await outsideDaylight();
    await approverText(FIRST, 'NO');

    const [denied] = await approvalsOf(journeyId);
    expect(denied?.state).toBe('denied');
    expect(denied?.denialCause).toBe('approver_no');
    const closed = await stateOf(journeyId);
    expect(closed.state).toBe('cancelled');
    expect(closed.closeReason).toBe('approval_denied');
    expect(await sent('journey_cancelled')).toEqual([
      expect.objectContaining({ personId: fixture.traveller.id }),
    ]);
    const toMonitor = await harness.db
      .select({ id: messageLog.id })
      .from(messageLog)
      .where(eq(messageLog.personId, fixture.monitor.id));
    expect(toMonitor).toHaveLength(0);

    sid += 1;
    await handleInbound(harness.deps, {
      to: fixture.company.smsNumber,
      from: fixture.traveller.phone,
      body: 'JOURNEY',
      providerSid: `SMNEW${sid}`,
    });
    const journeys = await harness.db.select().from(journey).where(eq(journey.travellerId, fixture.traveller.id));
    expect(journeys.map((row) => row.state).sort()).toEqual(['cancelled', 'declaring']);
  });

  it('is denied at once with no Approver on the list, and asks nobody', async () => {
    const declared = await readyJourney();
    await checkSources(declared.id, sunFetch(SETS_BEFORE_ARRIVAL));

    const [denied] = await approvalsOf(declared.id);
    expect(denied?.state).toBe('denied');
    expect(denied?.denialCause).toBe('no_approver');
    expect((await stateOf(declared.id)).closeReason).toBe('approval_denied');
    expect(await sent('departure_approval_requested')).toHaveLength(0);
    expect(await sent('approval_request')).toHaveLength(0);
    expect(await sent('journey_cancelled')).toHaveLength(1);
  });

  it('asks the second Approver after silence, then denies by timeout', async () => {
    const { journeyId, pending } = await outsideDaylight();
    await runApprovalTimeout(harness.deps, { approvalId: pending.id, position: 1 });

    const asks = await sent('approval_request');
    expect(asks.map((ask) => ask.personId)).toEqual([first.id, second.id]);

    await runApprovalTimeout(harness.deps, { approvalId: pending.id, position: 2 });
    const [denied] = await approvalsOf(journeyId);
    expect(denied?.state).toBe('denied');
    expect(denied?.denialCause).toBe('timeout');
    expect((await stateOf(journeyId)).state).toBe('cancelled');
  });

  it('names the sun lookup as unconfirmed when it fails, and still asks an Approver', async () => {
    await seedApprovers();
    const declared = await readyJourney();
    await checkSources(declared.id, SUN_DOWN);

    const [pending] = await approvalsOf(declared.id);
    expect(pending?.reasons).toBe('daylight_unknown');
    const asks = await sent('approval_request');
    expect(asks[0]?.body).toContain('sunrise and sunset could not be confirmed');
  });

  it('records every reason that applies, in order, when several do', async () => {
    await seedApprovers();
    const declared = await readyJourney({ riskScore: THRESHOLD_EXCEEDED, phoneCoverage: 'unsure' });
    await checkSources(declared.id, sunFetch(SETS_BEFORE_ARRIVAL));

    const [pending] = await approvalsOf(declared.id);
    expect(pending?.reasons).toBe('risk_score,phone_coverage,daylight_outside');
    const asks = await sent('approval_request');
    expect(asks).toHaveLength(1);
    expect(asks[0]?.body).toContain('the Risk Score is 6, above the threshold of 5');
  });

  it('asks the Traveller to wait while the sun times are still being checked', async () => {
    const declared = await readyJourney();
    await startAt(DEPARTURE);

    expect(await sent('start_refused_checks_pending')).toHaveLength(1);
    expect((await stateOf(declared.id)).state).toBe('ready');
  });

  it('opens the Approval at the moment of a late START that moves the drive outside', async () => {
    await seedApprovers();
    const declared = await readyJourney();
    await checkSources(declared.id, sunFetch({ sunrise: COVERED.sunrise, sunset: new Date(ARRIVAL.getTime() + MS_PER_HOUR) }));
    expect(await approvalsOf(declared.id)).toHaveLength(0);

    const late = new Date(DEPARTURE.getTime() + 2 * MS_PER_HOUR);
    await startAt(late);

    const [opened] = await approvalsOf(declared.id);
    expect(opened?.departureAt?.getTime()).toBe(late.getTime());
    expect(opened?.reasons).toBe('daylight_outside');
    expect((await stateOf(declared.id)).state).toBe('ready');
  });

  it('is withdrawn when the Traveller cancels, and a late YES then does nothing', async () => {
    const { journeyId } = await outsideDaylight();
    sid += 1;
    await handleInbound(harness.deps, {
      to: fixture.company.smsNumber,
      from: fixture.traveller.phone,
      body: 'CANCEL',
      providerSid: `SMCANCEL${sid}`,
    });
    const late = await approverText(FIRST, 'YES');

    const [withdrawn] = await approvalsOf(journeyId);
    expect(withdrawn?.state).toBe('withdrawn');
    expect(late).toEqual({ handled: false, reason: 'no_pending_approval' });
    expect(await sent('departure_approved')).toHaveLength(0);
  });

  it('is withdrawn when the ready window closes before START', async () => {
    const { journeyId } = await outsideDaylight();
    harness.clock.set(new Date(DEPARTURE.getTime() + harness.config.readyExpiryMin * MS_PER_MINUTE));
    await runReadyExpire(harness.deps, { journeyId });

    const [withdrawn] = await approvalsOf(journeyId);
    expect(withdrawn?.state).toBe('withdrawn');
    expect((await stateOf(journeyId)).state).toBe('expired');
  });

  it('opens one Approval and asks once when the source check runs twice', async () => {
    await seedApprovers();
    const declared = await readyJourney();
    await checkSources(declared.id, sunFetch(SETS_BEFORE_ARRIVAL));
    await checkSources(declared.id, sunFetch(SETS_BEFORE_ARRIVAL));

    expect(await approvalsOf(declared.id)).toHaveLength(1);
    expect(await sent('approval_request')).toHaveLength(1);
    expect(await sent('departure_approval_requested')).toHaveLength(1);
  });
});
