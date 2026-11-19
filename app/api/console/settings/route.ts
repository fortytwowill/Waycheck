import { z } from 'zod';

import { systemClock } from '@/server/clock';
import {
  WATCHDOG_INTERVAL_DEFAULT_SEC,
  WATCHDOG_INTERVAL_MAX_SEC,
  WATCHDOG_INTERVAL_MIN_SEC,
} from '@/server/config';
import { isPlatformOperator } from '@/server/console/access';
import { emailSummary, sentrySummary, sourcesSummary } from '@/server/console/settings-summary';
import { ADMIN_ONLY, consoleGate, readJson } from '@/server/console/api';
import { E164 } from '@/server/domain/phone';
import { noStoreJson } from '@/server/web-response';
import { sealCredential } from '@/server/crypto/credentials';
import { webContext } from '@/server/web-context';
import { findCredential, upsertCredential } from '@/server/db/repo/credential';
import { readWatchdogIntervalSec } from '@/server/db/repo/platform-setting';
import { findList } from '@/server/db/repo/person';

/**
 * Admin-only Company configuration (`docs/adr/0001` + `SPEC.md` Company
 * configuration): the Twilio credential is sealed at rest with
 * `WAYCHECK_CREDENTIALS_KEY` and never rendered back after saving. The contact
 * lists have their own route. Monitors are refused — configuration is
 * an Admin-only surface.
 */

export const dynamic = 'force-dynamic';

const CredentialsBody = z.object({
  twilioAccountSid: z.string().regex(/^AC[0-9a-zA-Z]{32}$/, 'must be a Twilio Account SID (AC…)'),
  twilioAuthToken: z.string().min(16).max(64),
  twilioFromNumber: z.string().regex(E164, 'must be E.164 (+15551234567)'),
});

export async function GET(request: Request): Promise<Response> {
  const { config, db } = webContext();
  const access = await consoleGate(request, db, systemClock.now(), ADMIN_ONLY);
  if (access instanceof Response) return access;

  const credential = await findCredential(db, access.companyId);

  return noStoreJson({
    credentials:
      credential?.twilioAccountSid && credential.twilioAuthTokenEncrypted && credential.twilioFromNumber
        ? {
            configured: true,
            twilioAccountSid: credential.twilioAccountSid,
            twilioFromNumber: credential.twilioFromNumber,
            updatedAt: credential.updatedAt,
          }
        : { configured: false },
    watchdog: {
      intervalSec: (await readWatchdogIntervalSec(db)) ?? WATCHDOG_INTERVAL_DEFAULT_SEC,
      minSec: WATCHDOG_INTERVAL_MIN_SEC,
      maxSec: WATCHDOG_INTERVAL_MAX_SEC,
      editable: await isPlatformOperator(db, access.userId, config.operatorEmail),
    },
    sources: sourcesSummary(credential),
    email: emailSummary(credential),
    sentry: sentrySummary(credential),
    monitorList: await findList(db, access.companyId, 'monitor'),
    approverList: await findList(db, access.companyId, 'approver'),
  });
}

export async function PUT(request: Request): Promise<Response> {
  const { config, db } = webContext();
  const access = await consoleGate(request, db, systemClock.now(), ADMIN_ONLY);
  if (access instanceof Response) return access;

  const body = await readJson(request, CredentialsBody);
  if (body instanceof Response) return body;

  await upsertCredential(
    db,
    access.companyId,
    {
      twilioAccountSid: body.twilioAccountSid,
      // Sealed before it touches a row; the plaintext never persists.
      twilioAuthTokenEncrypted: sealCredential(config, body.twilioAuthToken),
      twilioFromNumber: body.twilioFromNumber,
      updatedBy: access.userId,
    },
    systemClock.now(),
  );

  return noStoreJson({
    configured: true,
    twilioAccountSid: body.twilioAccountSid,
    twilioFromNumber: body.twilioFromNumber,
  }, 200);
}
