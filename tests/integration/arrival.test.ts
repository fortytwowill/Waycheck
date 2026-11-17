import { eq } from 'drizzle-orm';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { transitionJourney } from '@/server/db/repo/journey';
import { journey, messageLog, type Journey, type MessageLog } from '@/server/db/schema';
import { arrivalPrompt, monitorAlertNotArrived } from '@/server/domain/messages';
import { runArrivalAlert } from '@/server/jobs/handlers/arrival-alert';
import { runArrivalPrompt } from '@/server/jobs/handlers/arrival-prompt';

import { createHarness, seedFixture, truncateAll, type Fixture, type Harness } from './support/harness';

/**
 * card:
 *   protects: the Arrival half of the timer loop. At the effective arrival time
 *     the Traveller gets exactly one arrival prompt, and silence for
 *     ARRIVAL_ALERT_WAIT_MIN produces exactly one Monitor alert however many
 *     times either job runs. A Journey that has arrived produces neither
 *   fails_when: a prompt or an alert is queued twice, an arrived Journey is
 *     prompted or alerted, the alert quotes the planned arrival instead of the
 *     effective one after a late START, or the wait is not honoured
 *   no_claim: does not prove a text reaches a phone (the outbox queues a
 *     message_log row; FakeGateway stands in for Twilio) and does not exercise
 *     the inbound path: `YES`, `NO` and `ARRIVED` belong to handleInbound, and
 *     real pg-boss scheduling is proven by the durability test, not by the
 *     recorded Enqueue port used here
 */

/** 10:00 in America/Edmonton, the Company time zone in the fixture. */
const START = new Date('2026-07-15T16:00:00.000Z');
const MS_PER_MINUTE = 60_000;
const DURATION_MIN = 180;
/** Minutes between the declared departure and the actual START. */
const LATE_START_MIN = 30;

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

/**
 * An underway Journey, built directly rather than through `START`: the inbound
 * path is another step, and these tests are about what the timers do with rows
 * that already exist. `lateByMin` moves the actual departure after the declared
 * one, which keeps the duration and so moves the effective arrival.
 */
async function startJourney(lateByMin = 0): Promise<Journey> {
  const startedAt = minutesAfter(START, lateByMin);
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
      expectedArrival: minutesAfter(START, DURATION_MIN),
      handsFree: true,
      startedAt,
      lastInboundAt: startedAt,
      createdAt: START,
      updatedAt: START,
    })
    .returning();
  if (!row) throw new Error('fixture: the journey insert returned no row');
  return row;
}

async function reread(journeyId: string): Promise<Journey> {
  const [row] = await harness.db.select().from(journey).where(eq(journey.id, journeyId));
  if (!row) throw new Error(`journey row ${journeyId} vanished`);
  return row;
}

async function outbound(purpose: string): Promise<readonly MessageLog[]> {
  return harness.db.select().from(messageLog).where(eq(messageLog.purpose, purpose));
}

/** The instant the effective arrival falls due: started_at plus the duration. */
function effectiveArrival(underway: Journey): Date {
  if (!underway.startedAt) throw new Error('fixture: the Journey never started');
  return minutesAfter(underway.startedAt, DURATION_MIN);
}

async function promptArrival(underway: Journey): Promise<Journey> {
  harness.clock.set(effectiveArrival(underway));
  await runArrivalPrompt(harness.deps, { journeyId: underway.id });
  return reread(underway.id);
}

describe('arrival.prompt', () => {
  it('asks once at the effective arrival time and schedules the alert', async () => {
    const underway = await startJourney();

    const after = await promptArrival(underway);

    expect(after.arrivalPromptSentAt?.toISOString()).toBe(effectiveArrival(underway).toISOString());
    expect(after.state).toBe('underway');

    const prompts = await outbound('arrival_prompt');
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatchObject({
      personId: fixture.traveller.id,
      journeyId: underway.id,
      status: 'pending',
      direction: 'outbound',
      body: arrivalPrompt({ destination: 'Edmonton' }),
      dedupeKey: `arrival_prompt:${underway.id}`,
    });

    expect(harness.enqueued).toEqual([
      { queue: 'message.send', payload: { messageId: prompts[0]?.id }, options: undefined },
      {
        queue: 'arrival.alert',
        payload: { journeyId: underway.id },
        options: {
          startAfter: minutesAfter(effectiveArrival(underway), harness.config.arrivalAlertWaitMin),
          singletonKey: `arrival.alert:${underway.id}`,
        },
      },
    ]);
    expect(harness.gateway.sent).toHaveLength(0);
  });

  it('queues one prompt when the job runs twice', async () => {
    const underway = await startJourney();

    const first = await promptArrival(underway);
    // A minute later, so a claim that is not conditional on the null column
    // would move arrival_prompt_sent_at and the test would see it.
    harness.clock.advanceMinutes(1);
    await runArrivalPrompt(harness.deps, { journeyId: underway.id });

    expect(await outbound('arrival_prompt')).toHaveLength(1);
    expect(harness.enqueued.filter((job) => job.queue === 'arrival.alert')).toHaveLength(1);
    expect((await reread(underway.id)).arrivalPromptSentAt?.toISOString()).toBe(
      first.arrivalPromptSentAt?.toISOString(),
    );
  });

  it('does nothing once the Journey has arrived', async () => {
    const underway = await startJourney();
    await transitionJourney(
      harness.db,
      underway,
      'arrived',
      { arrivedAt: START, closeReason: 'arrived' },
      START,
    );

    harness.clock.set(effectiveArrival(underway));
    await runArrivalPrompt(harness.deps, { journeyId: underway.id });

    expect((await reread(underway.id)).arrivalPromptSentAt).toBeNull();
    expect(await outbound('arrival_prompt')).toHaveLength(0);
    expect(harness.enqueued).toHaveLength(0);
  });

  it('rejects a payload that is not a Journey id', async () => {
    await expect(runArrivalPrompt(harness.deps, { journeyId: 'not-a-uuid' })).rejects.toThrow();
  });
});

describe('arrival.alert', () => {
  it('alerts the Monitor exactly once when the Traveller stays silent', async () => {
    const underway = await startJourney();
    await promptArrival(underway);

    harness.clock.advanceMinutes(harness.config.arrivalAlertWaitMin);
    const alertedAt = harness.clock.now();
    await runArrivalAlert(harness.deps, { journeyId: underway.id });
    // The second run is a minute later, so a claim that is not conditional on
    // the null column would move arrival_alert_sent_at and the test would see it.
    harness.clock.advanceMinutes(1);
    await runArrivalAlert(harness.deps, { journeyId: underway.id });

    const after = await reread(underway.id);
    expect(after.arrivalAlertSentAt?.toISOString()).toBe(alertedAt.toISOString());
    expect(after.state).toBe('underway');

    const alerts = await outbound('monitor_alert_not_arrived');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      personId: fixture.monitor.id,
      journeyId: underway.id,
      status: 'pending',
      dedupeKey: `monitor_alert_not_arrived:${underway.id}`,
      body: monitorAlertNotArrived({
        travellerName: fixture.traveller.name,
        travellerPhone: fixture.traveller.phone,
        destination: 'Edmonton',
        expectedAt: effectiveArrival(underway),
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

  it('quotes the effective arrival after a late START, not the declared one', async () => {
    const underway = await startJourney(LATE_START_MIN);
    await promptArrival(underway);

    harness.clock.advanceMinutes(harness.config.arrivalAlertWaitMin);
    await runArrivalAlert(harness.deps, { journeyId: underway.id });

    const [alert] = await outbound('monitor_alert_not_arrived');
    expect(alert?.body).toBe(
      monitorAlertNotArrived({
        travellerName: fixture.traveller.name,
        travellerPhone: fixture.traveller.phone,
        destination: 'Edmonton',
        expectedAt: minutesAfter(START, LATE_START_MIN + DURATION_MIN),
        zone: fixture.company.timeZone,
      }),
    );
  });

  it('alerts nobody once the Journey has arrived', async () => {
    const underway = await startJourney();
    const prompted = await promptArrival(underway);
    await transitionJourney(
      harness.db,
      prompted,
      'arrived',
      { arrivedAt: harness.clock.now(), closeReason: 'arrived' },
      harness.clock.now(),
    );

    harness.clock.advanceMinutes(harness.config.arrivalAlertWaitMin);
    await runArrivalAlert(harness.deps, { journeyId: underway.id });

    const after = await reread(underway.id);
    expect(after.arrivalAlertSentAt).toBeNull();
    expect(await outbound('monitor_alert_not_arrived')).toHaveLength(0);
  });

  it('throws when the Journey does not exist, so the failure is visible', async () => {
    await expect(
      runArrivalAlert(harness.deps, { journeyId: '00000000-0000-4000-8000-000000000000' }),
    ).rejects.toThrow();
  });
});

describe('an Arrival Extension moves the arrival round', () => {
  const EXTRA_MIN = 90;

  /** An underway Journey whose due time was moved EXTRA_MIN later by one extension. */
  async function extendedJourney(): Promise<{ underway: Journey; newDue: Date }> {
    const underway = await startJourney();
    const newDue = minutesAfter(effectiveArrival(underway), EXTRA_MIN);
    await harness.db
      .update(journey)
      .set({ arrivalExtendedTo: newDue, extensionCount: 1 })
      .where(eq(journey.id, underway.id));
    return { underway, newDue };
  }

  // protects: a prompt job left over from before the extension asks nobody early
  // fails_when: the old prompt job fires at the old due time, so a Traveller is asked "Have you arrived?" while the Monitor agreed more time
  // no_claim: does not cover job scheduling in pg-boss
  it('sends nothing at the old due time, and one prompt under the round key at the new one', async () => {
    const { underway, newDue } = await extendedJourney();

    harness.clock.set(effectiveArrival(underway));
    await runArrivalPrompt(harness.deps, { journeyId: underway.id });
    expect(await outbound('arrival_prompt')).toHaveLength(0);

    harness.clock.set(newDue);
    await runArrivalPrompt(harness.deps, { journeyId: underway.id });
    const [prompt, ...extra] = await outbound('arrival_prompt');
    expect(extra).toHaveLength(0);
    expect(prompt?.dedupeKey).toBe(`arrival_prompt:${underway.id}:x1`);
    expect(harness.enqueued.find((job) => job.queue === 'arrival.alert')?.options?.singletonKey).toBe(
      `arrival.alert:${underway.id}:x1`,
    );
  });

  // protects: an alert job left from the earlier round cannot alert before the new prompt has had its wait
  // fails_when: the alert fires with no prompt this round, or before the wait, or quotes the old time
  // no_claim: does not cover the NO reply path
  it('alerts only after the new prompt has waited, quoting the extended time', async () => {
    const { underway, newDue } = await extendedJourney();

    harness.clock.set(newDue);
    await runArrivalAlert(harness.deps, { journeyId: underway.id });
    expect(await outbound('monitor_alert_not_arrived')).toHaveLength(0);

    await runArrivalPrompt(harness.deps, { journeyId: underway.id });
    harness.clock.advanceMinutes(harness.config.arrivalAlertWaitMin - 1);
    await runArrivalAlert(harness.deps, { journeyId: underway.id });
    expect(await outbound('monitor_alert_not_arrived')).toHaveLength(0);

    harness.clock.advanceMinutes(1);
    await runArrivalAlert(harness.deps, { journeyId: underway.id });
    const [alert, ...extra] = await outbound('monitor_alert_not_arrived');
    expect(extra).toHaveLength(0);
    expect(alert?.dedupeKey).toBe(`monitor_alert_not_arrived:${underway.id}:x1`);
    expect(alert?.body).toBe(
      monitorAlertNotArrived({
        travellerName: fixture.traveller.name,
        travellerPhone: fixture.traveller.phone,
        destination: 'Edmonton',
        expectedAt: newDue,
        zone: fixture.company.timeZone,
      }),
    );
  });
});
