import twilio from 'twilio';

import type { Logger } from '../log';
import { withSpan } from '../tracing';
import {
  SendFailedError,
  type MessageGateway,
  type PlaceCallInput,
  type SendSmsInput,
  type SendSmsResult,
} from './message-gateway';

/**
 * The real gateway. Safety invariant 5 names this file as the only place a text
 * can leave Waycheck for a phone, and an eslint rule keeps the `twilio` import
 * out of every other file except `twilio-signature.ts`.
 *
 * It is never selected by default. `src/server/gateway/create-gateway.ts`
 * returns `FakeGateway` unless `SMS_PROVIDER=twilio` is set deliberately, so a
 * misconfigured process prints texts rather than sending them.
 */

/**
 * Milliseconds before an in-flight Twilio request gives up. The SDK default is
 * 30 000 ms, which would hold a `sending` row across two sweep windows.
 */
const TWILIO_REQUEST_TIMEOUT_MS = 15_000;

export interface TwilioGatewayOptions {
  readonly accountSid: string;
  readonly authToken: string;
  readonly log: Logger;
  /**
   * Where Twilio posts delivery receipts. Optional: without it a send is
   * recorded as `sent` and never progresses to `delivered`, which `SPEC.md`
   * Reliability 1 needs before an alert counts as delivered.
   */
  readonly statusCallbackUrl?: string | undefined;
}

export class TwilioGateway implements MessageGateway {
  readonly #client: ReturnType<typeof twilio>;
  readonly #log: Logger;
  readonly #statusCallbackUrl: string | undefined;

  constructor(options: TwilioGatewayOptions) {
    // Twilio's default request timeout is 30 s. A send that hangs that long
    // holds a `sending` claim across the whole retry ladder, so Waycheck
    // bounds it well inside the outbox's recovery window.
    this.#client = twilio(options.accountSid, options.authToken, {
      timeout: TWILIO_REQUEST_TIMEOUT_MS,
    });
    this.#log = options.log;
    this.#statusCallbackUrl = options.statusCallbackUrl;
  }

  async sendSms(input: SendSmsInput): Promise<SendSmsResult> {
    // The external dependency gets its own span, so a slow Twilio round trip
    // is distinguishable from the job that issued it. Attributes carry ids
    // only; bodies and phone numbers never enter telemetry (invariant 7).
    return withSpan('gateway.sendSms', async () => {
      try {
        const message = await this.#client.messages.create({
          to: input.to,
          from: input.from,
          body: input.body,
          ...(this.#statusCallbackUrl ? { statusCallback: this.#statusCallbackUrl } : {}),
        });

        // The body is Waycheck's own copy, never a Traveller's text. The logger
        // masks `to` and `from`.
        this.#log.info('Twilio accepted a message', {
          to: input.to,
          from: input.from,
          providerSid: message.sid,
          providerStatus: message.status,
        });

        return { providerSid: message.sid };
      } catch (error: unknown) {
        // Thrown, never returned: a failed send has to reach the retry path and
        // must never be mistaken for a delivered text (invariant 1).
        const reason = error instanceof Error ? error.message : String(error);
        throw new SendFailedError(`Twilio refused the message: ${reason}`);
      }
    });
  }

  async placeCall(input: PlaceCallInput): Promise<SendSmsResult> {
    return withSpan('gateway.placeCall', async () => {
      try {
        const call = await this.#client.calls.create({
          to: input.to,
          from: input.from,
          // Twilio fetches this URL when the call connects and speaks what it
          // returns. The route verifies Twilio's signature before answering.
          url: input.twimlUrl,
          ...(this.#statusCallbackUrl ? { statusCallback: this.#statusCallbackUrl } : {}),
        });

        this.#log.info('Twilio accepted a call', {
          to: input.to,
          from: input.from,
          providerSid: call.sid,
          providerStatus: call.status,
        });

        return { providerSid: call.sid };
      } catch (error: unknown) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new SendFailedError(`Twilio refused the call: ${reason}`);
      }
    });
  }
}
