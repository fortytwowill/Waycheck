import { asc, eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';

import { MAX_BAD_INPUT } from '@/server/config';
import {
  declaredCondition,
  fallback,
  journey,
  messageLog,
  person,
  type Journey,
  type MessageLog,
  type Person,
} from '@/server/db/schema';
import { removeFromList, reorderList } from '@/server/db/repo/person';
import { declarationQuestion, journeyClosed } from '@/server/domain/messages';
import { handleInbound } from '@/server/inbound/handle-inbound';
import { runDeclarationExpire } from '@/server/jobs/handlers/declaration-expire';
import { runReadyExpire } from '@/server/jobs/handlers/ready-expire';

import {
  createHarness,
  seedFixture,
  truncateAll,
  type Fixture,
  type Harness,
} from './support/harness';
import { offerRoutes } from './support/declare';

/**
 * card:
 *   protects: the declaration, end to end over SMS. The five questions in order,
 *     every answer validated, the hands-free block, the bad-input and idle limits,
 *     and the rule that one Traveller has at most one live Journey
 *   fails_when: a declaration reaches `ready` without every declared value, the
 *     hands-free block stops blocking, a bad answer never costs a strike, an idle
 *     declaration lives forever, or a second JOURNEY opens a second Journey
 *   no_claim: does not prove a text reaches a phone (FakeGateway stands in for
 *     Twilio), does not exercise real pg-boss, and says nothing about START,
 *     Check-ins or Arrival
 */

const START = new Date('2026-07-15T16:00:00.000Z');
/** 14:30 and 18:00 in America/Edmonton on the day of START. */
const DEPARTURE_UTC = '2026-07-15T20:30:00.000Z';
const ARRIVAL_UTC = '2026-07-16T00:00:00.000Z';

let harness: Harness;
let fixture: Fixture;
let sid = 0;

beforeEach(async () => {
  harness = createHarness(START);
  await truncateAll(harness.db);
  fixture = await seedFixture(harness.db);
  sid = 0;
});

/**
 * One inbound text from the Traveller. The clock moves a second per text so the
 * outbound rows have a stable order to assert on, the way real texts would.
 */
async function text(body: string) {
  sid += 1;
  harness.clock.advanceSeconds(1);
  return handleInbound(harness.deps, {
    to: fixture.company.smsNumber,
    from: fixture.traveller.phone,
    body,
    providerSid: `SM${String(sid).padStart(4, '0')}`,
  });
}

async function outbound(): Promise<readonly MessageLog[]> {
  return harness.db
    .select()
    .from(messageLog)
    .where(eq(messageLog.direction, 'outbound'))
    .orderBy(asc(messageLog.createdAt));
}

async function soleJourney(): Promise<Journey> {
  const rows = await harness.db.select().from(journey);
  if (rows.length !== 1 || !rows[0]) {
    throw new Error(`expected exactly one Journey, found ${rows.length}`);
  }
  return rows[0];
}

function queued(queue: string): readonly unknown[] {
  return harness.enqueued.filter((job) => job.queue === queue);
}

/**
 * Sleep 7 h, rested, calm, clear weather, dry roads, no night driving, covered:
 * the seven Risk Score answers.
 */
async function answerRiskQuestions(
  answers: readonly string[] = ['7', '1', '1', '1', '1', 'NO', 'YES'],
): Promise<void> {
  for (const answer of answers) await text(answer);
}

async function declareFully(): Promise<void> {
  await text('JOURNEY');
  await text('Calgary');
  await text('Red Deer');
  await text('14:30');
  await chooseRoute('2');
  await answerRiskQuestions();
  await text('YES');
}

/** Looks up the Routes as the worker does, then answers with the number of the one taken. */
async function chooseRoute(answer: string) {
  await offerRoutes(harness, (await soleJourney()).id);
  return text(answer);
}

describe('the five questions', () => {
  it('asks question one as soon as a Traveller texts JOURNEY', async () => {
    const result = await text('JOURNEY');

    expect(result).toEqual({ handled: true });
    const row = await soleJourney();
    expect(row.state).toBe('declaring');
    expect(row.declarationStep).toBe('start_point');
    expect(row.badInputCount).toBe(0);

    const sent = await outbound();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.purpose).toBe('declaration_question');
    expect(sent[0]?.body).toBe(declarationQuestion('start_point'));
    expect(sent[0]?.status).toBe('pending');
  });

  it('walks the steps in the documented order, one question per answer', async () => {
    await text('JOURNEY');
    await text('Calgary');
    expect((await soleJourney()).declarationStep).toBe('destination');
    await text('Red Deer');
    expect((await soleJourney()).declarationStep).toBe('departure');
    await text('14:30');
    expect((await soleJourney()).declarationStep).toBe('route');
    await chooseRoute('2');
    expect((await soleJourney()).declarationStep).toBe('hours_slept');
    await text('7');
    expect((await soleJourney()).declarationStep).toBe('physical_condition');
    await text('1');
    expect((await soleJourney()).declarationStep).toBe('mental_condition');
    await text('1');
    expect((await soleJourney()).declarationStep).toBe('weather');
    await text('1');
    expect((await soleJourney()).declarationStep).toBe('road_conditions');
    await text('1');
    expect((await soleJourney()).declarationStep).toBe('night_travel');
    await text('NO');
    expect((await soleJourney()).declarationStep).toBe('phone_coverage');
    await text('YES');
    expect((await soleJourney()).declarationStep).toBe('hands_free');

    const bodies = (await outbound()).map((row) => row.body);
    expect(bodies).toEqual([
      declarationQuestion('start_point'),
      declarationQuestion('destination'),
      declarationQuestion('departure'),
      expect.stringMatching(/^Waycheck: Routes to Red Deer\. /),
      declarationQuestion('hours_slept'),
      declarationQuestion('physical_condition'),
      declarationQuestion('mental_condition'),
      declarationQuestion('weather'),
      declarationQuestion('road_conditions'),
      declarationQuestion('night_travel'),
      declarationQuestion('phone_coverage'),
      declarationQuestion('hands_free'),
    ]);
  });
});

/** Frankie Fallback, second on the Monitor list: the first Fallback. */
async function addFrankie(): Promise<Person> {
  const [frankie] = await harness.db
    .insert(person)
    .values({
      companyId: fixture.company.id,
      name: 'Frankie Fallback',
      phone: '+14035550103',
      role: 'monitor',
      consent: 'granted',
    })
    .returning();
  if (!frankie) throw new Error('fixture: the Fallback person insert returned no row');
  await harness.db
    .insert(fallback)
    .values({ companyId: fixture.company.id, personId: frankie.id, position: 2 });
  return frankie;
}

// protects: the Monitor list's rule (`SPEC.md` Company configuration): the person at the top is the Monitor every new Journey gets, and a Fallback below them neither blocks a declaration nor takes their place
// fails_when: a Fallback becomes the Monitor, a Fallback removed in Settings stops the Company declaring, or moving someone to the top does not change who the next Journey's Monitor is
// no_claim: does not prove an alert reaches the Monitor; tests/integration/undelivered.test.ts walks the ladder
describe('a Company with a Fallback configured', () => {
  it('declares with the person at the top as Monitor and the Fallback below left out of it', async () => {
    await addFrankie();

    const result = await text('JOURNEY');
    expect(result).toEqual({ handled: true });

    const row = await soleJourney();
    expect(row.state).toBe('declaring');
    expect(row.monitorId).toBe(fixture.monitor.id);
  });

  // Settings removes a Fallback by deleting its list row only; the person stays.
  // That must not turn them into a second Monitor.
  it('still declares after a Fallback is removed in Settings', async () => {
    const frankie = await addFrankie();
    await removeFromList(harness.db, fixture.company.id, 'monitor', frankie.id);

    const result = await text('JOURNEY');
    expect(result).toEqual({ handled: true });
    expect((await soleJourney()).monitorId).toBe(fixture.monitor.id);
  });

  it('gives a new Journey the person moved to the top of the list', async () => {
    const frankie = await addFrankie();
    await reorderList(harness.db, fixture.company.id, 'monitor', [frankie.id, fixture.monitor.id]);

    await text('JOURNEY');

    expect((await soleJourney()).monitorId).toBe(frankie.id);
  });
});

describe('a complete declaration', () => {
  it('ends ready, holding every declared value', async () => {
    await declareFully();

    const row = await soleJourney();
    expect(row.state).toBe('ready');
    expect(row.declarationStep).toBeNull();
    expect(row.startPoint).toBe('Calgary');
    expect(row.destination).toBe('Red Deer');
    expect(row.plannedDeparture?.toISOString()).toBe(DEPARTURE_UTC);
    expect(row.expectedArrival?.toISOString()).toBe(ARRIVAL_UTC);
    expect(row.handsFree).toBe(true);
    expect(row.closeReason).toBeNull();
  });

  it('sends a summary naming both places and the way to start', async () => {
    await declareFully();

    const sent = await outbound();
    const summary = sent.at(-1);
    expect(summary?.purpose).toBe('declaration_summary');
    expect(summary?.body).toContain('Calgary');
    expect(summary?.body).toContain('Red Deer');
    expect(summary?.body).toContain('14:30');
    expect(summary?.body).toContain('18:00');
    expect(summary?.body).toContain('START');
  });

  it('stores the weather, road, night, coverage and condition answers and the Risk Score', async () => {
    await text('JOURNEY');
    await text('Calgary');
    await text('Red Deer');
    await text('14:30');
    await chooseRoute('2');
    await answerRiskQuestions(['3', '2', '1', '5', '3', 'UNSURE', 'UNSURE']);
    await text('YES');

    const row = await soleJourney();
    expect(row.declaredWeather).toBe('ice');
    expect(row.declaredRoad).toBe('snow');
    expect(row.nightTravel).toBe('unsure');
    expect(row.phoneCoverage).toBe('unsure');
    // sleep 3 h = 2, tired = 1, calm = 0, ice = 3, snowy roads = 2, dark unsure = 1, coverage unsure = 1
    expect(row.riskScore).toBe(10);

    const [condition] = await harness.db.select().from(declaredCondition);
    expect(condition?.minutesSlept).toBe(180);
    expect(condition?.physicalCondition).toBe(2);
    expect(condition?.mentalCondition).toBe(1);
    // Set when the first answer arrived, a few clock-seconds before now.
    const keptFor = (condition?.retainUntil.getTime() ?? 0) - harness.clock.now().getTime();
    expect(keptFor).toBeLessThanOrEqual(365 * 86_400_000);
    expect(keptFor).toBeGreaterThan(365 * 86_400_000 - 60_000);
  });

  it('keeps the words of an "other" weather or road answer and scores each as one point', async () => {
    await text('JOURNEY');
    await text('Calgary');
    await text('Red Deer');
    await text('14:30');
    await chooseRoute('2');
    await answerRiskQuestions(['7', '1', '1', '7 smoke from fires', '6 gravel section', 'NO', 'YES']);
    await text('YES');

    const row = await soleJourney();
    expect(row.declaredWeather).toBe('other');
    expect(row.declaredWeatherNote).toBe('smoke from fires');
    expect(row.declaredRoad).toBe('other');
    expect(row.declaredRoadNote).toBe('gravel section');
    expect(row.riskScore).toBe(2);
  });

  // protects: a declaration that was waiting on its last question when the road and night questions were added is asked only those two, then goes ready, instead of being scored with a hole in it or re-asked what it already answered
  // fails_when: the Journey reaches ready with no road or night answer, scores early, or is asked phone coverage or hands-free again after the road question
  // no_claim: the in-flight state is made by hand; no real old declaration is replayed
  it('asks only the road and night questions of a declaration that was waiting on hands-free', async () => {
    await text('JOURNEY');
    await text('Calgary');
    await text('Red Deer');
    await text('14:30');
    await chooseRoute('2');
    await answerRiskQuestions(['7', '1', '1', '1']);
    // As if the Traveller had already answered phone coverage and was waiting on
    // the hands-free question, in the days before road and night were questions.
    await harness.db.update(journey).set({ phoneCoverage: 'yes', declarationStep: 'hands_free' });
    await text('YES');

    const held = await soleJourney();
    expect(held.state).toBe('declaring');
    expect(held.declarationStep).toBe('road_conditions');
    expect(held.riskScore).toBeNull();
    expect((await outbound()).at(-1)?.body).toBe(declarationQuestion('road_conditions'));

    await text('1');
    expect((await soleJourney()).declarationStep).toBe('night_travel');
    await text('NO');

    const ready = await soleJourney();
    expect(ready.state).toBe('ready');
    expect(ready.riskScore).toBe(0);
    const bodies = (await outbound()).map((row) => row.body);
    const afterRoad = bodies.slice(bodies.indexOf(declarationQuestion('road_conditions')) + 1);
    expect(afterRoad).not.toContain(declarationQuestion('phone_coverage'));
    expect(afterRoad).not.toContain(declarationQuestion('hands_free'));
    expect(bodies.at(-1)).toContain('Reply START');
  });

  it('queues one send per outbound row, and only after the row exists', async () => {
    await declareFully();

    const rows = await outbound();
    expect(rows).toHaveLength(13);
    expect(queued('message.send')).toHaveLength(13);
    expect(harness.gateway.sent).toHaveLength(0);
  });

  // protects: a completed declaration queues exactly one source check, naming the Journey, so the outside sources are asked once for the record
  // fails_when: no source check is queued, two are, or it names another Journey
  // no_claim: does not run the job; tests/integration/source-check.test.ts does
  it('queues one source check for the declared Journey', async () => {
    await declareFully();

    const jobs = harness.enqueued.filter((job) => job.queue === 'sources.check');
    expect(jobs.map((job) => job.payload)).toEqual([{ journeyId: (await soleJourney()).id }]);
  });

  it('arms the idle timer while declaring and the not-started timer once ready', async () => {
    await declareFully();

    // One per declaring inbound text, and one more from the Route job. The hands-free
    // answer leaves `declaring`, so it arms the other.
    expect(queued('declaration.expire')).toHaveLength(13);

    const readyExpiry = harness.enqueued.filter((job) => job.queue === 'ready.expire');
    expect(readyExpiry).toHaveLength(1);
    expect(readyExpiry[0]?.options?.startAfter?.toISOString()).toBe(
      new Date(
        new Date(DEPARTURE_UTC).getTime() + harness.config.readyExpiryMin * 60_000,
      ).toISOString(),
    );
  });
});

describe('the hands-free question', () => {
  it('cancels the Journey on NO and says why', async () => {
    await text('JOURNEY');
    await text('Calgary');
    await text('Red Deer');
    await text('14:30');
    await chooseRoute('2');
    await answerRiskQuestions();

    const result = await text('NO');

    expect(result).toEqual({ handled: true });
    const row = await soleJourney();
    expect(row.state).toBe('cancelled');
    expect(row.closeReason).toBe('no_hands_free');
    expect(row.handsFree).toBeNull();
    expect(row.declarationStep).toBeNull();

    const blocked = (await outbound()).filter((m) => m.purpose === 'declaration_blocked');
    expect(blocked).toHaveLength(1);
    expect(blocked[0]?.body.toLowerCase()).toContain('hands-free');
  });
});

describe('answers Waycheck cannot read', () => {
  it('re-asks with a hint and counts the strike', async () => {
    await text('JOURNEY');
    await text('C');

    const row = await soleJourney();
    expect(row.state).toBe('declaring');
    expect(row.declarationStep).toBe('start_point');
    expect(row.badInputCount).toBe(1);

    const hints = (await outbound()).filter((m) => m.purpose === 'declaration_hint');
    expect(hints).toHaveLength(1);
    expect(hints[0]?.body).toContain(declarationQuestion('start_point'));
  });

  it(`cancels the Journey after ${MAX_BAD_INPUT} in a row`, async () => {
    await text('JOURNEY');
    for (let strike = 0; strike < MAX_BAD_INPUT; strike += 1) {
      await text('C');
    }

    const row = await soleJourney();
    expect(row.state).toBe('cancelled');
    expect(row.closeReason).toBe('bad_input');

    const closings = (await outbound()).filter((m) => m.purpose === 'journey_cancelled');
    expect(closings).toHaveLength(1);
    expect(closings[0]?.body).toBe(journeyClosed('bad_input'));
  });

  it('forgives the strikes once an answer lands', async () => {
    await text('JOURNEY');
    await text('C');
    await text('C');
    await text('Calgary');

    expect((await soleJourney()).badInputCount).toBe(0);

    await text('D');
    await text('D');

    const row = await soleJourney();
    expect(row.state).toBe('declaring');
    expect(row.badInputCount).toBe(2);
  });

  it('counts a bad time answer the same way', async () => {
    await text('JOURNEY');
    await text('Calgary');
    await text('Red Deer');
    await text('3');

    const row = await soleJourney();
    expect(row.declarationStep).toBe('departure');
    expect(row.badInputCount).toBe(1);
  });
});

describe('CANCEL', () => {
  it('closes a declaration the Traveller changed their mind about', async () => {
    await text('JOURNEY');
    await text('Calgary');

    const result = await text('CANCEL');

    expect(result).toEqual({ handled: true });
    const row = await soleJourney();
    expect(row.state).toBe('cancelled');
    expect(row.closeReason).toBe('traveller_cancelled');

    const closings = (await outbound()).filter((m) => m.purpose === 'journey_cancelled');
    expect(closings).toHaveLength(1);
  });

  it('closes a ready Journey that has not started', async () => {
    await declareFully();

    await text('CANCEL');

    const row = await soleJourney();
    expect(row.state).toBe('cancelled');
    expect(row.closeReason).toBe('traveller_cancelled');
  });
});

describe('a second JOURNEY while one is live', () => {
  it('opens no second Journey', async () => {
    await text('JOURNEY');
    await text('JOURNEY');

    const rows = await harness.db.select().from(journey);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.state).toBe('declaring');
  });

  it('is refused by the database, not only by the handler', async () => {
    await text('JOURNEY');
    const live = await soleJourney();

    // The partial unique index is the real guarantee: two texts arriving at the
    // same instant would both pass a handler check, and one must still lose.
    await expect(
      harness.db.insert(journey).values({
        companyId: live.companyId,
        travellerId: live.travellerId,
        monitorId: live.monitorId,
        state: 'declaring',
        declarationStep: 'start_point',
      }),
    ).rejects.toThrow();
  });

  it('leaves a ready Journey alone', async () => {
    await declareFully();

    await text('JOURNEY');

    const rows = await harness.db.select().from(journey);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.state).toBe('ready');
  });
});

describe('an enrolled Traveller with no Journey', () => {
  it('is told how to begin', async () => {
    await text('hello?');

    const sent = await outbound();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.purpose).toBe('idle_help');
    expect(sent[0]?.body).toBe('Text JOURNEY to declare a Journey.');
    expect(await harness.db.select().from(journey)).toHaveLength(0);
  });
});

describe('a declaration nobody finishes', () => {
  it('expires once it has been idle for DECLARATION_IDLE_MIN', async () => {
    await text('JOURNEY');
    const live = await soleJourney();

    harness.clock.advanceMinutes(harness.config.declarationIdleMin + 1);
    await runDeclarationExpire(harness.deps, { journeyId: live.id });

    const row = await soleJourney();
    expect(row.state).toBe('expired');
    expect(row.closeReason).toBe('idle_timeout');
    expect(row.declarationStep).toBeNull();

    const closings = (await outbound()).filter((m) => m.purpose === 'journey_expired');
    expect(closings).toHaveLength(1);
    expect(closings[0]?.body).toBe(journeyClosed('idle_timeout'));
  });

  it('is left alone while the Traveller is still answering', async () => {
    await text('JOURNEY');
    const live = await soleJourney();

    harness.clock.advanceMinutes(harness.config.declarationIdleMin - 1);
    await runDeclarationExpire(harness.deps, { journeyId: live.id });

    expect((await soleJourney()).state).toBe('declaring');
  });

  it('expires once however many times the job runs', async () => {
    await text('JOURNEY');
    const live = await soleJourney();
    harness.clock.advanceMinutes(harness.config.declarationIdleMin + 1);

    await runDeclarationExpire(harness.deps, { journeyId: live.id });
    await runDeclarationExpire(harness.deps, { journeyId: live.id });

    const closings = (await outbound()).filter((m) => m.purpose === 'journey_expired');
    expect(closings).toHaveLength(1);
  });

  it('is left alone once the Traveller has answered again', async () => {
    await text('JOURNEY');
    const live = await soleJourney();

    harness.clock.advanceMinutes(harness.config.declarationIdleMin + 1);
    // The answer resets the idle clock, and the already-scheduled job still runs.
    await text('Calgary');
    await runDeclarationExpire(harness.deps, { journeyId: live.id });

    expect((await soleJourney()).state).toBe('declaring');
  });
});

describe('a ready Journey nobody starts', () => {
  it('expires after departure plus READY_EXPIRY_MIN', async () => {
    await declareFully();
    const live = await soleJourney();

    harness.clock.set(
      new Date(
        new Date(DEPARTURE_UTC).getTime() + (harness.config.readyExpiryMin + 1) * 60_000,
      ),
    );
    await runReadyExpire(harness.deps, { journeyId: live.id });

    const row = await soleJourney();
    expect(row.state).toBe('expired');
    expect(row.closeReason).toBe('not_started');

    const closings = (await outbound()).filter((m) => m.purpose === 'journey_expired');
    expect(closings).toHaveLength(1);
    expect(closings[0]?.body).toBe(journeyClosed('not_started'));
  });

  it('is left alone before that', async () => {
    await declareFully();
    const live = await soleJourney();

    harness.clock.set(
      new Date(
        new Date(DEPARTURE_UTC).getTime() + (harness.config.readyExpiryMin - 1) * 60_000,
      ),
    );
    await runReadyExpire(harness.deps, { journeyId: live.id });

    expect((await soleJourney()).state).toBe('ready');
  });

  it('expires once however many times the job runs', async () => {
    await declareFully();
    const live = await soleJourney();
    harness.clock.set(
      new Date(
        new Date(DEPARTURE_UTC).getTime() + (harness.config.readyExpiryMin + 1) * 60_000,
      ),
    );

    await runReadyExpire(harness.deps, { journeyId: live.id });
    await runReadyExpire(harness.deps, { journeyId: live.id });

    const closings = (await outbound()).filter((m) => m.purpose === 'journey_expired');
    expect(closings).toHaveLength(1);
  });
});
