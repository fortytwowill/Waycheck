import { z } from 'zod';

import { systemClock } from '@/server/clock';
import {
  WATCHDOG_INTERVAL_DEFAULT_SEC,
  WATCHDOG_INTERVAL_MAX_SEC,
  WATCHDOG_INTERVAL_MIN_SEC,
} from '@/server/config';
import { isPlatformOperator } from '@/server/console/access';
import { emailSummary, sourcesSummary } from '@/server/console/settings-summary';
import { ADMIN_ONLY, consoleGate, readJson } from '@/server/console/api';
import { E164 } from '@/server/domain/phone';
import { noStoreJson } from '@/server/web-response';
import { sealCredential } from '@/server/crypto/credentials';
import { webContext } from '@/server/web-context';
import { webDeps } from '@/server/web-deps';
import { findCredential, upsertCredential } from '@/server/db/repo/credential';
import { readWatchdogIntervalSec } from '@/server/db/repo/platform-setting';
import {
  findCompanyById,
  findCompanyBySmsNumber,
  findList,
  setCompanySmsNumber,
} from '@/server/db/repo/person';

/**
 * Admin-only Company configuration (`docs/adr/0001` + `SPEC.md` Company
 * configuration): the Twilio account is sealed at rest with
 * `WAYCHECK_CREDENTIALS_KEY` and never rendered back after saving. The number
 * is the Company's one sending number, the same number texts are routed by, so
 * saving it here moves the Company's number. The contact lists have their own
 * route. Monitors are refused: configuration is an Admin-only surface.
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
  const company = await findCompanyById(db, access.companyId);

  return noStoreJson({
    credentials:
      credential?.twilioAccountSid && credential.twilioAuthTokenEncrypted && company
        ? {
            configured: true,
            twilioAccountSid: credential.twilioAccountSid,
            twilioFromNumber: company.smsNumber,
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

  const now = systemClock.now();
  // One transaction, so a number taken by another Company between the check
  // and the write cannot both win: the unique sms_number index refuses the second.
  const outcome = await db.transaction(async (tx) => {
    const holder = await findCompanyBySmsNumber(tx, body.twilioFromNumber);
    if (holder && holder.id !== access.companyId) return 'taken' as const;

    await upsertCredential(
      tx,
      access.companyId,
      {
        twilioAccountSid: body.twilioAccountSid,
        // Sealed before it touches a row; the plaintext never persists.
        twilioAuthTokenEncrypted: sealCredential(config, body.twilioAuthToken),
        updatedBy: access.userId,
      },
      now,
    );
    await setCompanySmsNumber(tx, access.companyId, body.twilioFromNumber);
    return 'saved' as const;
  });

  if (outcome === 'taken') {
    return noStoreJson({ error: 'That number already belongs to another Company.' }, 409);
  }

  // Checked now rather than at the next hour, so a corrected token clears START at once.
  const deps = await webDeps();
  await deps.enqueue('messaging.check', { companyId: access.companyId });

  return noStoreJson(
    {
      configured: true,
      twilioAccountSid: body.twilioAccountSid,
      twilioFromNumber: body.twilioFromNumber,
    },
    200,
  );
}
