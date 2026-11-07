import { createTransport, type Transporter } from 'nodemailer';

import type { Logger } from '../log';
import { withSpan } from '../tracing';
import { MailFailedError, type Mailer, type SendMailInput } from './mailer';

/**
 * SMTP, which is Mailpit in development and Resend in production through the
 * same settings (`docs/adr/0009-resend-over-smtp-for-email.md`).
 *
 * Credentials come from the environment and are never logged (invariant 7); the
 * logger redacts `password` and `authToken` keys, and nothing here passes them
 * to it anyway.
 */

/** Milliseconds to open the SMTP connection and receive its greeting. */
const SMTP_CONNECT_TIMEOUT_MS = 10_000;
const SMTP_GREETING_TIMEOUT_MS = 10_000;
/** Milliseconds of socket inactivity before a hung exchange is abandoned. */
const SMTP_SOCKET_TIMEOUT_MS = 30_000;

export interface SmtpMailerOptions {
  readonly host: string;
  readonly port: number;
  readonly secure: boolean;
  readonly user?: string | undefined;
  readonly password?: string | undefined;
  /** The envelope sender, for example `waycheck@example.com`. */
  readonly from: string;
  readonly log: Logger;
}

export class SmtpMailer implements Mailer {
  readonly #transport: Transporter;
  readonly #from: string;
  readonly #log: Logger;

  constructor(options: SmtpMailerOptions) {
    this.#transport = createTransport({
      host: options.host,
      port: options.port,
      secure: options.secure,
      // Bounded so a half-open SMTP connection cannot hold an Undelivered
      // Alert's job past the sweep's recovery window (invariant 1).
      connectionTimeout: SMTP_CONNECT_TIMEOUT_MS,
      greetingTimeout: SMTP_GREETING_TIMEOUT_MS,
      socketTimeout: SMTP_SOCKET_TIMEOUT_MS,
      // Mailpit needs no credentials; Resend does. Passing an empty auth object
      // makes nodemailer attempt an empty login, which Mailpit refuses.
      ...(options.user && options.password
        ? { auth: { user: options.user, pass: options.password } }
        : {}),
    });
    this.#from = options.from;
    this.#log = options.log;
  }

  async send(input: SendMailInput): Promise<void> {
    return withSpan('mailer.send', async () => {
      try {
        await this.#transport.sendMail({
          from: this.#from,
          to: input.to,
          subject: input.subject,
          text: input.text,
          ...(input.html ? { html: input.html } : {}),
        });

        this.#log.info('email sent', { to: input.to, subject: input.subject });
      } catch (error: unknown) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new MailFailedError(`SMTP refused the message: ${reason}`);
      }
    });
  }
}
