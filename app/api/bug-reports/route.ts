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
  db: Database,
  token: string | undefined,
  now: Date,
): Promise<string | null> {
  const session = token ? await findSession(db, token) : undefined;
  return session && session.expiresAt.getTime() > now.getTime() ? session.userId : null;
}

function clientIp(request: Request): string {
  const cf = request.headers.get('cf-connecting-ip');
  if (cf) return cf.trim();
  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) {
    const parts = forwarded.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
    return parts[parts.length - 1] ?? 'unknown';
  }
  return request.headers.get('x-real-ip')?.trim() ?? 'unknown';
}

export async function POST(request: Request): Promise<Response> {
  const { config, db, clock, log } = webContext();
  const now = clock.now();
  const ip = clientIp(request);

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
  if (recentCount >= BUG_REPORT_RATE_LIMIT_MAX) {
    return Response.json(
      { error: `at most ${String(BUG_REPORT_RATE_LIMIT_MAX)} reports per ${String(BUG_REPORT_RATE_WINDOW_MIN)} minutes` },
      { status: 429 },
    );
  }

  const userAgent = request.headers.get('user-agent');
  const reporterUserId = await sessionUserId(
    db,
    sessionTokenFromCookieHeader(request.headers.get('cookie')),
    now,
  );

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

  return noStoreJson({ id: report.id }, 201);
}
