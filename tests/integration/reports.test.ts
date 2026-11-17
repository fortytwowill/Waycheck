import { eq } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetConfigCache } from '@/server/config';
import { insertArrivalExtension } from '@/server/db/repo/arrival-extension';
import {
  authMember,
  authOrganization,
  authSession,
  authUser,
  company,
  journey,
  messageLog,
  person,
  type Journey,
} from '@/server/db/schema';

import { GET as detailRoute } from '../../app/api/console/journeys/[journeyId]/route';
import { GET as reportsRoute } from '../../app/api/console/reports/route';
import { GET as workbookRoute } from '../../app/api/console/reports/workbook/route';
import { createHarness, seedFixture, testDbUrl, truncateAll, type Harness } from './support/harness';

/**
 * card:
 *   protects: the Reports screen's data, its workbook and the Journey timeline.
 *     Only finished Journeys of the caller's own Company appear; the period
 *     cuts at the Company's local midnight; totals agree with the rows; the
 *     workbook is a real .xlsx; a timeline shows the Traveller's own replies
 *   fails_when: a live or foreign Journey leaks into a Report, a Journey
 *     declared at 23:30 local lands on the wrong day, a total disagrees with
 *     its rows, the workbook is not a zip with the right headers, or a Journey
 *     of another Company reveals itself on the timeline
 *   no_claim: does not read the workbook's cells back (report-workbook.test.ts
 *     covers the cells) and does not prove the screen renders
 */

let harness: Harness;
const savedDatabaseUrl = process.env.DATABASE_URL;

afterAll(() => {
  vi.useRealTimers();
  process.env.DATABASE_URL = savedDatabaseUrl;
  resetConfigCache();
});

let fixture: Awaited<ReturnType<typeof seedFixture>>;
/** 12:00 in America/Edmonton. */
const now = new Date('2026-07-15T18:00:00.000Z');
const at = (iso: string): Date => new Date(iso);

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
  await harness.db.insert(authUser).values({
    id: 'user-token-monitor',
    name: 'Morgan Monitor',
    email: 'token-monitor@example.com',
    emailVerified: true,
    createdAt: now,
    updatedAt: now,
  });
  await harness.db.insert(authMember).values({
    id: 'member-1',
    organizationId: fixture.company.id,
    userId: 'user-token-monitor',
    role: 'monitor',
    createdAt: now,
  });
  await harness.db.insert(authSession).values({
    id: 'session-1',
    token: 'token-monitor',
    expiresAt: new Date(Date.now() + 60 * 60_000),
    createdAt: now,
    updatedAt: now,
    userId: 'user-token-monitor',
  });
});

async function finished(
  declaredAt: Date,
  overrides: Partial<typeof journey.$inferInsert> = {},
  companyId = fixture.company.id,
  travellerId = fixture.traveller.id,
): Promise<Journey> {
  const [row] = await harness.db
    .insert(journey)
    .values({
      companyId,
      travellerId,
      monitorId: fixture.monitor.id,
      state: 'arrived',
      startPoint: 'Calgary',
      destination: 'Red Deer',
      plannedDeparture: declaredAt,
      expectedArrival: new Date(declaredAt.getTime() + 3 * 3_600_000),
      handsFree: true,
      startedAt: declaredAt,
      arrivedAt: new Date(declaredAt.getTime() + 3 * 3_600_000),
      closeReason: 'arrived',
      lastInboundAt: declaredAt,
      createdAt: declaredAt,
      updatedAt: declaredAt,
      ...overrides,
    })
    .returning();
  return row!;
}

const get = (route: typeof reportsRoute, query = '', token: string | null = 'token-monitor') =>
  route(
    new Request(`http://localhost/api/console/reports${query}`, {
      headers: token ? { cookie: `better-auth.session_token=${token}` } : {},
    }),
  );

type ReportBody = {
  zone: string;
  bounds: { earliest: string | null; latest: string | null };
  totals: { journeys: number; arrived: number; monitorClosed: number };
  rows: { journeyId: string; outcome: string }[];
  totalRows: number;
};

describe('GET /api/console/reports', () => {
  // protects: only the caller's finished Journeys are in the Report, with totals and bounds that agree with the rows
  // fails_when: an underway or foreign Journey shows, or Closed by Monitor is counted as Arrived
  // no_claim: does not cover the period filter (next test)
  it('lists finished Journeys of the caller Company and counts them', async () => {
    const arrived = await finished(at('2026-07-14T16:00:00.000Z'));
    await harness.db
      .update(journey)
      .set({ closeReason: 'monitor_closed', closedByUserId: 'user-token-monitor', closeNote: 'Called' })
      .where(eq(journey.id, arrived.id));
    const [stranger] = await harness.db
      .insert(person)
      .values({ companyId: fixture.company.id, name: 'Second Traveller', phone: '+14035550111', role: 'traveller', consent: 'granted' })
      .returning();
    // The second Traveller finishes one Journey; the first Traveller's live Journey is added below.
    await finished(at('2026-07-13T16:00:00.000Z'), {}, fixture.company.id, stranger!.id);
    // A live Journey of the same Company must not appear in the Report.
    const live = await finished(at('2026-07-12T16:00:00.000Z'), { state: 'underway', arrivedAt: null, closeReason: null });
    expect(live.state).toBe('underway')

    const [other] = await harness.db
      .insert(company)
      .values({ name: 'Other Co', timeZone: 'America/Edmonton', smsNumber: '+14035550900' })
      .returning();
    const [theirTraveller] = await harness.db
      .insert(person)
      .values({ companyId: other!.id, name: 'Other', phone: '+14035550901', role: 'traveller', consent: 'granted' })
      .returning();
    await finished(at('2026-07-14T16:00:00.000Z'), {}, other!.id, theirTraveller!.id);

    const response = await get(reportsRoute);
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = (await response.json()) as ReportBody;
    expect(body.totalRows).toBe(2);
    expect(body.rows).toHaveLength(2);
    expect(body.totals).toMatchObject({ journeys: 2, arrived: 1, monitorClosed: 1 });
    expect(body.bounds).toEqual({ earliest: '2026-07-13', latest: '2026-07-14' });
    expect(body.rows.map((r) => r.outcome).sort()).toEqual(['arrived', 'monitor_closed']);
  });

  // protects: the period cuts at the Company's local midnight, both ends inclusive of their whole day
  // fails_when: 23:30 local on the 14th falls on the 15th, or 00:30 local on the 15th falls on the 14th
  // no_claim: does not cover the fall-back day
  it('cuts the period at local midnight', async () => {
    const lateOn14 = await finished(at('2026-07-15T05:30:00.000Z')); // 23:30 MDT on the 14th
    const earlyOn15 = await finished(at('2026-07-15T06:30:00.000Z'), {}, fixture.company.id, (await harness.db.insert(person).values({ companyId: fixture.company.id, name: 'Second', phone: '+14035550112', role: 'traveller', consent: 'granted' }).returning())[0]!.id); // 00:30 MDT on the 15th

    const on14 = (await (await get(reportsRoute, '?from=2026-07-14&to=2026-07-14')).json()) as ReportBody;
    expect(on14.rows.map((r) => r.journeyId)).toEqual([lateOn14.id]);
    const on15 = (await (await get(reportsRoute, '?from=2026-07-15&to=2026-07-15')).json()) as ReportBody;
    expect(on15.rows.map((r) => r.journeyId)).toEqual([earlyOn15.id]);
    const empty = (await (await get(reportsRoute, '?from=2026-01-01&to=2026-01-01')).json()) as ReportBody;
    expect(empty.rows).toEqual([]);
    expect(empty.totals.journeys).toBe(0);
  });

  // protects: the same gate as the Live Board, and a clear 400 for a bad period
  // fails_when: no session reads a Report, or a reversed period quietly returns everything
  // no_claim: does not cover the 403 role set
  it('refuses no session and a bad period', async () => {
    expect((await get(reportsRoute, '', null)).status).toBe(401);
    expect((await get(reportsRoute, '?from=2026-08-01&to=2026-07-01')).status).toBe(400);
    expect((await get(reportsRoute, '?from=yesterday')).status).toBe(400);
  });
});

describe('GET /api/console/reports/workbook', () => {
  // protects: the download is a real .xlsx with the right headers and every sheet in it
  // fails_when: the content type or filename is wrong, the body is not a zip, or a sheet is missing
  // no_claim: does not open the file in Excel
  it('answers an xlsx attachment named for the period', async () => {
    await finished(at('2026-07-14T16:00:00.000Z'));

    const response = await get(workbookRoute as typeof reportsRoute, '');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    expect(response.headers.get('content-disposition')).toBe(
      'attachment; filename="waycheck-report-all_all.xlsx"',
    );
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect(String.fromCharCode(bytes[0]!, bytes[1]!)).toBe('PK');
    const text = Buffer.from(bytes).toString('latin1');
    expect(text).toContain('xl/workbook.xml');

    const named = await get(workbookRoute as typeof reportsRoute, '?from=2026-07-01&to=2026-07-31');
    expect(named.headers.get('content-disposition')).toContain('waycheck-report-2026-07-01_2026-07-31.xlsx');
    expect((await get(workbookRoute as typeof reportsRoute, '', null)).status).toBe(401);
  });
});

describe('GET /api/console/journeys/:id', () => {
  const call = (id: string, token: string | null = 'token-monitor') =>
    detailRoute(
      new Request(`http://localhost/api/console/journeys/${id}`, {
        headers: token ? { cookie: `better-auth.session_token=${token}` } : {},
      }),
      { params: Promise.resolve({ journeyId: id }) },
    );

  // protects: the timeline carries the Traveller's own replies, the extension with its reason, and the close
  // fails_when: an inbound text is missing from the timeline, or the entries are out of order
  // no_claim: does not cover every kind of entry (journey-timeline.test.ts)
  it('returns the story, including a linked inbound reply', async () => {
    const row = await finished(at('2026-07-14T16:00:00.000Z'), {
      closeReason: 'monitor_closed',
      closedByUserId: 'user-token-monitor',
      closeNote: 'Called, arrived safe',
      extensionCount: 1,
      arrivalExtendedTo: at('2026-07-14T22:00:00.000Z'),
    });
    await insertArrivalExtension(
      harness.db,
      {
        journeyId: row.id,
        seq: 1,
        requestedByUserId: 'user-token-monitor',
        previousArrival: at('2026-07-14T19:00:00.000Z'),
        newArrival: at('2026-07-14T22:00:00.000Z'),
        reason: 'Traffic at Airdrie',
        riskScoreBefore: 2,
        riskScoreAfter: 3,
      },
      at('2026-07-14T18:30:00.000Z'),
    );
    await harness.db.insert(messageLog).values({
      companyId: fixture.company.id,
      personId: fixture.traveller.id,
      journeyId: row.id,
      direction: 'inbound',
      purpose: 'inbound_text',
      body: 'OK',
      status: 'received',
      providerSid: 'SM-test-1',
      createdAt: at('2026-07-14T17:05:00.000Z'),
      updatedAt: at('2026-07-14T17:05:00.000Z'),
    });

    const response = await call(row.id);
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      outcome: string;
      closeNote: string;
      timeline: { title: string; detail: string | null; at: string }[];
    };
    expect(body.outcome).toBe('monitor_closed');
    expect(body.closeNote).toBe('Called, arrived safe');
    const titles = body.timeline.map((e) => e.title);
    expect(titles).toContain('Text from Taylor Traveller (Traveller): Reply');
    expect(titles).toContain('Arrival Extension by Morgan Monitor');
    expect(titles.at(-1)).toBe('Closed by Morgan Monitor');
    const times = body.timeline.map((e) => e.at);
    expect([...times].sort()).toEqual(times);
  });

  // protects: another Company's Journey, a bad id and no session are refused alike
  // fails_when: a foreign Journey is served, or reveals itself with a different answer from a missing one
  // no_claim: does not cover the 403 role set
  it('answers 404 for a foreign or missing Journey and 401 with no session', async () => {
    const [other] = await harness.db
      .insert(company)
      .values({ name: 'Other Co', timeZone: 'America/Edmonton', smsNumber: '+14035550900' })
      .returning();
    const [theirTraveller] = await harness.db
      .insert(person)
      .values({ companyId: other!.id, name: 'Other', phone: '+14035550901', role: 'traveller', consent: 'granted' })
      .returning();
    const theirs = await finished(at('2026-07-14T16:00:00.000Z'), {}, other!.id, theirTraveller!.id);

    const foreign = await call(theirs.id);
    const missing = await call('00000000-0000-4000-8000-000000000000');
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toEqual(await missing.json());
    expect((await call('not-a-uuid')).status).toBe(404);
    expect((await call(theirs.id, null)).status).toBe(401);
  });
});
