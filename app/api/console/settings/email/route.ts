import { z } from 'zod';

import { systemClock } from '@/server/clock';
import { emailSummary } from '@/server/console/settings-summary';
import { ADMIN_ONLY, consoleGate, readJson } from '@/server/console/api';
import { noStoreJson } from '@/server/web-response';
import { sealCredential } from '@/server/crypto/credentials';
import { webContext } from '@/server/web-context';
import { findCredential, upsertCredentialFields } from '@/server/db/repo/credential';
import { isUsableFromAddress } from '@/server/domain/email-address';

/**
 * The Company's own Resend key and From address (`docs/adr/0010`), for mail
 * sent on its behalf. The key is sealed and never returned.
 */

export const dynamic = 'force-dynamic';

const EmailBody = z.object({
  resendApiKey: z
    .string()
    .trim()
    .startsWith('re_', 'A Resend API key starts with re_')
    .min(20)
    .max(200)
    .optional(),
  from: z
    .string()
    .trim()
    .max(200)
    .refine(isUsableFromAddress, 'Must be an email address, optionally as "Name <address@domain>".')
    .optional(),
});

export async function PUT(request: Request): Promise<Response> {
  const { config, db } = webContext();
  const access = await consoleGate(request, db, systemClock.now(), ADMIN_ONLY);
  if (access instanceof Response) return access;
  const body = await readJson(request, EmailBody);
  if (body instanceof Response) return body;

  const saved = await findCredential(db, access.companyId);
  const hasKey = Boolean(saved?.resendApiKeyEncrypted);
  const hasFrom = Boolean(saved?.resendFrom);
  if ((!hasKey && !body.resendApiKey) || (!hasFrom && !body.from)) {
    return noStoreJson({ error: 'Enter both the Resend key and the From address.' }, 400);
  }

  await upsertCredentialFields(
    db,
    access.companyId,
    {
      ...(body.resendApiKey
        ? { resendApiKeyEncrypted: sealCredential(config, body.resendApiKey) }
        : {}),
      ...(body.from ? { resendFrom: body.from } : {}),
      updatedBy: access.userId,
    },
    systemClock.now(),
  );
  return noStoreJson(emailSummary(await findCredential(db, access.companyId)));
}
