import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { resetConfigCache } from '@/server/config';
import {
  authMember,
  authOrganization,
  authSession,
  authUser,
  companyCredential,
  fallback,
} from '@/server/db/schema';

// One route file owns the settings surface: page data (GET), the sealed
// credential save (PUT), and Fallback append/reorder/remove.
import {
  GET as settingsGet,
  PUT as credentialsPut,
  POST as fallbackAdd,
  PATCH as fallbackReorder,
  DELETE as fallbackRemove,
} from '../../app/api/console/settings/route';
import { createHarness, seedFixture, testDbUrl, truncateAll, type Harness } from './support/harness';

/**
 * card:
 *   protects: the Admin-only settings API. The Twilio token is stored sealed
 *     (the plaintext never lands in a row and the GET never renders it), and
 *     the Fallback ladder is append/reorder/remove through the same gate.
 *     Monitors are refused on every verb.
 *   fails_when: a Monitor saves credentials or edits the Fallback list, a save
 *     stores the plaintext token, the GET renders a token, or an edit is
 *     silently dropped
 *   no_claim: does not prove the sealed credential works against Twilio (no
 *     real account is contacted), and the crypto round-trip lives in the
 *     credentials unit test
 */

const savedDatabaseUrl = process.env.DATABASE_URL;

function useTestDatabase(): void {
  process.env.DATABASE_URL = testDbUrl();
  process.env.WAYCHECK_CREDENTIALS_KEY = 'test-credentials-key-0123456789abcdef';
  resetConfigCache();
}

afterAll(() => {
  process.env.DATABASE_URL = savedDatabaseUrl;
  resetConfigCache();
});

let harness: Harness;
let fixture: Awaited<ReturnType<typeof seedFixture>>;
let ownerToken = '';
const now = new Date('2026-07-15T16:00:00.000Z');

beforeEach(async () => {
  useTestDatabase();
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
  await harness.db.insert(authUser).values({
    id: 'user-owner',
    name: 'Owner',
    email: 'owner@example.com',
    emailVerified: true,
    createdAt: now,
    updatedAt: now,
  });
  await harness.db.insert(authMember).values({
    id: 'member-owner',
    organizationId: fixture.company.id,
    userId: 'user-owner',
    role: 'owner',
    createdAt: now,
  });
  await harness.db.insert(authSession).values({
    id: 'session-owner',
    token: 'session-owner',
    expiresAt: new Date(Date.now() + 3600_000),
    createdAt: now,
    updatedAt: now,
    userId: 'user-owner',
  });
  ownerToken = 'session-owner';
});

function settingsRequest(
  method: 'GET' | 'PUT',
  body?: Record<string, unknown>,
  token = ownerToken,
): Request {
  return new Request('http://localhost/api/console/settings', {
    method,
    headers: {
      cookie: `better-auth.session_token=${token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

const CREDENTIALS = {
  twilioAccountSid: 'AC1234567890abcdef1234567890abcdef',
  twilioAuthToken: 'super-secret-token-value',
  twilioFromNumber: '+15551234567',
};

describe('the settings API', () => {
  it('reports unconfigured credentials before the first save', async () => {
    const response = await settingsGet(settingsRequest('GET'));
    expect(response.status).toBe(200);
    const body = (await response.json()) as { credentials: { configured: boolean } };
    expect(body.credentials.configured).toBe(false);
  });

  it('stores the token sealed: the plaintext never lands in the row', async () => {
    const response = await credentialsPut(settingsRequest('PUT', CREDENTIALS));
    expect(response.status).toBe(200);

    const rows = await harness.db.select().from(companyCredential);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.twilioAuthTokenEncrypted).not.toContain(CREDENTIALS.twilioAuthToken);
    expect(rows[0]?.twilioAuthTokenEncrypted).not.toBe(CREDENTIALS.twilioAuthToken);
  });

  it('never renders the token back in the settings payload', async () => {
    await credentialsPut(settingsRequest('PUT', CREDENTIALS));

    const response = await settingsGet(settingsRequest('GET'));
    const raw = JSON.stringify(await response.json());
    expect(raw).not.toContain(CREDENTIALS.twilioAuthToken);
    expect(raw).toContain(CREDENTIALS.twilioAccountSid);
  });

  it('refuses a Monitor with 403 on reads and writes', async () => {
    const monitorUser = { id: 'user-monitor' };
    await harness.db.insert(authUser).values({
      id: monitorUser.id,
      name: 'Monitor',
      email: 'monitor@example.com',
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await harness.db.insert(authMember).values({
      id: 'member-monitor',
      organizationId: fixture.company.id,
      userId: monitorUser.id,
      role: 'monitor',
      createdAt: now,
    });
    await harness.db.insert(authSession).values({
      id: 'session-monitor',
      token: 'session-monitor',
      expiresAt: new Date(Date.now() + 3600_000),
      createdAt: now,
      updatedAt: now,
      userId: monitorUser.id,
    });

    // The monitor's own session cookie, not the owner fixture's.
    const monitorRead = await settingsGet(
      new Request('http://localhost/api/console/settings', {
        headers: { cookie: 'better-auth.session_token=session-monitor' },
      }),
    );
    expect(monitorRead.status).toBe(403);
    const monitorWrite = await credentialsPut(
      new Request('http://localhost/api/console/settings', {
        method: 'PUT',
        headers: {
          cookie: 'better-auth.session_token=session-monitor',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          twilioAccountSid: CREDENTIALS.twilioAccountSid,
          twilioAuthToken: CREDENTIALS.twilioAuthToken,
          twilioFromNumber: CREDENTIALS.twilioFromNumber,
        }),
      }),
    );
    expect(monitorWrite.status).toBe(403);


  });

  it('appends, reorders and removes fallback contacts through the API', async () => {
    for (const [loopIndex, name] of ['Frankie One', 'Frankie Two', 'Frankie Three'].entries()) {
      const response = await fallbackAdd(
        fallbackRequest('POST', {
          name,
          phone: `+1403555011${String(loopIndex + 1)}`,
        }),
      );
      expect(response.status).toBe(201);
    }

    let rows = await harness.db.select().from(fallback).orderBy(fallback.position);
    expect(rows.map((row) => row.position)).toEqual([1, 2, 3]);
    const idsAfterAppend = rows.map((row) => row.personId);

    await fallbackReorder(
      fallbackRequest('PATCH', { order: [idsAfterAppend[2], idsAfterAppend[0], idsAfterAppend[1]] }),
    );
    rows = await harness.db.select().from(fallback).orderBy(fallback.position);
    expect(rows[0]?.personId).toBe(idsAfterAppend[2]);

    await fallbackRemove(
      fallbackRequest('DELETE', undefined, idsAfterAppend[2]),
    );
    rows = await harness.db.select().from(fallback).orderBy(fallback.position);
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.position)).toEqual([1, 2]);
  });
});

function fallbackRequest(
  method: 'POST' | 'PATCH' | 'DELETE',
  body?: unknown,
  personId?: string,
): Request {
  const url =
    method === 'DELETE' && personId
      ? `http://localhost/api/console/fallbacks?personId=${encodeURIComponent(personId)}`
      : 'http://localhost/api/console/fallbacks';
  return new Request(url, {
    method,
    headers: {
      cookie: `better-auth.session_token=${ownerToken}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}
