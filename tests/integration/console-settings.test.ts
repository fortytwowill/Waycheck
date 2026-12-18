import { eq } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getConfig, resetConfigCache } from '@/server/config';
import { openCredential } from '@/server/crypto/credentials';
import { appendToList } from '@/server/db/repo/person';
import {
  authMember,
  authOrganization,
  authSession,
  authUser,
  company,
  companyCredential,
  fallback,
  journey,
  monitorAlert,
  person,
  platformSetting,
} from '@/server/db/schema';

// One route file owns the settings surface: page data (GET) and the sealed
// credential save (PUT). The contact lists have their own route file.
import { GET as settingsGet, PUT as credentialsPut } from '../../app/api/console/settings/route';
import { PATCH as fallbackReorder, DELETE as fallbackRemove } from '../../app/api/console/contacts/route';
import { PUT as watchdogPut } from '../../app/api/console/settings/watchdog/route';
import { PUT as emailPut } from '../../app/api/console/settings/email/route';
import { PUT as sourcesPut } from '../../app/api/console/settings/sources/route';
import { PUT as monitorAckPut } from '../../app/api/console/settings/monitor-acknowledgement/route';
import { POST as testPost } from '../../app/api/console/settings/test/route';
import { createHarness, seedFixture, testDbUrl, truncateAll, type Harness } from './support/harness';

/**
 * card:
 *   protects: the Admin-only settings API. The Twilio token is stored sealed
 *     (the plaintext never lands in a row and the GET never renders it), and
 *     the Monitor and Approver lists are reorder/remove through the same
 *     gate, with the last Monitor protected from removal. Monitors are refused
 *     on every verb.
 *   fails_when: a Monitor saves credentials or edits a contact list, a save
 *     stores the plaintext token, the GET renders a token, an edit is silently
 *     dropped, or the only Monitor can be removed
 *   no_claim: does not prove the sealed credential works against Twilio (no
 *     real account is contacted), and the crypto round-trip lives in the
 *     credentials unit test
 */

const savedDatabaseUrl = process.env.DATABASE_URL;

function useTestDatabase(): void {
  process.env.DATABASE_URL = testDbUrl();
  process.env.WAYCHECK_CREDENTIALS_KEY = 'test-credentials-key-0123456789' + 'abcdef';
  resetConfigCache();
}

afterAll(() => {
  process.env.DATABASE_URL = savedDatabaseUrl;
  resetConfigCache();
});

let harness: Harness;
// The PUT queues a messaging check. The harness's recording enqueue stands in for pg-boss.
vi.mock('@/server/web-deps', () => ({ webDeps: async () => harness.deps }));
let fixture: Awaited<ReturnType<typeof seedFixture>>;
let adminToken = '';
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
    id: 'user-admin',
    name: 'Admin',
    email: 'admin@example.com',
    emailVerified: true,
    createdAt: now,
    updatedAt: now,
  });
  await harness.db.insert(authMember).values({
    id: 'member-admin',
    organizationId: fixture.company.id,
    userId: 'user-admin',
    role: 'admin',
    createdAt: now,
  });
  await harness.db.insert(authSession).values({
    id: 'session-admin',
    token: 'session-admin',
    expiresAt: new Date(Date.now() + 3600_000),
    createdAt: now,
    updatedAt: now,
    userId: 'user-admin',
  });
  adminToken = 'session-admin';
});

function settingsRequest(
  method: 'GET' | 'PUT',
  body?: Record<string, unknown>,
  token = adminToken,
): Request {
  return new Request('http://localhost/api/console/settings', {
    method,
    headers: {
      origin: 'http://localhost',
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

/** A contact already on a list, as an approved invitation leaves them. */
async function addContact(ladder: 'monitor' | 'approver', name: string, phone: string): Promise<string> {
  const [row] = await harness.db
    .insert(person)
    .values({ companyId: fixture.company.id, name, phone, role: ladder, consent: 'granted' })
    .returning({ id: person.id });
  if (!row) throw new Error('addContact: no row');
  await appendToList(harness.db, fixture.company.id, ladder, row.id);
  return row.id;
}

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

  /**
   * card:
   *   protects: saving Company credentials queues a messaging check for that Company
   *     at once, so a corrected token clears START without waiting for the next hour
   *   fails_when: no check is queued on save, or it is queued for another Company
   */
  it('queues one messaging check for the Company on save', async () => {
    await credentialsPut(settingsRequest('PUT', CREDENTIALS));

    const checks = harness.enqueued.filter((job) => job.queue === 'messaging.check');
    expect(checks).toHaveLength(1);
    expect(checks[0]?.payload).toEqual({ companyId: fixture.company.id });
  });

  it('never renders the token back in the settings payload', async () => {
    await credentialsPut(settingsRequest('PUT', CREDENTIALS));

    const response = await settingsGet(settingsRequest('GET'));
    const raw = JSON.stringify(await response.json());
    expect(raw).not.toContain(CREDENTIALS.twilioAuthToken);
    expect(raw).toContain(CREDENTIALS.twilioAccountSid);
  });

  it('moves the Company sending number to the one saved', async () => {
    const response = await credentialsPut(
      settingsRequest('PUT', { ...CREDENTIALS, twilioFromNumber: '+14035550177' }),
    );
    expect(response.status).toBe(200);

    const [row] = await harness.db.select().from(company).where(eq(company.id, fixture.company.id));
    expect(row?.smsNumber).toBe('+14035550177');
  });

  it('refuses a sending number that belongs to another Company and changes nothing', async () => {
    await harness.db
      .insert(company)
      .values({ name: 'Other Co', timeZone: 'America/Edmonton', smsNumber: '+14035550199' });
    const response = await credentialsPut(
      settingsRequest('PUT', { ...CREDENTIALS, twilioFromNumber: '+14035550199' }),
    );
    expect(response.status).toBe(409);

    const [row] = await harness.db.select().from(company).where(eq(company.id, fixture.company.id));
    expect(row?.smsNumber).toBe(fixture.company.smsNumber);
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

    // The monitor's own session cookie, not the Admin fixture's.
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
          origin: 'http://localhost',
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

    const monitorReorder = await fallbackReorder(
      fallbackRequest('PATCH', { ladder: 'monitor', order: [fixture.monitor.id] }, '', 'session-monitor'),
    );
    expect(monitorReorder.status).toBe(403);
  });

  it('reorders and removes contacts through the API, the top person being the Monitor', async () => {
    for (const [loopIndex, name] of ['Frankie One', 'Frankie Two', 'Frankie Three'].entries()) {
      await addContact('monitor', name, `+1403555011${String(loopIndex + 1)}`);
    }

    // The fixture Monitor holds position 1, so three contacts make four.
    let rows = await harness.db.select().from(fallback).orderBy(fallback.position);
    expect(rows.map((row) => row.position)).toEqual([1, 2, 3, 4]);
    const idsAfterAppend = rows.map((row) => row.personId);

    // The whole list is sent, position 1 included: the last Fallback becomes the Monitor.
    const reordered = await fallbackReorder(
      fallbackRequest('PATCH', {
        ladder: 'monitor',
        order: [idsAfterAppend[3], idsAfterAppend[0], idsAfterAppend[1], idsAfterAppend[2]],
      }),
    );
    expect(reordered.status).toBe(200);
    rows = await harness.db.select().from(fallback).orderBy(fallback.position);
    expect(rows[0]?.personId).toBe(idsAfterAppend[3]);

    await fallbackRemove(
      fallbackRequest('DELETE', undefined, `?ladder=monitor&personId=${idsAfterAppend[3]}`),
    );
    rows = await harness.db.select().from(fallback).orderBy(fallback.position);
    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.position)).toEqual([1, 2, 3]);
  });

  it('keeps the Monitor list and the Approver list in separate position runs', async () => {
    let n = 0;
    for (const ladder of ['monitor', 'approver', 'monitor', 'approver'] as const) {
      n += 1;
      await addContact(ladder, `Contact ${String(n)}`, `+1403555012${String(n)}`);
    }

    const rows = await harness.db.select().from(fallback);
    // The fixture Monitor holds position 1 of the Monitor list.
    const expected = { monitor: [1, 2, 3], approver: [1, 2] };
    for (const ladder of ['monitor', 'approver'] as const) {
      const positions = rows
        .filter((row) => row.ladder === ladder)
        .map((row) => row.position)
        .sort();
      expect(positions).toEqual(expected[ladder]);
    }
  });

  it('refuses a stale reorder and leaves the positions as they were', async () => {
    for (const n of [1, 2]) await addContact('monitor', `Frankie ${String(n)}`, `+1403555013${String(n)}`);
    const before = await harness.db.select().from(fallback).orderBy(fallback.position);
    const [first] = before;

    const stale = await fallbackReorder(
      fallbackRequest('PATCH', { ladder: 'monitor', order: [first?.personId] }),
    );
    expect(stale.status).toBe(409);

    const after = await harness.db.select().from(fallback).orderBy(fallback.position);
    expect(after.map((row) => [row.personId, row.position])).toEqual(
      before.map((row) => [row.personId, row.position]),
    );
  });

  it('refuses to remove the only Monitor and changes nothing', async () => {
    const response = await fallbackRemove(
      fallbackRequest('DELETE', undefined, `?ladder=monitor&personId=${fixture.monitor.id}`),
    );

    expect(response.status).toBe(409);
    expect(((await response.json()) as { error: string }).error).toBe(
      'The Monitor list needs at least one person. Add someone else before removing the last one.',
    );
    const rows = await harness.db.select().from(fallback);
    expect(rows.map((row) => [row.ladder, row.personId, row.position])).toEqual([
      ['monitor', fixture.monitor.id, 1],
    ]);
  });
});

function fallbackRequest(
  method: 'PATCH' | 'DELETE',
  body?: unknown,
  query = '',
  token = adminToken,
): Request {
  return new Request(`http://localhost/api/console/contacts${query}`, {
    method,
    headers: {
      origin: 'http://localhost',
      cookie: `better-auth.session_token=${token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

async function monitorSession(): Promise<string> {
  await harness.db.insert(authUser).values({
    id: 'user-monitor-svc',
    name: 'Monitor',
    email: 'monitor@example.com',
    emailVerified: true,
    createdAt: now,
    updatedAt: now,
  });
  await harness.db.insert(authMember).values({
    id: 'member-monitor-svc',
    organizationId: fixture.company.id,
    userId: 'user-monitor-svc',
    role: 'monitor',
    createdAt: now,
  });
  await harness.db.insert(authSession).values({
    id: 'session-monitor-svc',
    token: 'session-monitor-svc',
    expiresAt: new Date(Date.now() + 3600_000),
    createdAt: now,
    updatedAt: now,
    userId: 'user-monitor-svc',
  });
  return 'session-monitor-svc';
}

describe('outside services', () => {
  const KEYS = {
    googleMapsKey: 'AIzaDummyDummyDummyDummyDummyDummyDummy0',
    roadAlbertaKey: 'dummy-alberta-key',
    roadSaskatchewanKey: 'dummy-sk-key',
    roadManitobaKey: 'dummy-mb-key',
  };

  function sourcesRequest(body: unknown, token = adminToken): Request {
    return new Request('http://localhost/api/console/settings/sources', {
      method: 'PUT',
      headers: {
        origin: 'http://localhost',
        cookie: `better-auth.session_token=${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  }

  function testRequest(body: unknown, token = adminToken): Request {
    return new Request('http://localhost/api/console/settings/test', {
      method: 'POST',
      headers: {
        origin: 'http://localhost',
        cookie: `better-auth.session_token=${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  }

  it('stores every key sealed and reports booleans only', async () => {
    const saved = await sourcesPut(sourcesRequest({ ...KEYS, roadBcEnabled: true }));
    expect(saved.status).toBe(200);

    const [row] = await harness.db.select().from(companyCredential);
    const config = getConfig();
    expect(row?.googleMapsKeyEncrypted).not.toBe(KEYS.googleMapsKey);
    expect(openCredential(config, row?.googleMapsKeyEncrypted ?? '')).toBe(KEYS.googleMapsKey);
    expect(openCredential(config, row?.roadAlbertaKeyEncrypted ?? '')).toBe(KEYS.roadAlbertaKey);
    expect(openCredential(config, row?.roadSaskatchewanKeyEncrypted ?? '')).toBe(KEYS.roadSaskatchewanKey);
    expect(openCredential(config, row?.roadManitobaKeyEncrypted ?? '')).toBe(KEYS.roadManitobaKey);
    expect(row?.roadBcEnabled).toBe(true);

    const response = await settingsGet(settingsRequest('GET'));
    const raw = await response.text();
    for (const key of Object.values(KEYS)) expect(raw).not.toContain(key);
    const parsed = JSON.parse(raw) as {
      credentials: { configured: boolean };
      sources: Record<string, boolean>;
    };
    expect(parsed.sources).toEqual({
      googleMaps: true,
      roadAlberta: true,
      roadSaskatchewan: true,
      roadManitoba: true,
      roadBcEnabled: true,
    });
    // Saving services alone does not make Twilio "configured".
    expect(parsed.credentials.configured).toBe(false);
  });

  it('keeps earlier keys when a later save carries only one', async () => {
    await sourcesPut(sourcesRequest(KEYS));
    await sourcesPut(sourcesRequest({ roadBcEnabled: true }));
    const [row] = await harness.db.select().from(companyCredential);
    expect(row?.googleMapsKeyEncrypted).toBeTruthy();
    expect(row?.roadBcEnabled).toBe(true);
  });

  it('refuses an empty save', async () => {
    expect((await sourcesPut(sourcesRequest({}))).status).toBe(400);
  });

  it('tells the Admin a refused Google key is refused, without echoing the key', async () => {
    await sourcesPut(sourcesRequest({ googleMapsKey: KEYS.googleMapsKey }));
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          Response.json({ status: 'REQUEST_DENIED', error_message: 'The provided API key is invalid.' }),
        ),
      ),
    );
    try {
      const response = await testPost(testRequest({ source: 'google_maps' }));
      const raw = await response.text();
      expect(raw).not.toContain(KEYS.googleMapsKey);
      const body = JSON.parse(raw) as { ok: boolean; detail: string };
      expect(body.ok).toBe(false);
      expect(body.detail).toContain('Geocoding refused: The provided API key is invalid.');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('says so when a keyed source has nothing saved', async () => {
    const response = await testPost(testRequest({ source: 'road_alberta' }));
    expect(await response.json()).toEqual({ ok: false, detail: 'No key is saved yet.' });
  });

  it('refuses a Monitor on both routes', async () => {
    const token = await monitorSession();
    expect((await sourcesPut(sourcesRequest(KEYS, token))).status).toBe(403);
    expect((await testPost(testRequest({ source: 'road_bc' }, token))).status).toBe(403);
  });
});

describe('Company email (Resend)', () => {
  const RESEND_KEY = 're_dummydummydummydummy';

  function emailRequest(body: unknown): Request {
    return new Request('http://localhost/api/console/settings/email', {
      method: 'PUT',
      headers: {
        origin: 'http://localhost',
        cookie: `better-auth.session_token=${adminToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  }

  async function errorOf(response: Response): Promise<string> {
    const body = (await response.json()) as { error: string };
    return body.error;
  }

  it('refuses a From address a provider would refuse', async () => {
    const response = await emailPut(emailRequest({ resendApiKey: RESEND_KEY, from: 'no-reply@localhost' }));
    expect(response.status).toBe(400);
  });

  it('refuses a key that does not start with re_', async () => {
    const response = await emailPut(
      emailRequest({ resendApiKey: 'sk_dummydummydummydummy', from: 'Test Co <alerts@example.com>' }),
    );
    expect(response.status).toBe(400);
    expect(await errorOf(response)).toBe('A Resend API key starts with re_');
  });

  it('wants both fields on the first save', async () => {
    const response = await emailPut(emailRequest({ resendApiKey: RESEND_KEY }));
    expect(response.status).toBe(400);
    expect(await errorOf(response)).toBe('Enter both the Resend key and the From address.');
  });

  it('stores the key sealed, and the page data shows the From but never the key', async () => {
    const saved = await emailPut(
      emailRequest({ resendApiKey: RESEND_KEY, from: 'Test Co <alerts@example.com>' }),
    );
    expect(saved.status).toBe(200);

    const [row] = await harness.db.select().from(companyCredential);
    expect(row?.resendApiKeyEncrypted).not.toBe(RESEND_KEY);
    expect(openCredential(getConfig(), row?.resendApiKeyEncrypted ?? '')).toBe(RESEND_KEY);

    const raw = await (await settingsGet(settingsRequest('GET'))).text();
    expect(raw).not.toContain(RESEND_KEY);
    const parsed = JSON.parse(raw) as { email: { configured: boolean; from: string } };
    expect(parsed.email).toEqual({ configured: true, from: 'Test Co <alerts@example.com>' });
  });

  it('keeps the saved From when a later save carries only a new key', async () => {
    await emailPut(emailRequest({ resendApiKey: RESEND_KEY, from: 'Test Co <alerts@example.com>' }));
    const replaced = await emailPut(emailRequest({ resendApiKey: 're_anotherdummykey0123456' }));
    expect(replaced.status).toBe(200);
    const [row] = await harness.db.select().from(companyCredential);
    expect(row?.resendFrom).toBe('Test Co <alerts@example.com>');
  });
});


describe('Watchdog interval', () => {
  function watchdogRequest(body: unknown): Request {
    return new Request('http://localhost/api/console/settings/watchdog', {
      method: 'PUT',
      headers: {
        origin: 'http://localhost',
        cookie: `better-auth.session_token=${adminToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  }

  afterEach(() => {
    delete process.env.OPERATOR_EMAIL;
    resetConfigCache();
  });

  it('refuses an Admin who is not the platform operator', async () => {
    const response = await watchdogPut(watchdogRequest({ intervalSec: 30 }));
    expect(response.status).toBe(403);
    expect(await harness.db.select().from(platformSetting)).toHaveLength(0);
  });

  it('lets the operator save an interval, shows it, and refuses one out of range', async () => {
    process.env.OPERATOR_EMAIL = ' Admin@Example.com ';
    resetConfigCache();

    const saved = await watchdogPut(watchdogRequest({ intervalSec: 30 }));
    expect(saved.status).toBe(200);
    // Saving also asks the Watchdog to wake, so the new interval applies at once.
    const [row] = await harness.db.select().from(platformSetting);
    expect(row?.watchdogCheckRequestedAt).not.toBeNull();

    const page = (await (await settingsGet(settingsRequest('GET'))).json()) as {
      watchdog: { intervalSec: number; editable: boolean };
    };
    expect(page.watchdog).toMatchObject({ intervalSec: 30, editable: true });

    expect((await watchdogPut(watchdogRequest({ intervalSec: 301 }))).status).toBe(400);
    expect((await watchdogPut(watchdogRequest({ intervalSec: 14 }))).status).toBe(400);
  });

  it('shows the default, read-only, to everyone else', async () => {
    const page = (await (await settingsGet(settingsRequest('GET'))).json()) as {
      watchdog: { intervalSec: number; editable: boolean };
    };
    expect(page.watchdog).toMatchObject({ intervalSec: 60, editable: false });
  });
});

describe('the Monitor acknowledgement wait setting', () => {
  function ackRequest(body: unknown, token = adminToken): Request {
    return new Request('http://localhost/api/console/settings/monitor-acknowledgement', {
      method: 'PUT',
      headers: {
        origin: 'http://localhost',
        cookie: `better-auth.session_token=${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
    });
  }

  // protects: a new Company starts at 5 minutes with bounds 1 and 60 reported to Settings
  // fails_when: the default differs or the bounds are missing
  // no_claim: reads the GET payload only; the Settings card rendering is not exercised
  it('reports the default of 5 minutes and bounds 1 to 60', async () => {
    const response = await settingsGet(settingsRequest('GET'));
    const body = (await response.json()) as {
      monitorAcknowledgement: { timeoutMin: number; minMinutes: number; maxMinutes: number };
    };
    expect(body.monitorAcknowledgement).toEqual({ timeoutMin: 5, minMinutes: 1, maxMinutes: 60 });
  });

  // protects: 1 and 60 save; a second Company and an already-armed deadline are unchanged
  // fails_when: a save touches another Company, moves an armed deadline, or is not persisted
  // no_claim: the worker reading the Company value when a receipt arrives is covered by monitor-alert.test.ts
  it('saves 1 and 60, and leaves a second Company and an armed deadline unchanged', async () => {
    const [other] = await harness.db
      .insert(company)
      .values({ name: 'Other Co', timeZone: 'America/Edmonton', smsNumber: '+14035550188' })
      .returning();
    const [active] = await harness.db
      .insert(journey)
      .values({
        companyId: fixture.company.id,
        travellerId: fixture.traveller.id,
        monitorId: fixture.monitor.id,
        state: 'underway',
        startPoint: 'Calgary',
        destination: 'Red Deer',
        plannedDeparture: new Date(now.getTime() - 30 * 60_000),
        expectedArrival: new Date(now.getTime() + 120 * 60_000),
        handsFree: true,
        startedAt: new Date(now.getTime() - 30 * 60_000),
      })
      .returning();
    const armedDue = new Date('2026-07-15T16:05:00.000Z');
    const [alert] = await harness.db
      .insert(monitorAlert)
      .values({
        companyId: fixture.company.id,
        journeyId: active!.id,
        purpose: 'monitor_alert_extension_denied',
        originKey: 'monitor_alert_extension_denied:settings',
        subjectId: active!.id,
        arrivalRound: null,
        ackDueAt: armedDue,
      })
      .returning();

    for (const timeoutMin of [1, 60]) {
      const response = await monitorAckPut(ackRequest({ timeoutMin }));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ timeoutMin });
      const [row] = await harness.db.select().from(company).where(eq(company.id, fixture.company.id));
      expect(row?.monitorAckTimeoutMin).toBe(timeoutMin);
    }

    const [otherRow] = await harness.db.select().from(company).where(eq(company.id, other!.id));
    expect(otherRow?.monitorAckTimeoutMin).toBe(5);
    const [armed] = await harness.db
      .select()
      .from(monitorAlert)
      .where(eq(monitorAlert.id, alert!.id));
    expect(armed?.ackDueAt).toEqual(armedDue);
  });

  // protects: 0, 61, fractions and non-numbers are rejected and the Company value stays put
  // fails_when: a bad value saves or crashes the route
  // no_claim: only checks the HTTP status; zod's message text is not asserted
  it('rejects 0, 61, fractions and non-numbers', async () => {
    for (const timeoutMin of [0, 61, 5.5, '5', null, undefined]) {
      const response = await monitorAckPut(ackRequest({ timeoutMin }));
      expect(response.status).toBe(400);
    }
    const [row] = await harness.db.select().from(company).where(eq(company.id, fixture.company.id));
    expect(row?.monitorAckTimeoutMin).toBe(5);
  });

  // protects: a Monitor cannot change the acknowledgement wait; only an Admin can
  // fails_when: a Monitor session saves the value
  // no_claim: the Admin path is the save test above
  it('refuses a non-Admin with 403', async () => {
    const token = await monitorSession();
    const response = await monitorAckPut(ackRequest({ timeoutMin: 10 }, token));
    expect(response.status).toBe(403);
    const [row] = await harness.db.select().from(company).where(eq(company.id, fixture.company.id));
    expect(row?.monitorAckTimeoutMin).toBe(5);
  });
});
