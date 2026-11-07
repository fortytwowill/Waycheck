import { eq } from 'drizzle-orm';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createScheduled, transitionCheckIn } from '@/server/db/repo/check-in';
import { transitionJourney } from '@/server/db/repo/journey';
import { checkIn, journey, messageLog, type CheckIn, type Journey, type MessageLog } from '@/server/db/schema';
import { checkInPrompt, monitorAlertMissedCheckIn } from '@/server/domain/messages';
import { checkInDueTimes } from '@/server/domain/schedule';
import { runCheckInPrompt } from '@/server/jobs/handlers/checkin-prompt';
import { runCheckInVoiceWindow } from '@/server/jobs/handlers/checkin-voice-window';
import { runCheckInWindow } from '@/server/jobs/handlers/checkin-window';

import { createHarness, seedFixture, truncateAll, type Fixture, type Harness } from './support/harness';

/**
 * card:
 *   protects: the Check-in half of the timer loop. A scheduled Check-in is
 *     prompted once at its due time, an unanswered one is flagged and produces
 *     exactly one Monitor alert however many times the job runs, and a Check-in
 *     the Traveller has answered produces no alert at all
 *   fails_when: a prompt or an alert is sent twice, a missed Check-in produces
 *     no alert, an answered Check-in alerts the Monitor, a late confirmation
 *     erases flag_alerted_at, or the reply window is not honoured
 *   no_claim: does not prove a text reaches a phone (the outbox queues a
 *     message_log row; FakeGateway stands in for Twilio) and does not exercise
 *     the inbound path: an `OK` reply is stood in for by the transition the
 *     inbound handler performs, and real pg-boss scheduling is proven by the
 *     durability test, not by the recorded Enqueue port used here
 */

/** 10:00 in America/Edmonton, the Company time zone in the fixture. */
const START = new Date('2026-07-15T16:00:00.000Z');
const MS_PER_MINUTE = 60_000;
/** A three-hour Journey, which docs/BACKEND.md schedules at +60 and +120. */
const DURATION_MIN = 180;
const EXPECTED_CHECK_INS = 2;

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

function minutesAfter(instant: Date, minutes: number): Date {
  return new Date(instant.getTime() + minutes * MS_PER_MINUTE);
}

interface Started {
  readonly journey: Journey;
  readonly checkIns: readonly CheckIn[];
}

/**
 * An underway Journey with its Check-ins, built directly rather than through
 * `START`: the inbound path is another step, and these tests are about what the
 * timers do with rows that already exist.
 */
async function startJourney(durationMin = DURATION_MIN): Promise<Started> {
  const arrival = minutesAfter(START, durationMin);
  const [row] = await harness.db
    .insert(journey)
    .values({
      companyId: fixture.company.id,
      travellerId: fixture.traveller.id,
      monitorId: fixture.monitor.id,
      state: 'underway',
      startPoint: 'Calgary',
      destination: 'Edmonton',
      plannedDeparture: START,
      expectedArrival: arrival,
      handsFree: true,
      startedAt: START,
      lastInboundAt: START,
      createdAt: START,
      updatedAt: START,
    })
    .returning();
  if (!row) throw new Error('fixture: the journey insert returned no row');

  const checkIns = await createScheduled(harness.db, row.id, checkInDueTimes(START, arrival), START);
  return { journey: row, checkIns };
}

function firstCheckIn(started: Started): CheckIn {
  const [first] = started.checkIns;
  if (!first) throw new Error('fixture: the Journey has no Check-ins');
  return first;
}

async function reread(checkInId: string): Promise<CheckIn> {
  const [row] = await harness.db.select().from(checkIn).where(eq(checkIn.id, checkInId));
  if (!row) throw new Error(`check_in row ${checkInId} vanished`);
  return row;
}

async function outbound(purpose: string): Promise<readonly MessageLog[]> {
  return harness.db.select().from(messageLog).where(eq(messageLog.purpose, purpose));
}

/** Prompts Check-in 1 at its due time and returns the row as the handler left it. */
async function promptFirst(started: Started): Promise<CheckIn> {
  const first = firstCheckIn(started);
  harness.clock.set(first.dueAt);
  await runCheckInPrompt(harness.deps, { checkInId: first.id });
  return reread(first.id);
}

describe('checkin.prompt', () => {
  it('prompts a scheduled Check-in and schedules its reply window', async () => {
    const started = await startJourney();
    expect(started.checkIns).toHaveLength(EXPECTED_CHECK_INS);
    const first = firstCheckIn(started);

    const after = await promptFirst(started);

    expect(after.state).toBe('prompted');
    expect(after.promptSentAt?.toISOString()).toBe(first.dueAt.toISOString());

    const prompts = await outbound('checkin_prompt');
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatchObject({
      personId: fixture.traveller.id,
      journeyId: started.journey.id,
      status: 'pending',
      direction: 'outbound',
      body: checkInPrompt({ sequence: 1, total: EXPECTED_CHECK_INS }),
      dedupeKey: `checkin_prompt:${first.id}`,
    });

    expect(harness.enqueued).toEqual([
      { queue: 'message.send', payload: { messageId: prompts[0]?.id }, options: undefined },
      {
        queue: 'checkin.window',
        payload: { checkInId: first.id },
        options: {
          startAfter: minutesAfter(first.dueAt, harness.config.checkInReplyWindowMin),
          singletonKey: `checkin.window:${first.id}`,
        },
      },
    ]);
    expect(harness.gateway.sent).toHaveLength(0);
  });

  it('queues one prompt when the job runs twice', async () => {
    const started = await startJourney();
    const first = firstCheckIn(started);

    await promptFirst(started);
    await runCheckInPrompt(harness.deps, { checkInId: first.id });

    expect(await outbound('checkin_prompt')).toHaveLength(1);
    expect(harness.enqueued.filter((job) => job.queue === 'checkin.window')).toHaveLength(1);
  });

  it('does nothing once the Journey has arrived', async () => {
    const started = await startJourney();
    const first = firstCheckIn(started);
    await transitionJourney(
      harness.db,
      started.journey,
      'arrived',
      { arrivedAt: START, closeReason: 'arrived' },
      START,
    );

    harness.clock.set(first.dueAt);
    await runCheckInPrompt(harness.deps, { checkInId: first.id });

    expect((await reread(first.id)).state).toBe('scheduled');
    expect(await outbound('checkin_prompt')).toHaveLength(0);
    expect(harness.enqueued).toHaveLength(0);
  });

  it('does nothing when the Check-in is already answered', async () => {
    const started = await startJourney();
    const prompted = await promptFirst(started);
    await transitionCheckIn(harness.db, prompted, 'confirmed', { repliedAt: START }, START);
    const before = harness.enqueued.length;

    await runCheckInPrompt(harness.deps, { checkInId: prompted.id });

    expect((await reread(prompted.id)).state).toBe('confirmed');
    expect(harness.enqueued).toHaveLength(before);
  });

  it('rejects a payload that is not a Check-in id', async () => {
    await expect(runCheckInPrompt(harness.deps, { checkInId: 'not-a-uuid' })).rejects.toThrow();
  });
});

describe('checkin.window', () => {
  it('places the Voice Confirmation rather than alerting the Monitor straight away', async () => {
    const started = await startJourney();
    const prompted = await promptFirst(started);

    harness.clock.advanceMinutes(harness.config.checkInReplyWindowMin);
    const calledAt = harness.clock.now();
    // Twice: invariant 3, one call however many times the job runs.
    await runCheckInWindow(harness.deps, { checkInId: prompted.id });
    await runCheckInWindow(harness.deps, { checkInId: prompted.id });

    const after = await reread(prompted.id);
    // `SPEC.md` "Escalation ladders": the call comes before the Monitor, and a
    // Check-in waiting for a keypress is still `prompted`.
    expect(after.state).toBe('prompted');
    expect(after.voiceCalledAt?.toISOString()).toBe(calledAt.toISOString());
    expect(await outbound('monitor_alert_missed_checkin')).toEqual([]);

    const calls = await outbound('checkin_voice_prompt');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      personId: fixture.traveller.id,
      journeyId: started.journey.id,
      channel: 'voice',
      status: 'pending',
      dedupeKey: `checkin_voice_prompt:${prompted.id}`,
    });

    // T2 is armed, and only once.
    const windows = harness.enqueued.filter((job) => job.queue === 'checkin.voice.window');
    expect(windows).toHaveLength(1);
    expect(windows[0]?.options?.startAfter).toEqual(
      new Date(calledAt.getTime() + harness.config.voiceReplyWindowMin * 60_000),
    );
  });

  it('places nothing once the Journey has arrived before T1', async () => {
    const started = await startJourney();
    const prompted = await promptFirst(started);

    // The Traveller answers the arrival prompt between the check-in prompt and
    // the window closing: the Journey is safe, so its stale check-in is
    // history and nobody gets called or alerted about it.
    await transitionJourney(
      harness.db,
      started.journey,
      'arrived',
      { arrivedAt: harness.clock.now(), closeReason: 'arrived' },
      harness.clock.now(),
    );

    await runCheckInWindow(harness.deps, { checkInId: prompted.id });

    expect((await reread(prompted.id)).state).toBe('prompted');
    expect(await outbound('checkin_voice_prompt')).toHaveLength(0);
    expect(harness.enqueued.filter((job) => job.queue === 'checkin.voice.window')).toHaveLength(0);
  });

  it('alerts the Monitor once the keypress window also closes unanswered', async () => {
    const started = await startJourney();
    const prompted = await promptFirst(started);

    harness.clock.advanceMinutes(harness.config.checkInReplyWindowMin);
    await runCheckInWindow(harness.deps, { checkInId: prompted.id });

    harness.clock.advanceMinutes(harness.config.voiceReplyWindowMin);
    const flaggedAt = harness.clock.now();
    await runCheckInVoiceWindow(harness.deps, { checkInId: prompted.id });
    await runCheckInVoiceWindow(harness.deps, { checkInId: prompted.id });

    const after = await reread(prompted.id);
    expect(after.state).toBe('flagged');
    expect(after.flagAlertedAt?.toISOString()).toBe(flaggedAt.toISOString());

    const alerts = await outbound('monitor_alert_missed_checkin');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      personId: fixture.monitor.id,
      journeyId: started.journey.id,
      status: 'pending',
      dedupeKey: `monitor_alert_missed_checkin:${prompted.id}`,
      body: monitorAlertMissedCheckIn({
        travellerName: fixture.traveller.name,
        travellerPhone: fixture.traveller.phone,
        sequence: 1,
        startPoint: 'Calgary',
        destination: 'Edmonton',
        dueAt: prompted.dueAt,
        zone: fixture.company.timeZone,
      }),
    });

    const alertId = alerts[0]?.id;
    const sends = harness.enqueued.filter(
      (job) =>
        job.queue === 'message.send' &&
        (job.payload as { messageId: string }).messageId === alertId,
    );
    expect(sends).toHaveLength(1);
  });

  it('alerts nobody once the Journey has arrived before T2', async () => {
    const started = await startJourney();
    const prompted = await promptFirst(started);

    await runCheckInWindow(harness.deps, { checkInId: prompted.id });
    expect((await reread(prompted.id)).state).toBe('prompted');

    // The call went out, but the Traveller texted the arrival answer before the
    // keypress window closed: the Monitor must never be paged for a safe,
    // closed Journey.
    await transitionJourney(
      harness.db,
      started.journey,
      'arrived',
      { arrivedAt: harness.clock.now(), closeReason: 'arrived' },
      harness.clock.now(),
    );

    await runCheckInVoiceWindow(harness.deps, { checkInId: prompted.id });

    expect((await reread(prompted.id)).state).toBe('prompted');
    expect(await outbound('monitor_alert_missed_checkin')).toHaveLength(0);
  });

  it('alerts nobody when the Traveller answered inside the window', async () => {
    const started = await startJourney();
    const prompted = await promptFirst(started);

    harness.clock.advanceMinutes(harness.config.checkInReplyWindowMin - 1);
    const confirmed = await transitionCheckIn(
      harness.db,
      prompted,
      'confirmed',
      { repliedAt: harness.clock.now() },
      harness.clock.now(),
    );

    harness.clock.advanceMinutes(2);
    await runCheckInWindow(harness.deps, { checkInId: prompted.id });

    const after = await reread(prompted.id);
    expect(after.state).toBe('confirmed');
    expect(after.repliedAt?.toISOString()).toBe(confirmed.repliedAt?.toISOString());
    expect(after.flagAlertedAt).toBeNull();
    expect(await outbound('monitor_alert_missed_checkin')).toHaveLength(0);
  });

  it('keeps flag_alerted_at when a flagged Check-in is confirmed late', async () => {
    const started = await startJourney();
    const prompted = await promptFirst(started);

    harness.clock.advanceMinutes(harness.config.checkInReplyWindowMin);
    await runCheckInWindow(harness.deps, { checkInId: prompted.id });
    harness.clock.advanceMinutes(harness.config.voiceReplyWindowMin);
    await runCheckInVoiceWindow(harness.deps, { checkInId: prompted.id });
    const flagged = await reread(prompted.id);

    harness.clock.advanceMinutes(10);
    const late = harness.clock.now();
    await transitionCheckIn(harness.db, flagged, 'confirmed', { repliedAt: late }, late);

    const after = await reread(prompted.id);
    expect(after.state).toBe('confirmed');
    expect(after.flagAlertedAt?.toISOString()).toBe(flagged.flagAlertedAt?.toISOString());
    expect(await outbound('monitor_alert_missed_checkin')).toHaveLength(1);
  });

  it('alerts nobody when the prompt never went out', async () => {
    const started = await startJourney();
    const first = firstCheckIn(started);

    harness.clock.advanceMinutes(harness.config.checkInReplyWindowMin);
    await runCheckInWindow(harness.deps, { checkInId: first.id });

    expect((await reread(first.id)).state).toBe('scheduled');
    expect(await outbound('monitor_alert_missed_checkin')).toHaveLength(0);
    expect(harness.enqueued).toHaveLength(0);
  });

  it('throws when the Check-in does not exist, so the failure is visible', async () => {
    await expect(
      runCheckInWindow(harness.deps, { checkInId: '00000000-0000-4000-8000-000000000000' }),
    ).rejects.toThrow();
  });
});
