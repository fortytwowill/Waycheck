import type { Logger } from '../log';
import type { Mailer, SendMailInput } from './mailer';

/**
 * The mailer for a deployment with no SMTP settings, and the recorder tests use.
 *
 * It does not pretend to succeed quietly. Every message is written at `warn`,
 * because the only email Waycheck sends is an Undelivered Alert or an outage
 * notice: a message that exists because somebody could not be reached. One that
 * goes nowhere has to be visible in the log (invariant 1).
 */
export class LogMailer implements Mailer {
  readonly #log: Logger;
  readonly #sent: SendMailInput[] = [];

  constructor(options: { readonly log: Logger }) {
    this.#log = options.log;
  }

  /** Every message handed to it, oldest first. Read by tests. */
  get sent(): readonly SendMailInput[] {
    return this.#sent;
  }

  async send(input: SendMailInput): Promise<void> {
    this.#sent.push(input);
    this.#log.warn('email not sent: no SMTP is configured, so this went nowhere', {
      to: input.to,
      subject: input.subject,
      text: input.text,
    });
  }
}
