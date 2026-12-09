import { asc, eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';

import { recoverStrandedClaims } from '@/server/db/repo/message-log';
import { readBeat, recordBeat, WATCHDOG_PROCESS, WORKER_PROCESS } from '@/server/db/repo/watchdog';
import {
  authMember,
  authOrganization,
  authUser,
  journey,
  messageLog,
  outage,
  type Journey,
  type MessageLog,
} from '@/server/db/schema';
import {
  degradedModeMonitor,
  degradedModeTraveller,
  monitoringRestored,
  startRefusedDegraded,
} from '@/server/domain/messages';
import { handleInbound } from '@/server/inbound/handle-inbound';
import { runWatchdogCycle, type WatchdogDeps } from '@/server/watchdog/cycle';

import {
  clearJobQueue,
  createHarness,
  seedFixture,
  truncateAll,
  type Fixture,
  type Harness,
} from './support/harness';
import type { RouteOffer } from '@/server/domain/route';
import { checkSourcesInDaylight } from './support/declare';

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

/**
 * card:
 *   protects: Degraded Mode end to end (`docs/adr/0006-independent-watchdog-and-fail-closed.md`,
 *     `SPEC.md` Reliability 3, 4 and 8). A dead worker opens one outage and texts
 *     every Traveller underway and their Monitor exactly once; recovery closes it
 *     and texts them again; a START is refused while it is open; and the Watchdog
 *     sends without the queue or the outbox it is watching
 *   fails_when: a stale heartbeat goes unnoticed, a long outage re-texts on every
 *     cycle, two outages open at once, recovery is silent or re-sends, the
 *     Watchdog's rows land as `pending` where the sweep would send them a second
 *     time, a START is allowed while monitoring is down, or the dead-man URL is
 *     pinged during an outage
 *   no_claim: does not prove a text reaches a phone (FakeGateway stands in for
 *     Twilio) and does not run the Watchdog's own interval timer: each cycle is
 *     called directly with the clock set where the test wants it
 */

/** 10:00 in America/Edmonton, the fixture Company's time zone. */
const NOW = new Date('2026-07-15T16:00:00.000Z');
const DEADMAN_URL = 'https://deadman.example/ping';
const MS_PER_SECOND = 1000;
const MS_PER_MINUTE = 60_000;

let harness: Harness;
let fixture: Fixture;
let pinged: string[];
let deps: WatchdogDeps;

beforeEach(async () => {
  harness = createHarness(NOW, { DEADMAN_URL });
  await truncateAll(harness.db);
  // This file is the only one that reads the job queue's depth, so it is the
  // only one that has to start from an empty one.
  await clearJobQueue(harness.db);
  fixture = await seedFixture(harness.db);
  pinged = [];
  deps = {
    db: harness.db,
    clock: harness.clock,
    log: harness.log,
    gateway: harness.gateway,
    config: harness.config,
    mailer: harness.mailer,
    pingDeadman: async (url) => {
      pinged.push(url);
    },
  };
});

/**
 * A Journey already underway. Inserted rather than declared by text: this file
 * is about what the Watchdog does to a Journey being watched, and the route from
 * JOURNEY to START is covered by tests/integration/journey-loop.test.ts.
 */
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
      expectedArrival: new Date(NOW.getTime() + 2 * 60 * MS_PER_MINUTE),
      handsFree: true,
      startedAt: new Date(NOW.getTime() - 30 * MS_PER_MINUTE),
    })
    .returning();
  if (!row) throw new Error('fixture: the Journey insert returned no row');
  return row;
}

/** A Journey declared and waiting for START. */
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

/** A beat this many seconds before the clock's current reading. */
async function beatSecondsAgo(seconds: number): Promise<void> {
  await recordBeat(
    harness.db,
    WORKER_PROCESS,
    new Date(harness.clock.now().getTime() - seconds * MS_PER_SECOND),
  );
}

async function outages() {
  return harness.db.select().from(outage).orderBy(asc(outage.startedAt));
}

async function outbound(purpose?: string): Promise<readonly MessageLog[]> {
  const rows = await harness.db
    .select()
    .from(messageLog)
    .where(eq(messageLog.direction, 'outbound'))
    .orderBy(asc(messageLog.createdAt));
  return purpose ? rows.filter((row) => row.purpose === purpose) : rows;
}

describe('a healthy system', () => {
  it('opens no outage, sends nothing and pings the dead-man URL', async () => {
    await underwayJourney();
    await beatSecondsAgo(10);

    const verdict = await runWatchdogCycle(deps);

    expect(verdict.healthy).toBe(true);
    expect(await outages()).toEqual([]);
    expect(harness.gateway.sent).toEqual([]);
    expect(pinged).toEqual([DEADMAN_URL]);
  });

  it('is healthy with no Journey underway and no worker beat yet is not healthy', async () => {
    const verdict = await runWatchdogCycle(deps);

    expect(verdict.healthy).toBe(false);
    expect(verdict.reasons).toEqual(['worker_heartbeat_missing']);
  });
});

// protects: the Live Board can count down to the next check because each cycle records when it ran
// fails_when: a cycle leaves no record, records another time than the clock's, or records nothing when the worker is dead
// no_claim: does not prove the board shows it; that is tests/integration/live-board.test.ts
describe('the Watchdog recording its own check', () => {
  it('writes the clock reading after a healthy cycle and after an unhealthy one', async () => {
    await beatSecondsAgo(10);
    await runWatchdogCycle(deps);
    expect(await readBeat(harness.db, WATCHDOG_PROCESS)).toEqual(harness.clock.now());

    harness.clock.advanceMinutes(5);
    const verdict = await runWatchdogCycle(deps);
    expect(verdict.healthy).toBe(false);
    expect(await readBeat(harness.db, WATCHDOG_PROCESS)).toEqual(harness.clock.now());
  });
});

describe('a dead worker', () => {
  it('opens one outage and texts the Traveller and the Monitor once each', async () => {
    const active = await underwayJourney();
    await beatSecondsAgo(600);

    const verdict = await runWatchdogCycle(deps);

    expect(verdict.healthy).toBe(false);
    expect(verdict.reasons).toEqual(['worker_heartbeat_stale']);

    const open = await outages();
    expect(open).toHaveLength(1);
    expect(open[0]?.endedAt).toBeNull();
    expect(open[0]?.reasons).toBe('worker_heartbeat_stale');
    expect(open[0]?.startedAt).toEqual(NOW);

    expect(harness.gateway.sent).toHaveLength(2);
    expect(harness.gateway.sent[0]).toMatchObject({
      to: fixture.traveller.phone,
      from: fixture.company.smsNumber,
      body: degradedModeTraveller({ monitorPhone: fixture.monitor.phone }),
    });
    expect(harness.gateway.sent[1]).toMatchObject({
      to: fixture.monitor.phone,
      body: degradedModeMonitor({
        travellerName: fixture.traveller.name,
        travellerPhone: fixture.traveller.phone,
      }),
    });

    const rows = await outbound();
    expect(rows.map((row) => row.purpose)).toEqual([
      'degraded_mode_traveller',
      'degraded_mode_monitor',
    ]);
    expect(rows.every((row) => row.journeyId === active.id)).toBe(true);
  });

  it('sends the Traveller the wording SPEC.md Reliability 4 fixes', async () => {
    await underwayJourney();
    await beatSecondsAgo(600);

    await runWatchdogCycle(deps);

    expect(harness.gateway.sent[0]?.body).toBe(
      `Waycheck monitoring is interrupted. Your Monitor has been told. Call ${fixture.monitor.phone} if you need help.`,
    );
  });

  it('does not ping the dead-man URL, so the outside witness raises its own alarm', async () => {
    await underwayJourney();
    await beatSecondsAgo(600);

    await runWatchdogCycle(deps);

    expect(pinged).toEqual([]);
  });

  it('records the rows as sent rather than pending, so the outbox cannot send them again', async () => {
    await underwayJourney();
    await beatSecondsAgo(600);

    await runWatchdogCycle(deps);

    const rows = await outbound();
    expect(rows.map((row) => row.status)).toEqual(['sent', 'sent']);
    expect(rows.every((row) => row.providerSid !== null)).toBe(true);
    // The Watchdog has no `enqueue` at all, and this proves the consequence:
    // nothing it sent is waiting on the queue it is watching.
    expect(harness.enqueued).toEqual([]);
  });

  it('opens no second outage and sends no second text on the next cycle', async () => {
    await underwayJourney();
    await beatSecondsAgo(600);

    await runWatchdogCycle(deps);
    harness.clock.advanceSeconds(60);
    await beatSecondsAgo(660);
    await runWatchdogCycle(deps);

    expect(await outages()).toHaveLength(1);
    expect(harness.gateway.sent).toHaveLength(2);
    expect(await outbound()).toHaveLength(2);
  });

  it('opens an outage with nobody to text when no Journey is underway', async () => {
    await beatSecondsAgo(600);

    await runWatchdogCycle(deps);

    expect(await outages()).toHaveLength(1);
    expect(harness.gateway.sent).toEqual([]);
  });

  it('leaves a failed row and an error line when a Degraded Mode text cannot be sent', async () => {
    await underwayJourney();
    await beatSecondsAgo(600);
    harness.gateway.failTimes(1);

    await runWatchdogCycle(deps);

    const rows = await outbound();
    expect(rows).toHaveLength(2);
    // Invariant 1: the Traveller's text failed visibly, and the Monitor still
    // got theirs. One unreachable phone does not silence the rest.
    expect(rows[0]).toMatchObject({ purpose: 'degraded_mode_traveller', status: 'failed' });
    expect(rows[0]?.error).toContain('FakeGateway');
    expect(rows[1]).toMatchObject({ purpose: 'degraded_mode_monitor', status: 'sent' });
    expect(
      harness.logs.some(
        (line) => line.level === 'error' && line.msg === 'watchdog: a direct send failed',
      ),
    ).toBe(true);
  });
});

describe('a text that is sent but cannot be recorded', () => {
  it('counts as sent, says so in the log, and is not marked failed', async () => {
    const active = await underwayJourney();
    await beatSecondsAgo(600);

    // A provider that hands back a SID already in `message_log`. The unique
    // index on `provider_sid` then refuses the update that records the send,
    // which is the one case where the text is gone and the record is not.
    await harness.db.insert(messageLog).values({
      companyId: fixture.company.id,
      personId: fixture.traveller.id,
      journeyId: active.id,
      direction: 'outbound',
      purpose: 'start_confirmation',
      body: 'an earlier text',
      status: 'sent',
      providerSid: 'DUPLICATE-SID',
      dedupeKey: `start_confirmation:${active.id}`,
    });

    await runWatchdogCycle({
      ...deps,
      gateway: {
        sendSms: async () => ({ providerSid: 'DUPLICATE-SID' }),
        // The Watchdog never places a call: Degraded Mode is a text.
        placeCall: () => Promise.reject(new Error('the Watchdog must not place calls')),
        probe: () => Promise.reject(new Error('the Watchdog does not check messaging')),
      },
    });

    const degraded = await outbound('degraded_mode_traveller');
    expect(degraded).toHaveLength(1);
    // Not `failed`: the Traveller was told, and a `failed` row would read as
    // nobody having been told.
    expect(degraded[0]?.status).toBe('sending');
    expect(
      harness.logs.some(
        (line) =>
          line.level === 'error' &&
          line.msg === 'watchdog: the text was sent but recording it failed',
      ),
    ).toBe(true);
    expect(
      harness.logs.some((line) => line.msg === 'watchdog: a direct send failed'),
    ).toBe(false);
  });
});

describe('recovery', () => {
  it('closes the outage and texts both people that monitoring is back', async () => {
    await underwayJourney();
    await beatSecondsAgo(600);
    await runWatchdogCycle(deps);

    harness.clock.advanceMinutes(5);
    const recoveredAt = harness.clock.now();
    await beatSecondsAgo(5);

    const verdict = await runWatchdogCycle(deps);

    expect(verdict.healthy).toBe(true);

    const all = await outages();
    expect(all).toHaveLength(1);
    expect(all[0]?.endedAt).toEqual(recoveredAt);

    const restored = await outbound();
    expect(restored.map((row) => row.purpose)).toEqual([
      'degraded_mode_traveller',
      'degraded_mode_monitor',
      'monitoring_restored_traveller',
      'monitoring_restored_monitor',
    ]);
    expect(harness.gateway.sent[2]?.body).toBe(monitoringRestored());
    expect(harness.gateway.sent[3]?.to).toBe(fixture.monitor.phone);
    expect(pinged).toEqual([DEADMAN_URL]);
  });

  it('sends no second recovery text on the cycle after it recovered', async () => {
    await underwayJourney();
    await beatSecondsAgo(600);
    await runWatchdogCycle(deps);

    harness.clock.advanceMinutes(5);
    await beatSecondsAgo(5);
    await runWatchdogCycle(deps);

    harness.clock.advanceSeconds(60);
    await beatSecondsAgo(5);
    await runWatchdogCycle(deps);

    expect(await outbound()).toHaveLength(4);
    expect(harness.gateway.sent).toHaveLength(4);
  });

  it('opens a fresh outage, not the old one, when the worker dies a second time', async () => {
    await underwayJourney();
    await beatSecondsAgo(600);
    await runWatchdogCycle(deps);

    harness.clock.advanceMinutes(5);
    await beatSecondsAgo(5);
    await runWatchdogCycle(deps);

    harness.clock.advanceMinutes(60);
    await beatSecondsAgo(1200);
    await runWatchdogCycle(deps);

    const all = await outages();
    expect(all).toHaveLength(2);
    expect(all[0]?.endedAt).not.toBeNull();
    expect(all[1]?.endedAt).toBeNull();
    // Six texts: degraded, restored, degraded again. The dedupe keys carry the
    // outage id, so a second outage is announced rather than swallowed.
    expect(await outbound()).toHaveLength(6);
  });
});

describe('the outbox', () => {
  it('never resurrects a Watchdog row left stranded in sending', async () => {
    await underwayJourney();
    await beatSecondsAgo(600);
    harness.gateway.failAlways();
    // Fails the send, which leaves a `failed` row; then put it back to `sending`
    // to stand for a Watchdog that died between reserving the row and sending.
    await runWatchdogCycle(deps);
    await harness.db
      .update(messageLog)
      .set({ status: 'sending' })
      .where(eq(messageLog.purpose, 'degraded_mode_traveller'));

    const cutoff = new Date(harness.clock.now().getTime() + 60 * MS_PER_MINUTE);
    const recovered = await recoverStrandedClaims(harness.db, cutoff, harness.clock.now());

    expect(recovered).toEqual([]);
  });
});

describe('fail closed', () => {
  it('refuses START while an outage is open and leaves the Journey ready', async () => {
    const ready = await readyJourney();
    await beatSecondsAgo(600);
    await runWatchdogCycle(deps);

    await handleInbound(harness.deps, {
      to: fixture.company.smsNumber,
      from: fixture.traveller.phone,
      body: 'START',
      providerSid: 'SM0001',
    });

    const [after] = await harness.db.select().from(journey).where(eq(journey.id, ready.id));
    expect(after?.state).toBe('ready');
    expect(after?.startedAt).toBeNull();

    const refusal = await outbound('start_refused_degraded');
    expect(refusal).toHaveLength(1);
    expect(refusal[0]?.body).toBe(startRefusedDegraded());
    // No Check-in timers were armed, which is the point: nothing would have run.
    expect(harness.enqueued.filter((job) => job.queue === 'checkin.prompt')).toEqual([]);
  });

  it('allows START once the outage has closed', async () => {
    const ready = await readyJourney();
    await beatSecondsAgo(600);
    await runWatchdogCycle(deps);

    harness.clock.advanceMinutes(5);
    await beatSecondsAgo(5);
    await runWatchdogCycle(deps);

    await checkSourcesInDaylight(harness, ready.id);
    await handleInbound(harness.deps, {
      to: fixture.company.smsNumber,
      from: fixture.traveller.phone,
      body: 'START',
      providerSid: 'SM0002',
    });

    const [after] = await harness.db.select().from(journey).where(eq(journey.id, ready.id));
    expect(after?.state).toBe('underway');
    expect(await outbound('start_confirmation')).toHaveLength(1);
  });
});

describe('Degraded Mode and its recovery reach the Admins', () => {
  // protects: each Admin of the Company is emailed the Degraded Mode notice once however many cycles the outage lasts; the Monitor is not
  // fails_when: an Admin is emailed twice across cycles, or a Monitor is emailed the platform notice
  // no_claim: does not prove the email leaves the host (LogMailer records it)
  it('emails each Admin once across the cycles of one outage', async () => {
    await seedAdmins();
    await beatSecondsAgo(600);
    await runWatchdogCycle(deps);
    harness.clock.advanceMinutes(5);
    await beatSecondsAgo(600);
    await runWatchdogCycle(deps);

    expect(harness.mailer.sent.map((m) => m.to).sort()).toEqual(['a@example.com', 'b@example.com']);
    expect(harness.mailer.sent[0]?.subject).toBe(
      'Waycheck is in Degraded Mode: monitoring is interrupted',
    );
  });

  // protects: recovery emails each Admin once, and a healthy cycle after it sends nothing more
  // fails_when: the restored notice is repeated on every healthy cycle
  // no_claim: does not cover the texts, which the recovery describe covers
  it('emails each Admin once on recovery, and not again on the next healthy cycle', async () => {
    await seedAdmins();
    await beatSecondsAgo(600);
    await runWatchdogCycle(deps);
    harness.clock.advanceMinutes(5);
    await beatSecondsAgo(5);
    await runWatchdogCycle(deps);
    harness.clock.advanceMinutes(5);
    await beatSecondsAgo(5);
    await runWatchdogCycle(deps);

    const restored = harness.mailer.sent.filter((m) => m.subject === 'Waycheck monitoring is restored');
    expect(restored.map((m) => m.to).sort()).toEqual(['a@example.com', 'b@example.com']);
  });

  // protects: an outage with no Admin to email is logged at error, so the silence is visible
  // fails_when: the outage opens with no record that nobody was emailed
  // no_claim: does not cover the Admins' own inboxes
  it('logs an error when there is no Admin to email', async () => {
    await beatSecondsAgo(600);
    await runWatchdogCycle(deps);

    expect(harness.mailer.sent).toEqual([]);
    const errors = harness.logs.filter((line) => line.level === 'error').map((line) => line.msg);
    expect(errors).toContain('watchdog: Degraded Mode has no Admin to email');
  });

  /** Two Admins of the Company and a Monitor, who is not emailed about the platform. */
  async function seedAdmins(): Promise<void> {
    await harness.db
      .insert(authOrganization)
      .values({ id: fixture.company.id, name: 'Test Co', slug: 'test-co', createdAt: NOW });
    const members = [
      { email: 'a@example.com', role: 'admin' },
      { email: 'b@example.com', role: 'admin' },
      { email: 'monitor@example.com', role: 'monitor' },
    ];
    for (const [index, member] of members.entries()) {
      const userId = `auth-watchdog-${String(index)}`;
      await harness.db.insert(authUser).values({
        id: userId,
        name: member.email,
        email: member.email,
        emailVerified: true,
        createdAt: NOW,
        updatedAt: NOW,
      });
      await harness.db.insert(authMember).values({
        id: `member-watchdog-${String(index)}`,
        organizationId: fixture.company.id,
        userId,
        role: member.role,
        createdAt: NOW,
      });
    }
  }
});
