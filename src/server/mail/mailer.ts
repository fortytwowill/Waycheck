/**
 * The seam between Waycheck and an email provider, exactly as
 * `docs/DEVTOOLS.md` designs it. Application code never reaches a mail library
 * directly, so development can point at Mailpit and production at Resend's SMTP
 * endpoint through the same four settings
 * (`docs/adr/0009-resend-over-smtp-for-email.md`).
 *
 * Email carries the Undelivered Alert: the message that exists because an SMS
 * did not arrive, so it must not depend on anything the SMS path depends on.
 * Degraded Mode still announces itself by SMS through
 * `src/server/watchdog/send-direct.ts`; the outage notices move here when an
 * Admin has an identity to send to.
 */

export interface SendMailInput {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html?: string | undefined;
}

export interface Mailer {
  send(input: SendMailInput): Promise<void>;
}

/**
 * An email that did not reach the provider. Thrown rather than returned, for the
 * same reason as `SendFailedError`: the caller must not mistake a failure for a
 * delivered message (invariant 1).
 */
export class MailFailedError extends Error {
  override readonly name = 'MailFailedError';
}
