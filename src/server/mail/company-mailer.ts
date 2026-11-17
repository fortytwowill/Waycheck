import { RESEND_SMTP_HOST, RESEND_SMTP_PORT, RESEND_SMTP_USER } from '../config';
import { openCredential } from '../crypto/credentials';
import { findCredential } from '../db/repo/credential';
import type { Deps } from '../deps';
import type { Logger } from '../log';
import type { Mailer } from './mailer';
import { SmtpMailer } from './smtp-mailer';

/**
 * A mailer on a Company's own Resend key (`docs/adr/0010`). For mail sent on
 * that Company's behalf only: Undelivered Alerts and sign-in links use the
 * operator's transport from `create-mailer.ts`.
 */
export function createCompanyMailer(
  input: { readonly apiKey: string; readonly from: string },
  log: Logger,
): Mailer {
  return new SmtpMailer({
    host: RESEND_SMTP_HOST,
    port: RESEND_SMTP_PORT,
    secure: true,
    user: RESEND_SMTP_USER,
    password: input.apiKey,
    from: input.from,
    log,
  });
}

/**
 * The transport for mail sent on a Company's behalf: its own Resend key when
 * one is saved, the operator's transport otherwise.
 */
export async function resolveCompanyMailer(
  deps: Pick<Deps, 'db' | 'config' | 'log' | 'mailer'>,
  companyId: string,
): Promise<Mailer> {
  const credential = await findCredential(deps.db, companyId);
  if (credential?.resendApiKeyEncrypted && credential.resendFrom) {
    return createCompanyMailer(
      { apiKey: openCredential(deps.config, credential.resendApiKeyEncrypted), from: credential.resendFrom },
      deps.log,
    );
  }
  return deps.mailer;
}
