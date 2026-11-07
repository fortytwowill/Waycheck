import twilio from 'twilio';

/**
 * The trust boundary for both Twilio webhooks.
 *
 * Twilio signs every request with the account's auth token. Without this check
 * anyone who learns the URL could post an inbound text as any Traveller, or a
 * `delivered` receipt for an alert that never arrived, which would make the
 * Live Board lie about the one thing it exists to report.
 *
 * Kept in its own file so the routes can verify a signature without importing
 * `twilio` themselves, which keeps invariant 5's eslint ban tight.
 */

export interface SignatureCheck {
  readonly authToken: string;
  /** The `X-Twilio-Signature` header, absent when the caller is not Twilio. */
  readonly signature: string | null;
  /**
   * The exact URL Twilio was configured to call, including scheme and host.
   * Behind a tunnel or a load balancer the URL the process sees is not the one
   * Twilio signed, so this comes from `PUBLIC_BASE_URL` when it is set.
   */
  readonly url: string;
  /** The form fields, exactly as posted. */
  readonly params: Readonly<Record<string, string>>;
}

export function isValidTwilioSignature(check: SignatureCheck): boolean {
  if (!check.signature) {
    return false;
  }

  return twilio.validateRequest(
    check.authToken,
    check.signature,
    check.url,
    // The library mutates nothing, but it is typed loosely; a copy keeps the
    // caller's object out of its hands.
    { ...check.params },
  );
}
