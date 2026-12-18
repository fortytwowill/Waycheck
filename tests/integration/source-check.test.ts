import { beforeEach, describe, expect, it } from 'vitest';

import { SOURCE_RESPONSE_MAX_BYTES } from '@/server/config';
import { sealCredential } from '@/server/crypto/credentials';
import { upsertCredentialFields } from '@/server/db/repo/credential';
import { findSourceCheck } from '@/server/db/repo/source-check';
import { journey, type Journey } from '@/server/db/schema';
import { SourceCheckResultSchema } from '@/server/domain/source-check';
import type { RouteOffer } from '@/server/domain/route';
import { runSourceCheck } from '@/server/jobs/handlers/source-check';

import { createHarness, seedFixture, truncateAll, type Fixture, type Harness } from './support/harness';

/**
 * card:
 *   protects: the `sources.check` job (`docs/adr/0011`). A declared Journey is
 *     checked against current weather, daylight, the Route the Traveller chose
 *     from the numbered list (`docs/adr/0014`) and the Company's road feeds, and
 *     what they said is stored for audit without any key or URL in it
 *   fails_when: a source's answer is lost or stored under the wrong place, a
 *     road event off the Route is kept, the Route checked is not the one chosen,
 *     a saved key appears in the stored result, a Company with no key makes a
 *     Google call, or a Journey that does not exist or has no chosen Route is checked
 *   no_claim: every outside service is a stub shaped from its public
 *     documentation; says nothing about whether the real services answer so
 */

const START = new Date('2026-07-15T19:00:00.000Z');
const GOOGLE_KEY = 'test-google-key';
const ALBERTA_KEY = 'test-alberta-key';

const OFFER: RouteOffer = {
  places: {
    start: { address: 'Calgary, AB, Canada', lat: 51.0447, lng: -114.0719 },
    destination: { address: 'Banff, AB, Canada', lat: 51.1784, lng: -115.5708 },
  },
  routes: [
    {
      description: 'Highway 1',
      durationSec: 5100,
      distanceKm: 127,
      estimatedDurationSec: 12600,
      polyline: null,
    },
    {
      description: 'Highway 93',
      durationSec: 7200,
      distanceKm: 180,
      estimatedDurationSec: 14400,
      polyline: null,
    },
  ],
};

let harness: Harness;
let fixture: Fixture;
let calls: string[];

beforeEach(async () => {
  harness = createHarness(START, { WAYCHECK_CREDENTIALS_KEY: 'test-credentials-key-0123456789' + 'abcdef' });
  await truncateAll(harness.db);
  fixture = await seedFixture(harness.db);
  calls = [];
});

async function readyJourney(routeChoice: number | null = 1): Promise<Journey> {
  const [row] = await harness.db
    .insert(journey)
    .values({
      companyId: fixture.company.id,
      travellerId: fixture.traveller.id,
      monitorId: fixture.monitor.id,
      state: 'ready',
      startPoint: 'Calgary',
      destination: 'Banff',
      plannedDeparture: new Date('2026-07-15T20:30:00.000Z'),
      expectedArrival: new Date('2026-07-16T00:00:00.000Z'),
      handsFree: true,
      routeOffer: OFFER,
      routeChoice,
    })
    .returning();
  if (!row) throw new Error('fixture: the Journey insert returned no row');
  return row;
}

async function saveKeys(): Promise<void> {
  await upsertCredentialFields(
    harness.db,
    fixture.company.id,
    {
      googleMapsKeyEncrypted: sealCredential(harness.config, GOOGLE_KEY),
      roadAlbertaKeyEncrypted: sealCredential(harness.config, ALBERTA_KEY),
      updatedBy: 'test',
    },
    START,
  );
}

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200 });
}

/** Answers each outside host with the shape its documentation shows. */
const stub: typeof fetch = (input) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  calls.push(url.host);

  switch (url.host) {
    case 'weather.googleapis.com':
      return Promise.resolve(
        json({
          weatherCondition: { type: 'LIGHT_SNOW', description: { text: 'Light snow' } },
          temperature: { degrees: -3.4, unit: 'CELSIUS' },
        }),
      );
    case 'api.sunrise-sunset.org':
      return Promise.resolve(
        json({
          status: 'OK',
          results: { sunrise: '2026-07-15T11:30:00+00:00', sunset: '2026-07-16T04:00:00+00:00' },
        }),
      );
    case '511.alberta.ca':
      return Promise.resolve(
        json([
          { RoadwayName: 'Hwy 1', Description: 'Collision near Canmore', Latitude: 51.0891, Longitude: -115.3441 },
          { RoadwayName: 'Hwy 2', Description: 'Construction at Red Deer', Latitude: 52.2681, Longitude: -113.8112 },
        ]),
      );
    default:
      return Promise.reject(new Error(`unexpected host ${url.host}`));
  }
};

describe('a declared Journey is checked against the outside sources', () => {
  it('stores what each source said, keeping only the road events on the Route', async () => {
    await saveKeys();
    const declared = await readyJourney();

    await runSourceCheck(harness.deps, { journeyId: declared.id }, stub);

    const stored = await findSourceCheck(harness.db, declared.id);
    expect(stored?.checkedAt).toEqual(START);
    const result = SourceCheckResultSchema.parse(stored?.result);

    expect(result.places.start.address).toBe('Calgary, AB, Canada');
    expect(result.places.destination.address).toBe('Banff, AB, Canada');
    expect(result.weather.start.condition).toBe('snow');
    expect(result.weather.start.temperatureC).toBe(-3.4);
    expect(result.route.durationSec).toBe(5100);
    expect(result.daylight.start.sunrise).toBeDefined();
    expect(result.roads.events).toHaveLength(1);
    expect(result.roads.events[0]).toMatchObject({ source: 'road_alberta', road: 'Hwy 1' });

    const raw = JSON.stringify(stored?.result);
    expect(raw).not.toContain(GOOGLE_KEY);
    expect(raw).not.toContain(ALBERTA_KEY);
    expect(raw).not.toContain('key=');
  });

  it('records an oversized enabled road feed as failed without failing the job or losing other results', async () => {
    await saveKeys();
    const declared = await readyJourney();
    const overloaded: typeof fetch = async (input) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.host === '511.alberta.ca') {
        calls.push(url.host);
        return new Response('x', {
          status: 200,
          headers: { 'content-length': String(SOURCE_RESPONSE_MAX_BYTES + 1) },
        });
      }
      return stub(input);
    };

    await expect(
      runSourceCheck(harness.deps, { journeyId: declared.id }, overloaded),
    ).resolves.toBeUndefined();

    const stored = await findSourceCheck(harness.db, declared.id);
    const result = SourceCheckResultSchema.parse(stored?.result);
    expect(result.roads.feeds).toEqual([
      {
        source: 'road_alberta',
        ok: false,
        detail: 'Response from 511.alberta.ca exceeded the size limit.',
      },
    ]);
    expect(result.weather.start.ok).toBe(true);
    expect(result.daylight.start.ok).toBe(true);
    expect(result.route.ok).toBe(true);
  });

  it('checks the Route the Traveller chose from the list, not the first one', async () => {
    await saveKeys();
    const declared = await readyJourney(2);

    await runSourceCheck(harness.deps, { journeyId: declared.id }, stub);

    const result = SourceCheckResultSchema.parse((await findSourceCheck(harness.db, declared.id))?.result);
    expect(result.route).toEqual({ ok: true, detail: '', durationSec: 7200, distanceKm: 180 });
  });

  it('asks no Google service for a Company with no saved key, and says weather was skipped', async () => {
    const declared = await readyJourney();

    await runSourceCheck(harness.deps, { journeyId: declared.id }, stub);

    const result = SourceCheckResultSchema.parse((await findSourceCheck(harness.db, declared.id))?.result);
    expect(result.weather.start.detail).toBe('Skipped: the place was not found.');
    expect(result.roads.feeds).toEqual([]);
    expect(calls).not.toContain('weather.googleapis.com');
    expect(calls).toEqual(['api.sunrise-sunset.org', 'api.sunrise-sunset.org']);
  });

  it('refuses to check a Journey that does not exist', async () => {
    await expect(
      runSourceCheck(harness.deps, { journeyId: '00000000-0000-4000-8000-000000000000' }, stub),
    ).rejects.toThrow('does not exist');
  });

  it('refuses to check a Journey with no chosen Route', async () => {
    const declared = await readyJourney(null);

    await expect(runSourceCheck(harness.deps, { journeyId: declared.id }, stub)).rejects.toThrow(
      'has no chosen Route',
    );
  });
});
