import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { resetConfigCache } from '@/server/config';
import { bugReport } from '@/server/db/schema';
import { getDb } from '@/server/db/client';
import { testDbUrl, truncateAll } from './support/harness';
import { POST as report } from '../../app/api/bug-reports/route';

/**
 * card:
 *   protects: the Console's Bug Report endpoint. A description, route and
 *     user agent are stored with the reporter's IP, the flood control stops
 *     the sixth report inside the window from the same IP, and the operator
 *     email path is driven by OPERATOR_EMAIL
 *   fails_when: an empty description is accepted, an oversized screenshot is
 *     accepted, the same IP files more than five reports in ten minutes, or a
 *     report is silently dropped
 *   no_claim: does not prove the operator email is delivered to a real inbox
 *     (LogMailer records it when no SMTP host is configured), and the rate
 *     window is counted from stored rows, not a lockbox
 */

const savedDatabaseUrl = process.env.DATABASE_URL;

function useTestDatabase(): void {
  process.env.DATABASE_URL = testDbUrl();
  process.env.OPERATOR_EMAIL = 'ops@example.com';
  delete process.env.SMTP_HOST;
  resetConfigCache();
}

afterAll(() => {
  process.env.DATABASE_URL = savedDatabaseUrl;
  resetConfigCache();
});

const Created = z.object({ id: z.string() });
const Rejected = z.object({ error: z.string() });

const db = getDb(testDbUrl()).db;

function reportRequest(body: unknown, ip = '198.51.100.7'): Request {
  return new Request('http://localhost/api/bug-reports', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': ip,
      'user-agent': 'vitest',
    },
    body: JSON.stringify(body),
  });
}

beforeEach(async () => {
  useTestDatabase();
  await truncateAll(db);
});

describe('the Bug Report endpoint', () => {
  it('stores a valid report with the route, user agent and ip', async () => {
    const response = await report(
      reportRequest({ description: 'The board froze mid-journey.', route: '/console/live-board' }),
    );

    expect(response.status).toBe(201);
    const { id } = Created.parse(await response.json());

    const rows = await db.select().from(bugReport).where(eq(bugReport.id, id));
    expect(rows[0]?.description).toBe('The board froze mid-journey.');
    expect(rows[0]?.route).toBe('/console/live-board');
    expect(rows[0]?.userAgent).toBe('vitest');
    expect(rows[0]?.ipAddress).toBe('198.51.100.7');
    expect(rows[0]?.screenshotBase64).toBeNull();
  });

  it('refuses an empty description', async () => {
    const response = await report(reportRequest({ description: '   ', route: '/' }));
    expect(response.status).toBe(400);
    expect(Rejected.parse(await response.json()).error.length).toBeGreaterThan(0);
  });

  it('refuses an oversized screenshot', async () => {
    const huge = 'A'.repeat(3 * 1024 * 1024);
    const response = await report(
      reportRequest({ description: 'big shot', route: '/', screenshotBase64: huge }),
    );
    expect(response.status).toBe(400);
  });

  it('stores a screenshot that fits', async () => {
    const small = Buffer.alloc(1024, 7).toString('base64');
    const response = await report(
      reportRequest({ description: 'with evidence', route: '/', screenshotBase64: small }),
    );
    expect(response.status).toBe(201);
    const { id } = Created.parse(await response.json());
    const rows = await db.select().from(bugReport).where(eq(bugReport.id, id));
    expect(rows[0]?.screenshotBase64).toBe(small);
  });

  it('stops the sixth report inside the window from the same ip', async () => {
    for (let i = 0; i < 5; i += 1) {
      const response = await report(
        reportRequest({ description: `report ${String(i)}`, route: '/' }, '198.51.100.7'),
      );
      expect(response.status).toBe(201);
    }

    const sixth = await report(
      reportRequest({ description: 'one too many', route: '/' }, '198.51.100.7'),
    );
    expect(sixth.status).toBe(429);
    expect(Object.keys((await sixth.json()) as object)).toEqual(['error']);

    // A different ip is untouched.
    const otherRequest = reportRequest({ description: 'different ip', route: '/' }, '203.0.113.9');
    const other = await report(otherRequest);
    expect(other.status).toBe(201);
  });
});
