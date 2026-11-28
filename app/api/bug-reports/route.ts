import { timingSafeEqual } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { z } from 'zod';

import {
  BUG_REPORT_RATE_LIMIT_MAX,
  BUG_REPORT_RATE_WINDOW_MIN,
  BUG_REPORT_SCREENSHOT_MAX_BYTES,
} from '@/server/config';
import type { Database } from '@/server/db/client';
import { countRecentByIp, createBugReport } from '@/server/db/repo/bug-report';
import { findSession, sessionTokenFromCookieHeader } from '@/server/console/access';
import { createMailer } from '@/server/mail/create-mailer';
import { webContext } from '@/server/web-context';
import { noStoreJson } from '@/server/web-response';

/**
 * Stores a screenshot, route and user agent, at most five per trusted proxy IP
 * per ten minutes. In production the proxy must overwrite `X-Real-IP` and
 * inject `X-Waycheck-Proxy-Secret`; requests without the configured proxy
 * secret are rejected, so client-supplied forwarding headers cannot choose the
 * bucket. Unproxied development requests share the `unknown` bucket. The
 * report is stored first — that row is the record invariant 1 needs — and
 * then emailed to the operator, whose address is `OPERATOR_EMAIL` until Better
 * Auth Admins get an email identity. Anyone may file one, signed in or not:
 * the reporter is attached when the session says so.
 */

export const dynamic = 'force-dynamic';

const BugReportBody = z.object({
  description: z.string().trim().min(1).max(2000),
  route: z.string().min(1).max(500),
  /** A base64 image the client already capped; decoded size is re-checked here. */
  screenshotBase64: z
    .string()
    .max(Math.ceil((BUG_REPORT_SCREENSHOT_MAX_BYTES * 4) / 3))
    .optional(),
});

/** The reporter, when a live session rides along with the report. */
async function sessionUserId(
  db: Database,
  token: string | undefined,
  now: Date,
): Promise<string | null> {
  const session = token ? await findSession(db, token) : undefined;
  return session && session.expiresAt.getTime() > now.getTime() ? session.userId : null;
}


export async function POST(request: Request): Promise<Response> {
  const { config, db, clock, log } = webContext();
  const ip = config.bugReportProxySecret
    ? request.headers.get('x-real-ip')?.trim()
    : 'unknown';
  if (config.bugReportProxySecret) {
    const expectedSecret = Buffer.from(config.bugReportProxySecret);
    const providedSecret = Buffer.from(request.headers.get('x-waycheck-proxy-secret') ?? '');
    if (
      expectedSecret.length !== providedSecret.length ||
      !timingSafeEqual(expectedSecret, providedSecret)
    ) {
      return Response.json({ error: 'untrusted proxy' }, { status: 403 });
    }
  }

  if (!ip) {
    return Response.json({ error: 'trusted proxy did not provide a client address' }, { status: 503 });
  }

  let body: z.infer<typeof BugReportBody>;
  try {
    body = BugReportBody.parse(await request.json());
  } catch (error: unknown) {
    return Response.json(
      { error: error instanceof Error ? error.message : 'invalid bug report' },
      { status: 400 },
    );
  }

  let screenshotBase64: string | null = null;
  if (body.screenshotBase64) {
    const decodedBytes = Buffer.from(body.screenshotBase64, 'base64').length;
    if (decodedBytes > BUG_REPORT_SCREENSHOT_MAX_BYTES) {
      return Response.json(
        { error: `the screenshot is larger than ${String(BUG_REPORT_SCREENSHOT_MAX_BYTES)} bytes` },
        { status: 400 },
      );
    }
    screenshotBase64 = body.screenshotBase64;
  }

  const now = clock.now();
  const userAgent = request.headers.get('user-agent');
  const reporterUserId = await sessionUserId(
    db,
    sessionTokenFromCookieHeader(request.headers.get('cookie')),
    now,
  );

  const report = await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${ip}, 0))`);
    const recentCount = await countRecentByIp(tx, ip, now, BUG_REPORT_RATE_WINDOW_MIN);
    if (recentCount >= BUG_REPORT_RATE_LIMIT_MAX) return undefined;
    return createBugReport(
      tx,
      {
        description: body.description,
        route: body.route,
        userAgent,
        screenshotBase64,
        reporterUserId,
        ipAddress: ip,
      },
      now,
    );
  });

  if (!report) {
    return Response.json(
      { error: `at most ${String(BUG_REPORT_RATE_LIMIT_MAX)} reports per ${String(BUG_REPORT_RATE_WINDOW_MIN)} minutes` },
      { status: 429 },
    );
  }

  // Notify the operator. The row above is the record: if the email or the
  // address is missing, the report is not lost (invariant 1).
  const mailer = createMailer(config, log);
  if (config.operatorEmail) {
    try {
      await mailer.send({
        to: config.operatorEmail,
        subject: 'Waycheck bug report',
        text:
          `A bug report was filed from ${body.route}.\n\n` +
          `${body.description}\n\n` +
          `Reported by: ${reporterUserId ?? 'an anonymous visitor'} (ip ${ip})\n` +
          `User agent: ${userAgent ?? 'unknown'}\n` +
          `Screenshot: ${screenshotBase64 ? 'attached to the report record' : 'none'}\n` +
          `Report id: ${report.id}`,
      });
    } catch (error: unknown) {
      log.error('the bug report email failed to send', { reportId: report.id, error });
    }
  } else {
    log.error('the bug report was not emailed: OPERATOR_EMAIL is not set', {
      reportId: report.id,
    });
  }

  return noStoreJson({ id: report.id }, 201);
}
