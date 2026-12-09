import { asc, eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { checkIn, journey, messageLog, type CheckIn } from '@/server/db/schema';
import type { Deps } from '@/server/deps';
import { handleInbound } from '@/server/inbound/handle-inbound';
import { startBoss, type BossHandle, type HandlerRegistry } from '@/server/jobs/boss';
import { createRegistry } from '@/server/jobs/registry';
import { QUEUE_NAMES, type QueueName } from '@/server/jobs/queues';
import { MS_PER_HOUR } from '@/server/clock';

import {
  createHarness,
  seedFixture,
  testDbUrl,
  truncateAll,
  type Fixture,
  type Harness,
} from '../integration/support/harness';
import { sunFetch } from '../integration/support/declare';

/**
 * card:
 *   protects: one whole Journey, the way a Traveller lives it, with every step
 *     carried by real pg-boss jobs and the real handlers: declaration, START,
 *     a Check-in answered, a Check-in missed and alerted, the arrival prompt and
 *     ARRIVED. Every text the Traveller and the Monitor receive is delivered
 *     through the gateway, in order, exactly once
 *   fails_when: a step queues nothing, a message is sent twice or not at all, an
 *     alert reaches the Monitor for a Check-in that was answered, the missed
 *     Check-in produces no alert, or a message_log row is left pending or failed
 *   no_claim: does not prove a text reaches a phone (FakeGateway stands in for
 *     Twilio, which has no account yet) and does not prove pg-boss's polling or
 *     its retry timing: the jobs are fetched one at a time at the instant the
 *     FixedClock is set to, because database time and the test's clock are not
 *     the same clock
 */

/**
 * In the past, so every `start_after` the handlers write is already due in
 * database time and the test can fetch each job at the moment its own clock
 * says it is due. 10:00 in America/Edmonton, the fixture's Company zone.
 */
const START = new Date('2026-01-05T17:00:00.000Z');
/** 14:30 in Edmonton: the declared departure, and when START is texted. */
const DEPARTURE = new Date('2026-01-05T21:30:00.000Z');
const DECLARED_DURATION_MIN = 180;
const MS_PER_MINUTE = 60_000;

let harness: Harness;
let fixture: Fixture;
let boss: BossHandle;
let registry: HandlerRegistry;
let sid = 0;

function minutesAfter(instant: Date, minutes: number): Date {
  return new Date(instant.getTime() + minutes * MS_PER_MINUTE);
}

beforeEach(async () => {
  harness = createHarness(START);
  await truncateAll(harness.db);
  fixture = await seedFixture(harness.db);
  sid = 0;

  boss = await startBoss({ connectionString: testDbUrl(), log: harness.log });
  // truncateAll leaves pg-boss's own queue alone, so clear it: a job from an
  // earlier test would be run against rows that no longer exist.
  await harness.db.execute(sql`truncate table pgboss.job`);

  const deps: Deps = { ...harness.deps, enqueue: boss.enqueue };
  // Daylight covers the whole drive, so no Approval is needed before START.
  const window = {
    sunrise: new Date(DEPARTURE.getTime() - 6 * MS_PER_HOUR),
    sunset: new Date(DEPARTURE.getTime() + 12 * MS_PER_HOUR),
  };
  registry = createRegistry(deps, sunFetch(window));
});

afterEach(async () => {
  await boss.stop();
});

/** One inbound text, routed exactly as `bun run sim` and the Twilio webhook will. */
async function text(body: string): Promise<void> {
  sid += 1;
  const deps: Deps = { ...harness.deps, enqueue: boss.enqueue };
  const result = await handleInbound(deps, {
    to: fixture.company.smsNumber,
    from: fixture.traveller.phone,
    body,
    providerSid: `SM-e2e-${String(sid).padStart(3, '0')}`,
  });
  expect(result.handled).toBe(true);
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

async function purposesSent(): Promise<readonly string[]> {
  const rows = await harness.db
    .select()
    .from(messageLog)
    .where(eq(messageLog.direction, 'outbound'))
    .orderBy(asc(messageLog.createdAt));
  return rows.map((row) => row.purpose);
}

async function checkIns(): Promise<readonly CheckIn[]> {
  return harness.db.select().from(checkIn).orderBy(asc(checkIn.seq));
}

describe('a whole Journey, through pg-boss and the real handlers', () => {
  it('runs from JOURNEY to ARRIVED, telling the Monitor once about the one missed Check-in', async () => {
    // 1. The declaration: twelve questions, twelve answers, one summary.
    for (const body of ['JOURNEY', 'Calgary', 'Red Deer', '14:30']) {
      harness.clock.advanceSeconds(30);
      await text(body);
      await deliver();
    }
    // The worker's routes.offer job looks up the Routes and asks the question; the Traveller takes Route 1, arriving 17:30.
    expect(await step('routes.offer')).toBe(1);
    await deliver();
    for (const body of ['1', '7', '1', '1', '1', '1', 'NO', 'YES', 'YES']) {
      harness.clock.advanceSeconds(30);
      await text(body);
      await deliver();
    }

    const [declared] = await harness.db.select().from(journey);
    expect(declared?.state).toBe('ready');
    expect(declared?.handsFree).toBe(true);

    // The worker's sources.check job asks the sun lookup and stores the answers before START.
    expect(await step('sources.check')).toBe(1);
    await deliver();

    // 2. START, at the declared departure time.
    harness.clock.set(DEPARTURE);
    await text('START');
    await deliver();

    const scheduled = await checkIns();
    expect(scheduled).toHaveLength(2);
    const [first, second] = scheduled;
    if (!first || !second) throw new Error('the Journey has no Check-in schedule');

    // 3. Check-in 1, prompted at its due time and answered.
    harness.clock.set(first.dueAt);
    expect(await step('checkin.prompt')).toBe(1);
    await deliver();

    harness.clock.advanceMinutes(3);
    await text('OK');
    await deliver();

    // The window job still runs; it finds the Check-in answered and alerts nobody.
    harness.clock.advanceMinutes(harness.config.checkInReplyWindowMin);
    expect(await step('checkin.window')).toBe(1);
    await deliver();

    // 4. Check-in 2, prompted and ignored. This is the one the Monitor hears about.
    harness.clock.set(second.dueAt);
    expect(await step('checkin.prompt')).toBe(1);
    await deliver();

    harness.clock.advanceMinutes(harness.config.checkInReplyWindowMin);
    expect(await step('checkin.window')).toBe(1);
    await deliver();

    // 4b. The SMS window places the Voice Confirmation, not the Monitor alert.
    // The Monitor hears about it only once the keypress window closes too
    // (`SPEC.md` "Escalation ladders").
    expect(harness.gateway.calls).toHaveLength(1);
    expect((await checkIns())[1]?.state).toBe('prompted');

    harness.clock.advanceMinutes(harness.config.voiceReplyWindowMin);
    expect(await step('checkin.voice.window')).toBe(1);
    await deliver();

    // 5. The arrival prompt, answered with ARRIVED.
    harness.clock.set(minutesAfter(DEPARTURE, DECLARED_DURATION_MIN));
    expect(await step('arrival.prompt')).toBe(1);
    await deliver();

    harness.clock.advanceMinutes(4);
    await text('ARRIVED');
    await deliver();

    // 6. The alert job the arrival prompt armed finds the Journey closed.
    harness.clock.advanceMinutes(harness.config.arrivalAlertWaitMin);
    expect(await step('arrival.alert')).toBe(1);
    await deliver();

    // The Journey is closed, as arrived.
    const [closed] = await harness.db.select().from(journey);
    expect(closed?.state).toBe('arrived');
    expect(closed?.closeReason).toBe('arrived');
    expect(closed?.arrivedAt).not.toBeNull();

    // One Check-in answered, one flagged and alerted once.
    expect((await checkIns()).map((row) => row.state)).toEqual(['confirmed', 'flagged']);

    // Every text, in the order the Traveller and the Monitor saw it.
    expect(await purposesSent()).toEqual([
      ...Array<string>(12).fill('declaration_question'),
      'declaration_summary',
      'start_confirmation',
      'checkin_prompt',
      'checkin_prompt',
      'checkin_voice_prompt',
      'monitor_alert_missed_checkin',
      'arrival_prompt',
      'arrival_thanks',
      // The Traveller closing the Journey by text also tells their Monitor.
      'monitor_arrival_notice',
    ]);

    // Invariant 1: nothing was left queued, and nothing failed.
    const rows = await harness.db
      .select()
      .from(messageLog)
      .where(eq(messageLog.direction, 'outbound'));
    expect(rows.every((row) => row.status === 'sent')).toBe(true);
    expect(rows.every((row) => row.attempts === 1)).toBe(true);
    // Every outbound row reached the provider on its own channel: the texts as
    // texts, the Voice Confirmation as a call.
    expect(harness.gateway.sent.length + harness.gateway.calls.length).toBe(rows.length);
    expect(rows.filter((row) => row.channel === 'voice')).toHaveLength(
      harness.gateway.calls.length,
    );

    // The Monitor was alerted once, about the Check-in that went unanswered, and
    // then told once, as information, that the Traveller arrived.
    const toMonitor = rows.filter((row) => row.personId === fixture.monitor.id);
    const alerts = toMonitor.filter((row) => row.purpose.startsWith('monitor_alert_'));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.body).toContain(fixture.traveller.name);
    expect(toMonitor.filter((row) => row.purpose === 'monitor_arrival_notice')).toHaveLength(1);

    // The timers still armed from earlier steps (an idle timer per declaring
    // text, the ready expiry) run against a Journey that has moved on. Every one
    // must find the state changed and send nothing: invariant 3.
    const sentBefore = harness.gateway.sent.length;
    for (const queue of QUEUE_NAMES) {
      let ran = 0;
      do {
        ran = await boss.runDue(queue, registry[queue], 1);
      } while (ran > 0);
    }
    expect(harness.gateway.sent).toHaveLength(sentBefore);
    expect((await harness.db.select().from(journey))[0]?.state).toBe('arrived');
  });
});
