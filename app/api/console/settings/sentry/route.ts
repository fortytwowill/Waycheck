import { z } from 'zod';

import { systemClock } from '@/server/clock';
import { sentrySummary } from '@/server/console/settings-summary';
import { ADMIN_ONLY, consoleGate, readJson } from '@/server/console/api';
import { noStoreJson } from '@/server/web-response';
import { sealCredential } from '@/server/crypto/credentials';
import { webContext } from '@/server/web-context';
import { findCredential, upsertCredentialFields } from '@/server/db/repo/credential';

/**
 * The Company's own Sentry DSN for its error reporting. Sealed at rest and
 * never returned: the GET answer only says whether one is saved.
 */

export const dynamic = 'force-dynamic';

const SentryBody = z.object({
  sentryDsn: z
    .string()
    .trim()
    .regex(/^https:\/\/[0-9a-f]{16,64}@[^\s]+\/[^\s]+$/, 'Must be a Sentry DSN like https://key@o1.ingest.sentry.io/42')
    .max(200),
});

export async function PUT(request: Request): Promise<Response> {
  const { config, db } = webContext();
  const access = await consoleGate(request, db, systemClock.now(), ADMIN_ONLY);
  if (access instanceof Response) return access;
  const body = await readJson(request, SentryBody);
  if (body instanceof Response) return body;

  await upsertCredentialFields(
    db,
    access.companyId,
    { sentryDsnEncrypted: sealCredential(config, body.sentryDsn), updatedBy: access.userId },
    systemClock.now(),
  );
  return noStoreJson(sentrySummary(await findCredential(db, access.companyId)));
}
