import { POST as authPost } from '../../app/api/auth/[...all]/route';
import { z } from 'zod';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { resetConfigCache } from '@/server/config';
import { recordBeat, WATCHDOG_PROCESS } from '@/server/db/repo/watchdog';
import {
  authMember,
  authOrganization,
  authSession,
  authUser,
  company,
  journey,
  person,
} from '@/server/db/schema';

import { GET as board, POST as boardRefresh } from '../../app/api/console/live-board/route';
import {
  createHarness,
  seedFixture,
  testDbUrl,
  truncateAll,
  type Harness,
} from './support/harness';

/**
 * card:
 *   protects: the Console's role gate. The Live Board carries a Traveller's
 *     location and the number that reaches them, so it answers only a valid,
 *     unexpired session whose member role may see it, and it serves that
 *     member's own Company
 *   fails_when: a missing, unknown or expired session reads the board, a
 *     member without a Console role reads it, or a member is served a Company
 *     they do not belong to, or a leftover `owner` membership is served
 *   no_claim: does not prove the Better Auth sign-in flow itself (that is the
 *     vendor's), does not prove the page renders, and does not cover other
 *     console routes, which arrive with their own issues
 */

const savedDatabaseUrl = process.env.DATABASE_URL;

function useTestDatabase(): void {
  process.env.DATABASE_URL = testDbUrl();
  resetConfigCache();
}

afterAll(() => {
  process.env.DATABASE_URL = savedDatabaseUrl;
  resetConfigCache();
});

let harness: Harness;
let fixture: Awaited<ReturnType<typeof seedFixture>>;
const now = new Date('2026-07-15T16:00:00.000Z');

/** The board response, validated once at the boundary before any field is read. */
const BoardResponse = z.object({
  rows: z.array(
    z.object({
      journeyId: z.string(),
      travellerName: z.string(),
      travellerPhone: z.string(),
      flaggedCount: z.number(),
      undeliveredAlertCount: z.number(),
    }),
  ),
  health: z.object({
    heartbeatAgeSec: z.number().nullable(),
    outageOpen: z.boolean(),
  }),
  readAt: z.string(),
});

const ErrorBody = z.object({ error: z.string(), reason: z.string() });

beforeEach(async () => {
  useTestDatabase();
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

/** A console identity: user + member, plus an optional live session. */
async function enrol(options: {
  email: string;
  role: string;
  session?: { token: string; expiresInMin?: number };
}): Promise<void> {
  const userId = `user-${options.email.replace(/[^a-z]/g, '')}`;
  await harness.db.insert(authUser).values({
    id: userId,
    name: options.email,
    email: options.email,
    emailVerified: true,
    createdAt: now,
    updatedAt: now,
  });
  await harness.db.insert(authMember).values({
    id: `member-${userId}`,
    organizationId: fixture.company.id,
    userId,
    role: options.role,
    createdAt: now,
  });
  if (options.session) {
    // The route checks expiry against the real clock (it runs on
    // `systemClock`), so the session must be relative to now, not to the
    // harness's fixed test instant.
    await harness.db.insert(authSession).values({
      id: `session-${userId}`,
      token: options.session.token,
      expiresAt: new Date(Date.now() + (options.session.expiresInMin ?? 60) * 60_000),
      createdAt: now,
      updatedAt: now,
      userId,
    });
  }
}

function boardRequest(sessionToken?: string): Request {
  return new Request('http://localhost/api/console/live-board', {
    headers: sessionToken ? { cookie: `better-auth.session_token=${sessionToken}` } : {},
  });
}

/** One underway Journey so the board has a row to serve or withhold. */
async function seedUnderway(): Promise<void> {
  await harness.db.insert(journey).values({
    companyId: fixture.company.id,
    travellerId: fixture.traveller.id,
    monitorId: fixture.monitor.id,
    state: 'underway',
    startPoint: 'Calgary',
    destination: 'Edmonton',
    plannedDeparture: now,
    expectedArrival: new Date(now.getTime() + 180 * 60_000),
    handsFree: true,
    startedAt: now,
    lastInboundAt: now,
    createdAt: now,
    updatedAt: now,
  });
}

describe('the Live Board role gate', () => {
  it('serves the board to a Monitor', async () => {
    await enrol({ email: 'morgan@example.com', role: 'monitor' });
    await enrol({
      email: 'session-morgan@example.com',
      role: 'monitor',
      session: { token: 'token-monitor' },
    });
    await seedUnderway();

    const response = await board(boardRequest('token-monitor'));
    expect(response.status).toBe(200);
    const body = BoardResponse.parse(await response.json());
    expect(body.rows.map((row) => row.travellerName)).toEqual(['Taylor Traveller']);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  it('serves the board to an Admin', async () => {
    await enrol({
      email: 'admin@example.com',
      role: 'admin',
      session: { token: 'token-admin' },
    });

    const response = await board(boardRequest('token-admin'));
    expect(response.status).toBe(200);
  });

  it('refuses a membership still marked owner', async () => {
    await enrol({
      email: 'owner@example.com',
      role: 'owner',
      session: { token: 'token-owner' },
    });

    const response = await board(boardRequest('token-owner'));
    expect(response.status).toBe(403);
    expect(ErrorBody.parse(await response.json()).reason).toBe('forbidden');
  });

  it('serves the board to an Approver, who reads it to reach a risk evaluation', async () => {
    await enrol({
      email: 'alex@example.com',
      role: 'approver',
      session: { token: 'token-approver' },
    });

    const response = await board(boardRequest('token-approver'));
    expect(response.status).toBe(200);
  });

  it('refuses a request with no session cookie', async () => {
    const response = await board(boardRequest(undefined));
    expect(response.status).toBe(401);
    expect(ErrorBody.parse(await response.json()).reason).toBe('no_session');
  });

  it('refuses an unknown session token', async () => {
    const response = await board(boardRequest('no-such-token'));
    expect(response.status).toBe(401);
    expect(ErrorBody.parse(await response.json()).reason).toBe('no_session');
  });

  it('refuses an expired session', async () => {
    await enrol({
      email: 'stale@example.com',
      role: 'monitor',
      session: { token: 'token-stale', expiresInMin: -1 },
    });

    const response = await board(boardRequest('token-stale'));
    expect(response.status).toBe(401);
    expect(ErrorBody.parse(await response.json()).reason).toBe('expired');
  });

  it('refuses a member with no Console role', async () => {
    await enrol({ email: 'plain@example.com', role: 'member' });
    await enrol({
      email: 'session-plain@example.com',
      role: 'member',
      session: { token: 'token-plain' },
    });

    const response = await board(boardRequest('token-plain'));
    expect(response.status).toBe(403);
    expect(ErrorBody.parse(await response.json()).reason).toBe('forbidden');
  });

  it('refuses a user with no organization membership', async () => {
    const userId = 'user-lonely';
    await harness.db.insert(authUser).values({
      id: userId,
      name: 'Lonely',
      email: 'lonely@example.com',
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await harness.db.insert(authSession).values({
      id: 'session-lonely',
      token: 'token-lonely',
      // Expiry is checked against the real clock, so it must be relative to it.
      expiresAt: new Date(Date.now() + 60 * 60_000),
      createdAt: now,
      updatedAt: now,
      userId,
    });

    const response = await board(boardRequest('token-lonely'));
    expect(response.status).toBe(403);
    expect(ErrorBody.parse(await response.json()).reason).toBe('no_organization');
  });

  it('serves only the member own Company rows', async () => {
    // A second Company with its own underway Journey, which the member must
    // never see.
    const [otherCompany] = await harness.db
      .insert(company)
      .values({ name: 'Other Co', timeZone: 'America/Edmonton', smsNumber: '+14035550900' })
      .returning();
    const [otherTraveller] = await harness.db
      .insert(person)
      .values({
        companyId: otherCompany?.id ?? '',
        name: 'Other Traveller',
        phone: '+14035550901',
        role: 'traveller',
        consent: 'granted',
      })
      .returning();
    await harness.db.insert(journey).values({
      companyId: otherCompany?.id ?? '',
      travellerId: otherTraveller?.id ?? '',
      monitorId: fixture.monitor.id,
      state: 'underway',
      startPoint: 'Elsewhere',
      destination: 'Nowhere',
      plannedDeparture: now,
      expectedArrival: new Date(now.getTime() + 60 * 60_000),
      handsFree: true,
      startedAt: now,
      lastInboundAt: now,
      createdAt: now,
      updatedAt: now,
    });
    await seedUnderway();

    await enrol({
      email: 'morgan@example.com',
      role: 'monitor',
      session: { token: 'token-fixture' },
    });

    const response = await board(boardRequest('token-fixture'));
    const body = BoardResponse.parse(await response.json());
    expect(body.rows.map((row) => row.travellerName)).toEqual(['Taylor Traveller']);
  });
});

describe('the Live Board refresh (POST)', () => {
  function refreshRequest(sessionToken?: string): Request {
    return new Request('http://localhost/api/console/live-board', {
      method: 'POST',
      headers: {
        origin: 'http://localhost',
        ...(sessionToken ? { cookie: `better-auth.session_token=${sessionToken}` } : {}),
      },
    });
  }

  it('refuses a request with no session', async () => {
    const response = await boardRefresh(refreshRequest(undefined));
    expect(response.status).toBe(401);
  });

  it('refuses a member with no Console role', async () => {
    await enrol({ email: 'plain@example.com', role: 'member', session: { token: 'token-plain' } });

    const response = await boardRefresh(refreshRequest('token-plain'));
    expect(response.status).toBe(403);
  });

  it('serves a Monitor the board and says the Watchdog answered when it just checked', async () => {
    await enrol({ email: 'morgan@example.com', role: 'monitor', session: { token: 'token-monitor' } });
    // The route runs on the real clock, so the beat must be a real "just now".
    await recordBeat(harness.db, WATCHDOG_PROCESS, new Date());
    await seedUnderway();

    const response = await boardRefresh(refreshRequest('token-monitor'));
    expect(response.status).toBe(200);
    const body = BoardResponse.extend({ watchdogAnswered: z.boolean() }).parse(await response.json());
    expect(body.watchdogAnswered).toBe(true);
    expect(body.rows).toHaveLength(1);
  });

  // protects: a signed-in Monitor's cookie cannot be used by a page on a sibling
  //           origin to trigger the refresh, which asks the Watchdog to check
  // fails_when: a valid session on a POST from another origin, or from none, is served
  // no_claim: does not model the browser sending the cookie; it supplies the cookie itself
  it.each([
    ['a sibling origin', { origin: 'http://localhost:8000' }],
    ['a null origin', { origin: 'null' }],
    ['no origin at all', {}],
  ])('refuses a signed-in Monitor\'s POST from %s, before reading the session', async (_name, extra) => {
    await enrol({ email: 'morgan@example.com', role: 'monitor', session: { token: 'token-monitor' } });
    await seedUnderway();

    const response = await boardRefresh(
      new Request('http://localhost/api/console/live-board', {
        method: 'POST',
        headers: { cookie: 'better-auth.session_token=token-monitor', ...extra },
      }),
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ reason: 'cross_origin' });
  });
});

describe('organization-management API exposure', () => {
  it('does not expose Better Auth organization creation to self-registered users', async () => {
    const response = await authPost(
      new Request('http://localhost/api/auth/organization/create', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Unapproved', slug: 'unapproved' }),
      }),
    );
    expect(response.status).toBe(404);
  });
});
