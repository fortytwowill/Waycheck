import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { resetConfigCache } from '@/server/config';
import { upsertDeclaredCondition } from '@/server/db/repo/declared-condition';
import { saveSourceCheck } from '@/server/db/repo/source-check';
import {
  authMember,
  authOrganization,
  authSession,
  authUser,
  company,
  journey,
  person,
  type Journey,
} from '@/server/db/schema';
import type { SourceCheckResult } from '@/server/domain/source-check';

import { GET as evaluation } from '../../app/api/console/journeys/[journeyId]/risk/route';
import {
  createHarness,
  seedFixture,
  testDbUrl,
  truncateAll,
  type Harness,
} from './support/harness';

/**
 * card:
 *   protects: the risk evaluation route (`docs/adr/0011`). A signed-in Monitor,
 *     Approver or Admin of the Journey's own Company reads the Traveller's
 *     answers, the points they earned and the stored outside-source check; every
 *     other caller is refused
 *   fails_when: a member without a Console role, or no session, reads it; a
 *     Journey of another Company is served or reveals that it exists; a stored
 *     check nobody can read hides the Traveller's own answers; or the stored
 *     score is replaced by a recomputed one
 *   no_claim: does not call any outside source (the stored check is a minimal
 *     valid result) and does not prove the dialog renders
 */

const savedDatabaseUrl = process.env.DATABASE_URL;

afterAll(() => {
  process.env.DATABASE_URL = savedDatabaseUrl;
  resetConfigCache();
});

let harness: Harness;
let fixture: Awaited<ReturnType<typeof seedFixture>>;
const now = new Date('2026-07-15T16:00:00.000Z');

const Evaluation = z.object({
  travellerName: z.string(),
  startPoint: z.string(),
  destination: z.string(),
  riskScore: z.number().nullable(),
  threshold: z.number(),
  checkedAt: z.string().nullable(),
  rows: z.array(
    z.object({
      factor: z.string(),
      label: z.string(),
      traveller: z.string(),
      points: z.number().nullable(),
      sources: z.array(z.string()).nullable(),
      flag: z.string().nullable(),
    }),
  ),
});

const MINIMAL_RESULT: SourceCheckResult = {
  places: {
    start: { ok: true, detail: 'Calgary, AB, Canada', query: 'Calgary', address: 'Calgary, AB, Canada' },
    destination: { ok: true, detail: 'Banff, AB, Canada', query: 'Banff', address: 'Banff, AB, Canada' },
  },
  weather: {
    start: { ok: true, detail: 'Sunny', condition: 'clear', description: 'Sunny' },
    destination: { ok: true, detail: 'Sunny', condition: 'clear', description: 'Sunny' },
  },
  daylight: {
    start: { ok: false, detail: 'sunrise-sunset.org answered nothing readable.' },
    destination: { ok: false, detail: 'sunrise-sunset.org answered nothing readable.' },
  },
  route: { ok: true, detail: '', durationSec: 5100, distanceKm: 127 },
  roads: { feeds: [], events: [] },
};

beforeEach(async () => {
  process.env.DATABASE_URL = testDbUrl();
  resetConfigCache();
  harness = createHarness(now);
  await truncateAll(harness.db);
  fixture = await seedFixture(harness.db);

  // ADR 0004: the organization shares the Company's UUID.
  await harness.db.insert(authOrganization).values({
    id: fixture.company.id,
    name: fixture.company.name,
    slug: 'test-co',
    createdAt: now,
    updatedAt: now,
  });
});

async function enrol(role: string, token: string): Promise<void> {
  const userId = `user-${token}`;
  await harness.db.insert(authUser).values({
    id: userId,
    name: token,
    email: `${token}@example.com`,
    emailVerified: true,
    createdAt: now,
    updatedAt: now,
  });
  await harness.db.insert(authMember).values({
    id: `member-${userId}`,
    organizationId: fixture.company.id,
    userId,
    role,
    createdAt: now,
  });
  await harness.db.insert(authSession).values({
    id: `session-${userId}`,
    token,
    // Expiry is checked against the real clock, so it is relative to it.
    expiresAt: new Date(Date.now() + 60 * 60_000),
    createdAt: now,
    updatedAt: now,
    userId,
  });
}

/** A ready Journey with all eight answers, a stored score and a stored check. */
async function declaredJourney(): Promise<Journey> {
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
      declaredWeather: 'clear',
      declaredRoad: 'wet',
      nightTravel: 'no',
      phoneCoverage: 'yes',
      riskScore: 1,
    })
    .returning();
  if (!row) throw new Error('fixture: the Journey insert returned no row');
  await upsertDeclaredCondition(
    harness.db,
    row.id,
    { minutesSlept: 420, physicalCondition: 1, mentalCondition: 1 },
    now,
  );
  await saveSourceCheck(harness.db, row.id, MINIMAL_RESULT, now);
  return row;
}

function request(journeyId: string, token?: string): Parameters<typeof evaluation>[0] {
  return new Request(`http://localhost/api/console/journeys/${journeyId}/risk`, {
    headers: token ? { cookie: `better-auth.session_token=${token}` } : {},
  });
}

function call(journeyId: string, token?: string) {
  return evaluation(request(journeyId, token), { params: Promise.resolve({ journeyId }) });
}

describe('who may read a risk evaluation', () => {
  it('serves a Monitor the eight rows and the stored score', async () => {
    await enrol('monitor', 'token-monitor');
    const declared = await declaredJourney();

    const response = await call(declared.id, 'token-monitor');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');

    const body = Evaluation.parse(await response.json());
    expect(body.rows).toHaveLength(8);
    expect(body.riskScore).toBe(1);
    expect(body.travellerName).toBe('Taylor Traveller');
    expect(body.checkedAt).toBe(now.toISOString());
    expect(body.rows.map((row) => row.points)).toEqual([0, 0, 0, 0, 1, 0, 0, 0]);
  });

  it('serves an Approver', async () => {
    await enrol('approver', 'token-approver');
    const declared = await declaredJourney();

    expect((await call(declared.id, 'token-approver')).status).toBe(200);
  });

  it('refuses a member with no Console role, and a request with no session', async () => {
    await enrol('member', 'token-member');
    const declared = await declaredJourney();

    expect((await call(declared.id, 'token-member')).status).toBe(403);
    expect((await call(declared.id)).status).toBe(401);
  });

  it('answers 404 for a Journey of another Company, as for one that does not exist', async () => {
    await enrol('monitor', 'token-monitor');
    const [other] = await harness.db
      .insert(company)
      .values({ name: 'Other Co', timeZone: 'America/Edmonton', smsNumber: '+14035550900' })
      .returning();
    const [stranger] = await harness.db
      .insert(person)
      .values({
        companyId: other?.id ?? '',
        name: 'Other Traveller',
        phone: '+14035550901',
        role: 'traveller',
        consent: 'granted',
      })
      .returning();
    const [theirs] = await harness.db
      .insert(journey)
      .values({
        companyId: other?.id ?? '',
        travellerId: stranger?.id ?? '',
        monitorId: fixture.monitor.id,
        state: 'ready',
        startPoint: 'Elsewhere',
        destination: 'Nowhere',
        plannedDeparture: now,
        expectedArrival: new Date(now.getTime() + 60 * 60_000),
      })
      .returning();

    const foreign = await call(theirs?.id ?? '', 'token-monitor');
    const missing = await call('00000000-0000-4000-8000-000000000000', 'token-monitor');
    const malformed = await call('not-a-uuid', 'token-monitor');

    expect(foreign.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(malformed.status).toBe(404);
    expect(await foreign.json()).toEqual(await missing.json());
  });
});

describe('what the evaluation shows', () => {
  it('still shows the Traveller answers when the stored check cannot be read', async () => {
    await enrol('monitor', 'token-monitor');
    const declared = await declaredJourney();
    await saveSourceCheck(
      harness.db,
      declared.id,
      { not: 'a source check' } as unknown as SourceCheckResult,
      now,
    );

    const body = Evaluation.parse(await (await call(declared.id, 'token-monitor')).json());

    expect(body.checkedAt).toBeNull();
    expect(body.rows.find((row) => row.factor === 'weather')?.sources).toEqual(['Not checked.']);
    expect(body.rows.find((row) => row.factor === 'roads')?.traveller).toBe('Wet');
  });
});

describe('after an Arrival Extension', () => {
  // protects: the "Journey length" row carries the point that risk_score now includes
  // fails_when: the row keeps showing the declared 3.5 h, so the dialog disagrees with the badge
  // no_claim: does not cover how the extension itself is written
  it('scores the extended length from the real start', async () => {
    await enrol('monitor', 'token-monitor');
    const declared = await declaredJourney();
    const startedAt = new Date('2026-07-15T20:30:00.000Z');
    await harness.db
      .update(journey)
      .set({
        state: 'underway',
        startedAt,
        arrivalExtendedTo: new Date(startedAt.getTime() + 5 * 3_600_000),
        extensionCount: 1,
        riskScore: 2,
      })
      .where(eq(journey.id, declared.id));

    const body = Evaluation.parse(await (await call(declared.id, 'token-monitor')).json());
    const row = body.rows.find((r) => r.factor === 'duration');
    expect(row?.points).toBe(1);
  });
});
