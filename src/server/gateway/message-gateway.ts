/**
 * The seam between Waycheck and an SMS provider. Safety invariant 5: no real SMS
 * leaves the process except through a gateway implementation. The implementations
 * are FakeGateway (the default, prints) and TwilioGateway (real, opt-in).
 *
 * Nothing here imports `twilio` (an eslint rule enforces that).
 */

export interface SendSmsInput {
  /** The Company the text is for. Its own Twilio account sends it. */
  readonly companyId: string;
  /** The Company's SMS number, E.164. */
  readonly from: string;
  /** The recipient, E.164. */
  readonly to: string;
  readonly body: string;
}

export interface SendSmsResult {
  /** The provider's id for the message, stored for support and deduplication. */
  readonly providerSid: string;
}

export interface PlaceCallInput {
  /** The Company the call is for. Its own Twilio account places it. */
  readonly companyId: string;
  /** The Company's number, E.164. */
  readonly from: string;
  readonly to: string;
  /**
   * Where the provider fetches the script for the call. The provider calls this
   * URL, so it must be reachable from the internet and signature-verified at
   * the other end.
   */
  readonly twimlUrl: string;
}

export interface MessageGateway {
  sendSms(input: SendSmsInput): Promise<SendSmsResult>;
  /**
   * Places a voice call. `SPEC.md` Reliability 2: an unconfirmed alert switches
   * channel rather than being retried by SMS forever, because a Monitor whose
   * phone drops texts may still answer a ring.
   */
  placeCall(input: PlaceCallInput): Promise<SendSmsResult>;
}

/**
 * A send that did not reach the provider. Thrown rather than returned because a
 * failed send must reach the job runner's retry path, never be mistaken for a
 * delivered text.
 */
export class SendFailedError extends Error {
  override readonly name = 'SendFailedError';
}
