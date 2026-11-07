import { eq } from 'drizzle-orm';
import { z } from 'zod';

import { systemClock } from '@/server/clock';
import {
  BUG_REPORT_RATE_LIMIT_MAX,
  BUG_REPORT_RATE_WINDOW_MIN,
  BUG_REPORT_SCREENSHOT_MAX_BYTES,
  getConfig,
} from '@/server/config';
import { getDb } from '@/server/db/client';
import { countRecentByIp, createBugReport } from '@/server/db/repo/bug-report';
import { authSession } from '@/server/db/schema';
import { createMailer } from '@/server/mail/create-mailer';
import { createLogger } from '@/server/log';

/**
 * The Bug Report endpoint (`SPEC.md` UI): a description, an optional
 * screenshot, the route and the user agent, at most five per IP per ten
 * minutes. The report is stored first — that row is the record invariant 1
 * needs — and then emailed to the operator, whose address is `OPERATOR_EMAIL`
 * until Better Auth Admins get an email identity. Anyone may file one, signed
 * in or not: the reporter is attached when the session says so.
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
  db: ReturnType<typeof getDb>['db'],
  token: string | undefined,
  now: Date,
): Promise<string | null> {
  if (!token) return null;
  try {
    const rows = await db
      .select({ userId: authSession.userId, expiresAt: authSession.expiresAt })
      .from(authSession)
      .where(eq(authSession.token, token))
      .limit(1);
    const session = rows[0];
    if (!session) return null;
    if (session.expiresAt.getTime() <= now.getTime()) return null;
    return session.userId;
  } catch {
    return null;
  }
}

function clientIp(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0]?.trim() ?? 'unknown';
  return request.headers.get('x-real-ip') ?? 'unknown';
}

function sessionTokenFromCookie(request: Request): string | undefined {
  const header = request.headers.get('cookie');
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === 'better-auth.session_token') {
      try {
        return decodeURIComponent(rest.join('=')).split('.')[0];
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

export async function POST(request: Request): Promise<Response> {
  const config = getConfig();
  const log = createLogger(
    { level: config.logLevel, now: () => systemClock.now() },
    { process: 'bug-report' },
  );
  log.warn('DEBUG smtp config', { smtpHost: config.smtpHost, smtpPort: config.smtpPort });
  const { db } = getDb(config.databaseUrl);
  const now = systemClock.now();
  const ip = clientIp(request);
  log.warn('DEBUG ip', {
    ip,
    forwarded: request.headers.get('x-forwarded-for'),
    allCookieless: JSON.stringify([...request.headers.entries()].filter(([k]) => k.startsWith('x-'))),
  });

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

  const recentCount = await countRecentByIp(db, ip, now, BUG_REPORT_RATE_WINDOW_MIN);
  log.warn('DEBUG rate check', { ip, recentCount });
  if (recentCount >= BUG_REPORT_RATE_LIMIT_MAX) {
    return Response.json(
      {
        error: `at most ${String(BUG_REPORT_RATE_LIMIT_MAX)} reports per ${String(BUG_REPORT_RATE_WINDOW_MIN)} minutes`,
        debugIp: ip,
        debugCount: recentCount,
      },
      { status: 429 },
    );
  }

  const userAgent = request.headers.get('user-agent');
  const reporterUserId = await sessionUserId(db, sessionTokenFromCookie(request), now);

  const report = await createBugReport(
    db,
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

  return Response.json(
    { id: report.id },
    { status: 201, headers: { 'Cache-Control': 'no-store' } },
  );
}
