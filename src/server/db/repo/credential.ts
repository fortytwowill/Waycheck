import { desc, eq, isNotNull } from 'drizzle-orm';

import type { Executor } from '../client';
import { companyCredential, type CompanyCredential } from '../schema';

/** Queries against `company_credential`. No business rules. */

export interface UpsertCredentialValues {
  readonly twilioAccountSid: string;
  readonly twilioAuthTokenEncrypted: string;
  readonly twilioFromNumber: string;
  readonly updatedBy: string;
}

export async function findCredential(
  exec: Executor,
  companyId: string,
): Promise<CompanyCredential | undefined> {
  const rows = await exec
    .select()
    .from(companyCredential)
    .where(eq(companyCredential.companyId, companyId))
    .limit(1);
  return rows[0];
}

export async function upsertCredential(
  exec: Executor,
  companyId: string,
  values: UpsertCredentialValues,
  now: Date,
): Promise<void> {
  await exec
    .insert(companyCredential)
    .values({ companyId, ...values, updatedAt: now })
    .onConflictDoUpdate({
      target: companyCredential.companyId,
      set: { ...values, updatedAt: now },
    });
}

export interface CredentialFields {
  readonly googleMapsKeyEncrypted?: string;
  readonly roadAlbertaKeyEncrypted?: string;
  readonly roadSaskatchewanKeyEncrypted?: string;
  readonly roadManitobaKeyEncrypted?: string;
  readonly roadBcEnabled?: boolean;
  readonly resendApiKeyEncrypted?: string;
  readonly resendFrom?: string;
  readonly sentryDsnEncrypted?: string;
}

/** The most recently saved Sentry DSN, still sealed. Startup uses it to report
 * errors to that Company's own Sentry project; undefined when none did.
 * Ordered by updatedAt so the result is deterministic with several Companies. */
export async function findFirstSentryDsnEncrypted(exec: Executor): Promise<string | undefined> {
  const rows = await exec
    .select({ dsn: companyCredential.sentryDsnEncrypted })
    .from(companyCredential)
    .where(isNotNull(companyCredential.sentryDsnEncrypted))
    .orderBy(desc(companyCredential.updatedAt))
    .limit(1);
  return rows[0]?.dsn ?? undefined;
}

/** Insert-or-update of only the fields given, leaving every other column as it was. */
export async function upsertCredentialFields(
  exec: Executor,
  companyId: string,
  fields: CredentialFields & { readonly updatedBy: string },
  now: Date,
): Promise<void> {
  await exec
    .insert(companyCredential)
    .values({ companyId, ...fields, updatedAt: now })
    .onConflictDoUpdate({
      target: companyCredential.companyId,
      set: { ...fields, updatedAt: now },
    });
}
