import { asc, eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';

import { acknowledgeFlaggedCheckIns } from '@/server/console/check-in-actions';
import { checkIn, journey, messageLog, type CheckIn, type Journey, type MessageLog } from '@/server/db/schema';
import {
  arrivalThanks,
  checkInNoneDue,
  checkInReprompt,
  monitorArrivalNotice,
  monitorWillCall,
} from '@/server/domain/messages';
import { handleInbound } from '@/server/inbound/handle-inbound';
import { runArrivalAlert } from '@/server/jobs/handlers/arrival-alert';
import { runArrivalPrompt } from '@/server/jobs/handlers/arrival-prompt';
import { runCheckInPrompt } from '@/server/jobs/handlers/checkin-prompt';
import { runCheckInVoiceWindow } from '@/server/jobs/handlers/checkin-voice-window';
import { runCheckInWindow } from '@/server/jobs/handlers/checkin-window';

import {
  createHarness,
  seedFixture,
  truncateAll,
  type Fixture,
  type Harness,
} from './support/harness';
import { checkSourcesInDaylight, offerRoutes } from './support/declare';

/**
 * card:
 *   protects: the Journey loop as a Traveller drives it by text. START begins the
 *     watch with the right Check-in schedule and timers, OK answers a Check-in
 *     early or late, an unclear reply earns exactly one re-prompt, ARRIVED and a
 *     prompted YES close the Journey, and a prompted NO alerts the Monitor once
 *   fails_when: START creates the wrong number of Check-ins or arms no timer, a
 *     second START doubles the schedule, an OK confirms nothing or alerts the
 *     Monitor, a late OK erases flag_alerted_at, YES closes a Journey that was
 *     never asked, NO changes state or double-alerts, or an unclear reply loops
 *   no_claim: does not prove a text reaches a phone (the outbox queues a
 *     message_log row; FakeGateway stands in for Twilio) and does not exercise
 *     real pg-boss scheduling, which is the durability and end-to-end tests. The
 *     timer jobs are called directly at the instant the clock is set to
 */

/** 10:00 in America/Edmonton, the Company time zone in the fixture. */
const START = new Date('2026-07-15T16:00:00.000Z');
/** 14:30 in Edmonton: the declared departure, and when the Traveller texts START. */
const DEPARTURE = new Date('2026-07-15T20:30:00.000Z');
const MS_PER_MINUTE = 60_000;

let harness: Harness;
let fixture: Fixture;
let sid = 0;

beforeEach(async () => {
  harness = createHarness(START);
  await truncateAll(harness.db);
  fixture = await seedFixture(harness.db);
  sid = 0;
});

function minutesAfter(instant: Date, minutes: number): Date {
  return new Date(instant.getTime() + minutes * MS_PER_MINUTE);
}

/** One inbound text from the Traveller, at whatever the clock currently reads. */
async function text(body: string) {
  sid += 1;
  return handleInbound(harness.deps, {
    to: fixture.company.smsNumber,
    from: fixture.traveller.phone,
    body,
    providerSid: `SM${String(sid).padStart(4, '0')}`,
  });
}

async function outbound(purpose?: string): Promise<readonly MessageLog[]> {
  const rows = await harness.db
    .select()
    .from(messageLog)
    .where(eq(messageLog.direction, 'outbound'))
    .orderBy(asc(messageLog.createdAt));
  return purpose ? rows.filter((row) => row.purpose === purpose) : rows;
}

async function soleJourney(): Promise<Journey> {
  const rows = await harness.db.select().from(journey);
  if (rows.length !== 1 || !rows[0]) {
    throw new Error(`expected exactly one Journey, found ${rows.length}`);
  }
  return rows[0];
}

async function checkIns(): Promise<readonly CheckIn[]> {
  return harness.db.select().from(checkIn).orderBy(asc(checkIn.seq));
}

function queued(queue: string) {
  return harness.enqueued.filter((job) => job.queue === queue);
}

/**
 * Declares a Journey over SMS and leaves it `ready`. The declaration itself is
 * covered by declaration.test.ts; here it is the fixture.
 */
async function declareReady(route = '1'): Promise<Journey> {
  harness.clock.set(START);
  for (const body of ['JOURNEY', 'Calgary', 'Red Deer', '14:30']) {
    harness.clock.advanceSeconds(1);
    await text(body);
  }
  await offerRoutes(harness, (await soleJourney()).id);
  for (const body of [route, '7', '1', '1', '1', '1', 'NO', 'YES', 'YES']) {
    harness.clock.advanceSeconds(1);
    await text(body);
  }
  const ready = await soleJourney();
  expect(ready.state).toBe('ready');
  return ready;
}

/** A Journey underway, started at its declared departure time. */
async function startJourney(route = '1'): Promise<Journey> {
  const ready = await declareReady(route);
  await checkSourcesInDaylight(harness, ready.id);
  harness.clock.set(DEPARTURE);
  await text('START');
  return soleJourney();
}

/** Fires the Check-in prompt job at its due time, as the worker would. */
async function promptCheckIn(row: CheckIn): Promise<CheckIn> {
  harness.clock.set(row.dueAt);
  await runCheckInPrompt(harness.deps, { checkInId: row.id });
  const [after] = await harness.db.select().from(checkIn).where(eq(checkIn.id, row.id));
  if (!after) throw new Error(`check_in ${row.id} vanished`);
  return after;
}

function firstCheckIn(rows: readonly CheckIn[]): CheckIn {
  const [first] = rows;
  if (!first) throw new Error('the Journey has no Check-ins');
  return first;
}

describe('START', () => {
  it('starts a 3-hour Journey with two Check-ins, an hour apart', async () => {
    const underway = await startJourney();

    expect(underway.state).toBe('underway');
    expect(underway.startedAt?.getTime()).toBe(DEPARTURE.getTime());

    const rows = await checkIns();
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.dueAt.getTime())).toEqual([
      minutesAfter(DEPARTURE, 60).getTime(),
      minutesAfter(DEPARTURE, 120).getTime(),
    ]);
    expect(rows.map((row) => row.total)).toEqual([2, 2]);
    expect(rows.map((row) => row.state)).toEqual(['scheduled', 'scheduled']);
  });

  it('confirms the start and names the Monitor the Traveller can call', async () => {
    await startJourney();

    const [confirmation, ...extra] = await outbound('start_confirmation');
    expect(extra).toHaveLength(0);
    expect(confirmation?.body).toContain(fixture.monitor.name);
    expect(confirmation?.body).toContain(fixture.monitor.phone);
    // The wall times the Traveller is told are the Check-ins just created.
    expect(confirmation?.body).toContain('15:30, 16:30');
    expect(confirmation?.personId).toBe(fixture.traveller.id);
  });

  it('arms a prompt job per Check-in and the arrival prompt', async () => {
    await startJourney();
    const rows = await checkIns();

    const prompts = queued('checkin.prompt');
    expect(prompts.map((job) => job.options?.startAfter?.getTime())).toEqual(
      rows.map((row) => row.dueAt.getTime()),
    );

    const [arrival, ...extraArrivals] = queued('arrival.prompt');
    expect(extraArrivals).toHaveLength(0);
    // 3 hours declared, so the effective arrival is START plus 3 hours.
    expect(arrival?.options?.startAfter?.getTime()).toBe(minutesAfter(DEPARTURE, 180).getTime());
  });

  it('schedules one Check-in at the midpoint of a 90-minute Journey', async () => {
    // Route 3 runs from 14:30 to 16:00 in Edmonton.
    await startJourney('3');

    const rows = await checkIns();
    expect(rows).toHaveLength(1);
    expect(firstCheckIn(rows).dueAt.getTime()).toBe(minutesAfter(DEPARTURE, 45).getTime());
  });

  it('does not double the schedule when a second START arrives', async () => {
    await startJourney();
    harness.clock.advanceSeconds(30);
    await text('START');

    expect(await checkIns()).toHaveLength(2);
    expect(await outbound('start_confirmation')).toHaveLength(1);
  });
});

describe('OK', () => {
  it('confirms a prompted Check-in and tells the Monitor nothing', async () => {
    await startJourney();
    const prompted = await promptCheckIn(firstCheckIn(await checkIns()));
    expect(prompted.state).toBe('prompted');

    harness.clock.advanceMinutes(2);
    await text('OK');

    const [confirmed] = await checkIns();
    expect(confirmed?.state).toBe('confirmed');
    expect(confirmed?.repliedAt?.getTime()).toBe(harness.clock.now().getTime());
    expect(await outbound('monitor_alert_missed_checkin')).toHaveLength(0);
  });

  it('confirms a flagged Check-in late and keeps the alert on the record', async () => {
    await startJourney();
    const prompted = await promptCheckIn(firstCheckIn(await checkIns()));

    // The full ladder: the SMS window places the Voice Confirmation, and only
    // the keypress window flags and alerts (`SPEC.md` "Escalation ladders").
    harness.clock.advanceMinutes(harness.config.checkInReplyWindowMin);
    await runCheckInWindow(harness.deps, { checkInId: prompted.id });
    harness.clock.advanceMinutes(harness.config.voiceReplyWindowMin);
    await runCheckInVoiceWindow(harness.deps, { checkInId: prompted.id });
    const [flagged] = await checkIns();
    expect(flagged?.state).toBe('flagged');
    expect(await outbound('monitor_alert_missed_checkin')).toHaveLength(1);

    harness.clock.advanceMinutes(5);
    await text('OK');

    const [confirmed] = await checkIns();
    expect(confirmed?.state).toBe('confirmed');
    expect(confirmed?.flagAlertedAt?.getTime()).toBe(flagged?.flagAlertedAt?.getTime());
    // The Monitor was told once, and a late answer does not tell them again.
    expect(await outbound('monitor_alert_missed_checkin')).toHaveLength(1);
  });

  // protects: an OK answers the prompt the Traveller was just sent, even when an older Check-in
  //   is still acknowledged after the Monitor said they were calling
  // fails_when: the acknowledged Check-in takes the OK and the fresh prompt escalates to the Monitor
  // no_claim: does not cover a reply that arrives before the prompt is sent
  it('answers the fresh prompt, not an older acknowledged Check-in', async () => {
    await startJourney();
    const [first, second] = await checkIns();
    const prompted = await promptCheckIn(first!);

    // The full ladder, so the first Check-in is flagged and the Monitor was told.
    harness.clock.advanceMinutes(harness.config.checkInReplyWindowMin);
    await runCheckInWindow(harness.deps, { checkInId: prompted.id });
    harness.clock.advanceMinutes(harness.config.voiceReplyWindowMin);
    await runCheckInVoiceWindow(harness.deps, { checkInId: prompted.id });

    const acknowledged = await acknowledgeFlaggedCheckIns(harness.deps, {
      companyId: fixture.company.id,
      journeyId: (await soleJourney()).id,
      userId: 'user-owner',
    });
    expect(acknowledged.kind).toBe('acknowledged');

    await promptCheckIn(second!);
    harness.clock.advanceMinutes(1);
    await text('OK');

    expect((await checkIns()).map((row) => row.state)).toEqual(['acknowledged', 'confirmed']);
  });

  it('says so when no Check-in is due', async () => {
    await startJourney();
    harness.clock.advanceMinutes(1);
    await text('OK');

    const [reply, ...extra] = await outbound('checkin_none_due');
    expect(extra).toHaveLength(0);
    expect(reply?.body).toBe(checkInNoneDue());
    expect((await checkIns()).map((row) => row.state)).toEqual(['scheduled', 'scheduled']);
  });
});

describe('an unclear reply', () => {
  it('re-prompts once while a Check-in is awaiting an answer, then stays quiet', async () => {
    await startJourney();
    const prompted = await promptCheckIn(firstCheckIn(await checkIns()));

    harness.clock.advanceMinutes(1);
    await text('whats this');
    const [once] = await checkIns();
    expect(once?.reprompted).toBe(true);
    const reprompts = await outbound('checkin_reprompt');
    expect(reprompts).toHaveLength(1);
    expect(reprompts[0]?.body).toBe(checkInReprompt());

    harness.clock.advanceMinutes(1);
    await text('still talking');
    expect(await outbound('checkin_reprompt')).toHaveLength(1);

    // A second unclear reply counts as no reply, so the window still flags it.
    // The full ladder: the SMS window places the Voice Confirmation, and only
    // the keypress window flags and alerts (`SPEC.md` "Escalation ladders").
    harness.clock.advanceMinutes(harness.config.checkInReplyWindowMin);
    await runCheckInWindow(harness.deps, { checkInId: prompted.id });
    harness.clock.advanceMinutes(harness.config.voiceReplyWindowMin);
    await runCheckInVoiceWindow(harness.deps, { checkInId: prompted.id });
    const [flagged] = await checkIns();
    expect(flagged?.state).toBe('flagged');
    expect(await outbound('monitor_alert_missed_checkin')).toHaveLength(1);
  });

  it('is logged and left alone when nothing is awaiting a reply', async () => {
    await startJourney();
    const before = (await outbound()).length;

    harness.clock.advanceMinutes(1);
    await text('are we there yet');

    expect(await outbound()).toHaveLength(before);
    expect((await soleJourney()).state).toBe('underway');
  });
});

describe('arrival', () => {
  /** Fires the arrival prompt job at the effective arrival time. */
  async function promptArrival(journeyId: string): Promise<void> {
    harness.clock.set(minutesAfter(DEPARTURE, 180));
    await runArrivalPrompt(harness.deps, { journeyId });
  }

  it('closes the Journey on ARRIVED, without waiting to be asked', async () => {
    const underway = await startJourney();
    harness.clock.advanceMinutes(170);
    await text('ARRIVED');

    const arrived = await soleJourney();
    expect(arrived.state).toBe('arrived');
    expect(arrived.closeReason).toBe('arrived');
    expect(arrived.arrivedAt?.getTime()).toBe(harness.clock.now().getTime());

    const [thanks, ...extra] = await outbound('arrival_thanks');
    expect(extra).toHaveLength(0);
    expect(thanks?.body).toBe(arrivalThanks({ destination: 'Red Deer' }));
    expect(thanks?.journeyId).toBe(underway.id);
  });

  // protects: the Monitor hears when their Traveller closes a Journey by text, once, in the fixed words
  // fails_when: the notice is missing, goes to the wrong person, is sent twice, or names the wrong time
  // no_claim: does not cover delivery, or the Monitor close from the Console
  it('tells the Monitor once when the Traveller arrives', async () => {
    const underway = await startJourney();
    harness.clock.advanceMinutes(170);
    await text('ARRIVED');

    const [notice, ...extra] = await outbound('monitor_arrival_notice');
    expect(extra).toHaveLength(0);
    expect(notice).toMatchObject({
      personId: fixture.monitor.id,
      journeyId: underway.id,
      dedupeKey: `monitor_arrival_notice:${underway.id}`,
      body: monitorArrivalNotice({
        travellerName: fixture.traveller.name,
        destination: 'Red Deer',
        arrivedAt: harness.clock.now(),
        zone: fixture.company.timeZone,
      }),
    });
  });

  it('treats YES as an arrival only once the prompt has been sent', async () => {
    const underway = await startJourney();

    harness.clock.advanceMinutes(10);
    await text('YES');
    expect((await soleJourney()).state).toBe('underway');
    expect(await outbound('arrival_thanks')).toHaveLength(0);

    await promptArrival(underway.id);
    harness.clock.advanceMinutes(2);
    await text('YES');

    expect((await soleJourney()).state).toBe('arrived');
    expect(await outbound('arrival_thanks')).toHaveLength(1);
  });

  it('alerts the Monitor once on NO and leaves the Journey underway', async () => {
    const underway = await startJourney();
    await promptArrival(underway.id);

    harness.clock.advanceMinutes(2);
    await text('NO');

    const after = await soleJourney();
    expect(after.state).toBe('underway');

    const [alert, ...extraAlerts] = await outbound('monitor_alert_not_arrived');
    expect(extraAlerts).toHaveLength(0);
    expect(alert?.personId).toBe(fixture.monitor.id);
    expect(alert?.body).toContain(fixture.traveller.name);
    expect(alert?.body).toContain('17:30');

    const [willCall, ...extraCalls] = await outbound('monitor_will_call');
    expect(extraCalls).toHaveLength(0);
    expect(willCall?.body).toBe(monitorWillCall({ monitorName: fixture.monitor.name }));

    // The waiting alert job must not alert a second time under the same key.
    harness.clock.advanceMinutes(harness.config.arrivalAlertWaitMin);
    await runArrivalAlert(harness.deps, { journeyId: underway.id });
    expect(await outbound('monitor_alert_not_arrived')).toHaveLength(1);
  });
});

describe('inbound texts and their Journey', () => {
  // protects: a Journey's timeline can show the Traveller's own words, from JOURNEY onwards
  // fails_when: an inbound row keeps a null journey_id after the Traveller has a Journey
  // no_claim: older rows are not backfilled
  it('links each Traveller text to the Journey it belongs to', async () => {
    const underway = await startJourney();
    harness.clock.advanceMinutes(10);
    await text('OK');

    const inbound = await harness.db
      .select()
      .from(messageLog)
      .where(eq(messageLog.direction, 'inbound'));
    expect(inbound.length).toBeGreaterThan(13);
    expect(inbound.every((row) => row.journeyId === underway.id)).toBe(true);
  });
});
