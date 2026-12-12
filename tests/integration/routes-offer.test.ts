import { asc, eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';

import { sealCredential } from '@/server/crypto/credentials';
import { upsertCredentialFields } from '@/server/db/repo/credential';
import { journey, messageLog, type Journey, type MessageLog } from '@/server/db/schema';
import {
  declarationQuestion,
  journeyClosed,
  routesPending,
  routesTooLong,
} from '@/server/domain/messages';
import { handleInbound } from '@/server/inbound/handle-inbound';
import { runRoutesOffer } from '@/server/jobs/handlers/routes-offer';

import { offerRoutes } from './support/declare';
import { createHarness, seedFixture, truncateAll, type Fixture, type Harness } from './support/harness';

/**
 * card:
 *   protects: the numbered Routes (`docs/adr/0014`). After the departure the
 *     Routes are looked up once and offered as a list; the Traveller's number
 *     fixes the expected arrival at departure plus the Route's Estimated
 *     Duration; a Journey no Route can serve is cancelled rather than held open
 *   fails_when: the list is asked twice or never, a reply before the list costs
 *     a strike, a number picks the wrong Route or the wrong arrival, a Route past
 *     midnight or past 14 hours is offered, or a Journey with no Route is left
 *     `declaring`
 *   no_claim: the Google responses are stubs shaped from their public documents;
 *     the offer is one job run directly, not through pg-boss
 */

const START = new Date('2026-07-15T16:00:00.000Z');
/** 14:30 in America/Edmonton, the departure every case declares. */
const DEPARTURE = new Date('2026-07-15T20:30:00.000Z');
const CREDENTIALS_KEY = 'test-credentials-key-0123456789' + 'abcdef';
const GOOGLE_KEY = 'test-google-key';

let harness: Harness;
let fixture: Fixture;
let sid = 0;

beforeEach(async () => {
  harness = createHarness(START, { WAYCHECK_CREDENTIALS_KEY: CREDENTIALS_KEY });
  await truncateAll(harness.db);
  fixture = await seedFixture(harness.db);
  sid = 0;
});

/** The same Company, with the Google provider and its key. */
async function useGoogle(withKey: boolean): Promise<void> {
  harness = createHarness(START, { WAYCHECK_CREDENTIALS_KEY: CREDENTIALS_KEY, MAPS_PROVIDER: 'google' });
  if (withKey) {
    await upsertCredentialFields(
      harness.db,
      fixture.company.id,
      { googleMapsKeyEncrypted: sealCredential(harness.config, GOOGLE_KEY), updatedBy: 'test' },
      START,
    );
  }
}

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

async function soleJourney(): Promise<Journey> {
  const rows = await harness.db.select().from(journey);
  if (rows.length !== 1 || !rows[0]) throw new Error(`expected exactly one Journey, found ${rows.length}`);
  return rows[0];
}

async function outbound(): Promise<readonly MessageLog[]> {
  return harness.db
    .select()
    .from(messageLog)
    .where(eq(messageLog.direction, 'outbound'))
    .orderBy(asc(messageLog.createdAt));
}

/** Declares up to the departure answer, which is where the Routes are asked for. */
async function declareToDeparture(): Promise<Journey> {
  for (const body of ['JOURNEY', 'Calgary', 'Red Deer', '14:30']) await text(body);
  return soleJourney();
}

/** Answers Google's geocoding and Routes calls, the rest of the world is refused. */
function googleStub(routes: unknown, status = 200): typeof fetch {
  return (input) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.host === 'maps.googleapis.com') {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            status: 'OK',
            results: [
              {
                formatted_address: `${url.searchParams.get('address') ?? ''}, AB, Canada`,
                geometry: { location: { lat: 51.0447, lng: -114.0719 } },
              },
            ],
          }),
          { status: 200 },
        ),
      );
    }
    if (url.host === 'routes.googleapis.com') {
      return Promise.resolve(new Response(JSON.stringify(routes), { status }));
    }
    return Promise.reject(new Error(`unexpected host ${url.host}`));
  };
}

const THREE_ROUTES = {
  routes: [
    { description: 'Hwy 2', duration: '9240s', distanceMeters: 255000 },
    { duration: '10800s', distanceMeters: 300000 },
    { duration: '4620s', distanceMeters: 130000 },
  ],
};

describe('the departure asks for the Routes, not a question of its own', () => {
  it('queues one routes.offer job at the departure answer and sends no question for it', async () => {
    const live = await declareToDeparture();

    expect(live.declarationStep).toBe('route');
    expect(harness.enqueued.filter((job) => job.queue === 'routes.offer')).toEqual([
      {
        queue: 'routes.offer',
        payload: { journeyId: live.id },
        options: { singletonKey: `routes.offer:${live.id}` },
      },
    ]);
    expect((await outbound()).map((row) => row.body)).toEqual([
      declarationQuestion('start_point'),
      declarationQuestion('destination'),
      declarationQuestion('departure'),
    ]);
  });
});

describe('the offer', () => {
  it('stores the Routes and sends the numbered list once, however often the job runs', async () => {
    const live = await declareToDeparture();

    await offerRoutes(harness, live.id);
    await offerRoutes(harness, live.id);

    const row = await soleJourney();
    expect(row.routeOffer).toMatchObject({ routes: [{ description: 'Test Route A' }, { description: 'Test Route B' }, { description: 'Test Route C' }] });
    const lists = (await outbound()).filter((row) => row.body.startsWith('Waycheck: Routes to Red Deer.'));
    expect(lists).toHaveLength(1);
    expect(lists[0]?.body).toContain('1: Test Route A, 2 h 34 min driving, about 3 h with breaks, arriving 17:30.');
  });

  it('keeps every Route that fits, as the list the Traveller chooses from', async () => {
    await useGoogle(true);
    const live = await declareToDeparture();

    await runRoutesOffer(harness.deps, { journeyId: live.id }, googleStub(THREE_ROUTES));

    const row = await soleJourney();
    expect(row.routeOffer).toMatchObject({ routes: [{ description: 'Hwy 2' }, { description: 'Route 2' }, { description: 'Route 3' }] });
    const list = (await outbound()).find((message) => message.body.startsWith('Waycheck: Routes to'));
    expect(list?.body).toContain('3: Route 3, 1 h 17 min driving, about 1 h 30 min with breaks, arriving 16:00.');
  });
});

describe('the Traveller\'s number', () => {
  it('moves the Journey on, with the arrival its Estimated Duration sets', async () => {
    const live = await declareToDeparture();
    await offerRoutes(harness, live.id);

    await text('2');

    const row = await soleJourney();
    expect(row.declarationStep).toBe('hours_slept');
    expect(row.routeChoice).toBe(2);
    // Route 2 is 3 h 30 min with breaks: 14:30 plus 12600 seconds is 18:00 local.
    expect(row.expectedArrival?.toISOString()).toBe(new Date(DEPARTURE.getTime() + 12600_000).toISOString());
  });

  it('a number that names no offered Route is a strike and gets the question again', async () => {
    const live = await declareToDeparture();
    await offerRoutes(harness, live.id);

    await text('4');

    const row = await soleJourney();
    expect(row.declarationStep).toBe('route');
    expect(row.badInputCount).toBe(1);
    const hints = (await outbound()).filter((message) => message.purpose === 'declaration_hint');
    expect(hints.at(-1)?.body).toBe(declarationQuestion('route'));
  });

  it('a reply before the list is ready is told to wait, and costs no strike', async () => {
    await declareToDeparture();

    await text('1');

    const row = await soleJourney();
    expect(row.declarationStep).toBe('route');
    expect(row.badInputCount).toBe(0);
    const hints = (await outbound()).filter((message) => message.purpose === 'declaration_hint');
    expect(hints.map((message) => message.body)).toEqual([routesPending()]);
  });
});

describe('a Journey no Route can serve', () => {
  it('is cancelled with no_routes when no Google key is saved, and says how to try again', async () => {
    await useGoogle(false);
    const live = await declareToDeparture();

    await runRoutesOffer(harness.deps, { journeyId: live.id }, googleStub(THREE_ROUTES));

    const row = await soleJourney();
    expect(row.state).toBe('cancelled');
    expect(row.closeReason).toBe('no_routes');
    const closings = (await outbound()).filter((message) => message.purpose === 'journey_cancelled');
    expect(closings.map((message) => message.body)).toEqual([journeyClosed('no_routes')]);
  });

  it('is cancelled with no_routes when Google refuses the Routes', async () => {
    await useGoogle(true);
    const live = await declareToDeparture();

    await runRoutesOffer(
      harness.deps,
      { journeyId: live.id },
      googleStub({ error: { message: 'API not enabled' } }, 403),
    );

    const row = await soleJourney();
    expect(row.state).toBe('cancelled');
    expect(row.closeReason).toBe('no_routes');
    const closings = (await outbound()).filter((message) => message.purpose === 'journey_cancelled');
    expect(closings.map((message) => message.body)).toEqual([journeyClosed('no_routes')]);
  });

  it('is cancelled with the too-long text when every Route runs past 14 hours', async () => {
    await useGoogle(true);
    const live = await declareToDeparture();
    // 15 hours of driving is past the Journey limit once the breaks are added.
    const tooLong = { routes: [{ duration: '54000s', distanceMeters: 1200000 }] };

    await runRoutesOffer(harness.deps, { journeyId: live.id }, googleStub(tooLong));

    expect((await soleJourney()).closeReason).toBe('no_routes');
    const closings = (await outbound()).filter((message) => message.purpose === 'journey_cancelled');
    expect(closings.map((message) => message.body)).toEqual([routesTooLong({ destination: 'Red Deer' })]);
  });

  it('is cancelled when the only Route arrives after midnight, since the Journey is same-day', async () => {
    await useGoogle(true);
    const live = await declareToDeparture();
    // 11 hours of driving at 14:30 arrives the next morning, past the same-day rule.
    const overnight = { routes: [{ duration: '39600s', distanceMeters: 900000 }] };

    await runRoutesOffer(harness.deps, { journeyId: live.id }, googleStub(overnight));

    expect((await soleJourney()).state).toBe('cancelled');
    const closings = (await outbound()).filter((message) => message.purpose === 'journey_cancelled');
    expect(closings.map((message) => message.body)).toEqual([routesTooLong({ destination: 'Red Deer' })]);
  });
});
