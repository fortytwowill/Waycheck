import twilio from 'twilio';

import type { Config } from '../config';
import { openCredential } from '../crypto/credentials';
import type { Database } from '../db/client';
import type { CompanyCredential } from '../db/schema';
import { findCredential } from '../db/repo/credential';
import type { Logger } from '../log';
import { withSpan } from '../tracing';
import {
  SendFailedError,
  type MessageGateway,
  type MessagingProbe,
  type PlaceCallInput,
  type ProbeInput,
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
 *
 * Each send uses the sending Company's own Twilio account, read from
 * `company_credential` on every send (`docs/adr/0001`). Nothing is cached, so a
 * token changed in Settings takes effect on the next send.
 */

/**
 * Milliseconds before an in-flight Twilio request gives up. The SDK default is
 * 30 000 ms, which would hold a `sending` row across two sweep windows.
 */
const TWILIO_REQUEST_TIMEOUT_MS = 15_000;

type TwilioClient = ReturnType<typeof twilio>;

export interface TwilioGatewayOptions {
  readonly db: Database;
  readonly config: Config;
  readonly log: Logger;
}

export class TwilioGateway implements MessageGateway {
  readonly #db: Database;
  readonly #config: Config;
  readonly #log: Logger;

  constructor(options: TwilioGatewayOptions) {
    this.#db = options.db;
    this.#config = options.config;
    this.#log = options.log;
  }

  /**
   * The Twilio client for one Company's saved account. Throws before any network
   * call when the Company has no usable account, so the send is refused at once.
   */
  async #clientFor(credential: CompanyCredential | undefined): Promise<TwilioClient> {
    if (!credential?.twilioAccountSid || !credential.twilioAuthTokenEncrypted) {
      throw new SendFailedError('The Company has no Twilio credentials saved in Settings.');
    }

    let authToken: string;
    try {
      authToken = openCredential(this.#config, credential.twilioAuthTokenEncrypted);
    } catch {
      throw new SendFailedError('The saved Twilio token could not be opened on this server.');
    }

    // Twilio's default request timeout is 30 s. A send that hangs that long
    // holds a `sending` claim across the whole retry ladder, so Waycheck
    // bounds it well inside the outbox's recovery window.
    return twilio(credential.twilioAccountSid, authToken, {
      timeout: TWILIO_REQUEST_TIMEOUT_MS,
    });
  }

  async sendSms(input: SendSmsInput): Promise<SendSmsResult> {
    // The external dependency gets its own span, so a slow Twilio round trip
    // is distinguishable from the job that issued it. Attributes carry ids
    // only; bodies and phone numbers never enter telemetry (invariant 7).
    return withSpan('gateway.sendSms', async () => {
      const client = await this.#clientFor(await findCredential(this.#db, input.companyId));
      try {
        const message = await client.messages.create({
          to: input.to,
          from: input.from,
          body: input.body,
          ...(this.#config.twilioStatusCallbackUrl
            ? { statusCallback: this.#config.twilioStatusCallbackUrl }
            : {}),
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
      const client = await this.#clientFor(await findCredential(this.#db, input.companyId));
      try {
        const call = await client.calls.create({
          to: input.to,
          from: input.from,
          // Twilio fetches this URL when the call connects and speaks what it
          // returns. The route verifies Twilio's signature before answering.
          url: input.twimlUrl,
          ...(this.#config.twilioStatusCallbackUrl
            ? { statusCallback: this.#config.twilioStatusCallbackUrl }
            : {}),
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

  /**
   * Asks Twilio whether the Company's account is active and whether its number is
   * in it and can send SMS. Records a refusal rather than throwing it: that is
   * what the health check exists to report.
   */
  async probe(input: ProbeInput): Promise<MessagingProbe> {
    const credential = await findCredential(this.#db, input.companyId);
    if (!credential?.twilioAccountSid || !credential.twilioAuthTokenEncrypted) {
      return { kind: 'no_credentials' };
    }

    try {
      const client = await this.#clientFor(credential);
      const account = await client.api.account.fetch();
      const numbers = await client.incomingPhoneNumbers.list({ phoneNumber: input.from, limit: 1 });
      return {
        kind: 'answered',
        accountStatus: account.status,
        numberFound: numbers.length > 0,
        smsCapable: numbers[0]?.capabilities.sms === true,
      };
    } catch (error: unknown) {
      return { kind: 'failed', reason: error instanceof Error ? error.message : String(error) };
    }
  }
}
