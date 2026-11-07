import { asc, eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';

import { MAX_BAD_INPUT } from '@/server/config';
import { fallback, journey, messageLog, person, type Journey, type MessageLog } from '@/server/db/schema';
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

async function declareFully(): Promise<void> {
  await text('JOURNEY');
  await text('Calgary');
  await text('Red Deer');
  await text('14:30');
  await text('18:00');
  await text('YES');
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
    expect((await soleJourney()).declarationStep).toBe('arrival');
    await text('18:00');
    expect((await soleJourney()).declarationStep).toBe('hands_free');

    const bodies = (await outbound()).map((row) => row.body);
    expect(bodies).toEqual([
      declarationQuestion('start_point'),
      declarationQuestion('destination'),
      declarationQuestion('departure'),
      declarationQuestion('arrival'),
      declarationQuestion('hands_free'),
    ]);
  });
});

describe('a Company with a Fallback configured', () => {
  // GLOSSARY.md: a Fallback is a monitor-role person plus a row in the fallback
  // list, so a Company that configured one always has two monitor-role people.
  // The Monitor is the monitor-role person who is NOT on that list, and a
  // configured Fallback must not stop a Journey being declared.
  it('declares with the Monitor chosen and the Fallback left out of it', async () => {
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
    await harness.db.insert(fallback).values({
      companyId: fixture.company.id,
      personId: frankie?.id ?? '',
      position: 1,
    });

    const result = await text('JOURNEY');
    expect(result).toEqual({ handled: true });

    const row = await soleJourney();
    expect(row.state).toBe('declaring');
    expect(row.monitorId).toBe(fixture.monitor.id);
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

  it('queues one send per outbound row, and only after the row exists', async () => {
    await declareFully();

    const rows = await outbound();
    expect(rows).toHaveLength(6);
    expect(queued('message.send')).toHaveLength(6);
    expect(harness.gateway.sent).toHaveLength(0);
  });

  it('arms the idle timer while declaring and the not-started timer once ready', async () => {
    await declareFully();

    // One per declaring inbound: the JOURNEY text and the four answers before
    // the last. The hands-free answer leaves `declaring`, so it arms the other.
    expect(queued('declaration.expire')).toHaveLength(5);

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
    await text('18:00');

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
