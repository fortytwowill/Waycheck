import type { Config } from '../config';
import type { Logger } from '../log';
import { LogMailer } from './log-mailer';
import type { Mailer } from './mailer';
import { SmtpMailer } from './smtp-mailer';

/**
 * Chooses the mailer. SMTP when a host is configured, otherwise `LogMailer`,
 * which writes the message at `warn` rather than dropping it.
 *
 * Unlike the SMS gateway there is no safety reason to default to not sending:
 * email goes to the operator and the Admins, never to a Traveller, and the
 * message it carries is that somebody could not be reached.
 */
export function createMailer(config: Config, log: Logger): Mailer {
  if (!config.smtpHost) {
    return new LogMailer({ log });
  }

  return new SmtpMailer({
    host: config.smtpHost,
    port: config.smtpPort,
    secure: config.smtpSecure,
    user: config.smtpUser,
    password: config.smtpPassword,
    from: config.mailFrom,
    log,
  });
}
