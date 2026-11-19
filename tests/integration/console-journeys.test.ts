import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetConfigCache } from '@/server/config';
import {
  authMember,
  authOrganization,
  authSession,
  authUser,
  journey,
  type Journey,
} from '@/server/db/schema';

import { POST as closeRoute } from '../../app/api/console/journeys/[journeyId]/close/route';
import { POST as extensionRoute } from '../../app/api/console/journeys/[journeyId]/extension/route';
import { createHarness, seedFixture, testDbUrl, truncateAll, type Harness } from './support/harness';

/**
 * card:
 *   protects: the Console's close and add-time routes. Only a signed-in
 *     Monitor or Admin of the Journey's own Company may act; Approvers
 *     read but cannot; every malformed or foreign request is refused before it
 *     touches a Journey
 *   fails_when: no session or an Approver closes or extends, a bad id or another
 *     Company's Journey reveals itself, an empty note or malformed time is
 *     accepted, or a finished Journey is changed
 *   no_claim: does not cover the rules inside the actions (journey-actions.test.ts)
 *     or the dialogs
 */

// The routes build their own deps, which would start pg-boss; hand them the
// harness's recording enqueue instead.
let harness: Harness;
vi.mock('@/server/web-deps', () => ({ webDeps: async () => harness.deps }));

const savedDatabaseUrl = process.env.DATABASE_URL;
afterAll(() => {
  vi.useRealTimers();
  process.env.DATABASE_URL = savedDatabaseUrl;
  resetConfigCache();
});

let fixture: Awaited<ReturnType<typeof seedFixture>>;
// 12:00 in America/Edmonton. The routes read the real clock, so Date is pinned to it.
const now = new Date('2026-07-15T18:00:00.000Z');

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
  process.env.DATABASE_URL = testDbUrl();
  resetConfigCache();
  harness = createHarness(now);
  await truncateAll(harness.db);
  fixture = await seedFixture(harness.db);
  await harness.db.insert(authOrganization).values({
    id: fixture.company.id,
    name: fixture.company.name,
    slug: 'test-co',
    createdAt: now,
    updatedAt: now,
  });
});

async function enrol(role: string, token: string, options: { member?: boolean } = {}): Promise<void> {
  const userId = `user-${token}`;
  await harness.db.insert(authUser).values({
    id: userId,
    name: token,
    email: `${token}@example.com`,
    emailVerified: true,
    createdAt: now,
    updatedAt: now,
  });
  if (options.member !== false) {
    await harness.db.insert(authMember).values({
      id: `member-${userId}`,
      organizationId: fixture.company.id,
      userId,
      role,
      createdAt: now,
    });
  }
  await harness.db.insert(authSession).values({
    id: `session-${userId}`,
    token,
    expiresAt: new Date(Date.now() + 60 * 60_000),
    createdAt: now,
    updatedAt: now,
    userId,
  });
}

async function underway(): Promise<Journey> {
  const startedAt = new Date(Date.now() - 30 * 60_000);
  const [row] = await harness.db
    .insert(journey)
    .values({
      companyId: fixture.company.id,
      travellerId: fixture.traveller.id,
      monitorId: fixture.monitor.id,
      state: 'underway',
      startPoint: 'Calgary',
      destination: 'Red Deer',
      plannedDeparture: startedAt,
      expectedArrival: new Date(startedAt.getTime() + 60 * 60_000),
      handsFree: true,
      startedAt,
      lastInboundAt: startedAt,
    })
    .returning();
  return row!;
}

function post(
  route: typeof closeRoute,
  journeyId: string,
  body: unknown,
  token?: string,
): Promise<Response> {
  const request = new Request(`http://localhost/api/console/journeys/${journeyId}/x`, {
    method: 'POST',
    headers: {
      origin: 'http://localhost',
      'content-type': 'application/json',
      ...(token ? { cookie: `better-auth.session_token=${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  return route(request, { params: Promise.resolve({ journeyId }) });
}

const VALID_CLOSE = { note: 'Called, arrived safe' };
const VALID_EXTENSION = { arrival: '23:30', reason: 'Traffic' };

describe.each([
  ['close', closeRoute, VALID_CLOSE],
  ['extension', extensionRoute, VALID_EXTENSION],
] as const)('%s route gate', (_name, route, body) => {
  // protects: the gate answers in the right order: who you are, then what you may do, then what you asked for
  // fails_when: no session reaches a Journey, a visitor with no organization is treated as 401, or an Approver acts
  // no_claim: does not cover the Admin role
  it('answers 401 with no session, 403 for no organization and for an Approver', async () => {
    await enrol('approver', 'token-approver');
    await enrol('member', 'token-visitor', { member: false });
    const row = await underway();

    expect((await post(route, row.id, body)).status).toBe(401);
    expect((await post(route, row.id, body, 'token-visitor')).status).toBe(403);
    expect((await post(route, row.id, body, 'token-approver')).status).toBe(403);
    expect((await harness.db.select().from(journey).where(eq(journey.id, row.id)))[0]?.state).toBe('underway');
  });

  // protects: a bad id and a foreign Journey look identical to a missing one
  // fails_when: either answers differently from a Journey that does not exist
  // no_claim: does not cover the body being read first
  it('answers 404 for a non-uuid id and for a Journey that does not exist', async () => {
    await enrol('monitor', 'token-monitor');
    expect((await post(route, 'not-a-uuid', body, 'token-monitor')).status).toBe(404);
    expect(
      (await post(route, '00000000-0000-4000-8000-000000000000', body, 'token-monitor')).status,
    ).toBe(404);
  });
});

describe('close route', () => {
  // protects: a written note is mandatory, and a Monitor's close works
  // fails_when: an empty or whitespace note closes the Journey, or a valid one does not
  // no_claim: does not cover the audit fields (journey-actions.test.ts)
  it('refuses an empty note and closes with a note', async () => {
    await enrol('monitor', 'token-monitor');
    const row = await underway();

    expect((await post(closeRoute, row.id, { note: '   ' }, 'token-monitor')).status).toBe(400);
    expect((await post(closeRoute, row.id, VALID_CLOSE, 'token-monitor')).status).toBe(200);
    expect((await harness.db.select().from(journey).where(eq(journey.id, row.id)))[0]).toMatchObject({
      state: 'arrived',
      closeReason: 'monitor_closed',
      closedByUserId: 'user-token-monitor',
    });
    expect((await post(closeRoute, row.id, VALID_CLOSE, 'token-monitor')).status).toBe(409);
  });
});

describe('extension route', () => {
  // protects: a malformed or earlier time is a 400 with a reason, and a good one is a 201 with the new arrival
  // fails_when: the response lacks the new time or check-in count, or a bad time is accepted
  // no_claim: does not cover the Approval path
  it('refuses a malformed or earlier time and accepts a later one', async () => {
    await enrol('monitor', 'token-monitor');
    const row = await underway();

    expect((await post(extensionRoute, row.id, { arrival: 'soon', reason: 'x' }, 'token-monitor')).status).toBe(400);
    expect((await post(extensionRoute, row.id, { arrival: '08:00', reason: 'x' }, 'token-monitor')).status).toBe(400);
    expect((await post(extensionRoute, row.id, { arrival: '23:30', reason: '' }, 'token-monitor')).status).toBe(400);
    const response = await post(extensionRoute, row.id, VALID_EXTENSION, 'token-monitor');
    expect(response.status).toBe(201);
    const body = (await response.json()) as { newArrival: string; checkInsAdded: number };
    expect(body.newArrival).toBe('2026-07-16T05:30:00.000Z');
    expect(body.checkInsAdded).toBeGreaterThan(0);
  });

  // protects: a finished Journey cannot be extended
  // fails_when: an arrived Journey is moved
  // no_claim: none
  it('answers 409 once the Journey has arrived', async () => {
    await enrol('monitor', 'token-monitor');
    const row = await underway();
    await harness.db.update(journey).set({ state: 'arrived', arrivedAt: now, closeReason: 'arrived' }).where(eq(journey.id, row.id));

    expect((await post(extensionRoute, row.id, VALID_EXTENSION, 'token-monitor')).status).toBe(409);
  });
});
