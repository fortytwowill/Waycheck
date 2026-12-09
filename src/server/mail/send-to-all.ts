import type { EmailBody } from '../domain/messages';
import type { Logger } from '../log';
import type { Mailer } from './mailer';

/**
 * Emails one message to each recipient. Each address is its own delivery, so a
 * refused address is logged at error and does not stop the others. Returns how
 * many went out.
 */
export async function sendToAll(
  deps: { readonly mailer: Mailer; readonly log: Logger },
  recipients: readonly string[],
  email: EmailBody,
  what: string,
  fields: Readonly<Record<string, unknown>> = {},
): Promise<number> {
  let sent = 0;
  for (const to of recipients) {
    try {
      await deps.mailer.send({ to, subject: email.subject, text: email.text });
      sent += 1;
    } catch (error: unknown) {
      // Not rethrown: a retry would email every address that already got it.
      deps.log.error(`${what} email failed to send`, { ...fields, to, error });
    }
  }
  return sent;
}
