import { randomUUID } from 'node:crypto';

import type { Logger } from '../log';
import {
  SendFailedError,
  type MessageGateway,
  type MessagingProbe,
  type PlaceCallInput,
  type SendSmsInput,
  type SendSmsResult,
} from './message-gateway';

/**
 * The only gateway in the slice. Records every message in memory, prints it
 * through the logger so a manual `bun run sim` run shows the conversation, and can
 * be told to fail so tests exercise the retry path without a network.
 *
 * Safety invariant 5: development and tests use this, never a real provider.
 */

export interface SentMessage extends SendSmsInput {
  readonly providerSid: string;
}

export interface PlacedCall extends PlaceCallInput {
  readonly providerSid: string;
}

export interface FakeGatewayOptions {
  readonly log: Logger;
}

export class FakeGateway implements MessageGateway {
  readonly #log: Logger;
  readonly #sent: SentMessage[] = [];
  readonly #calls: PlacedCall[] = [];
  #failuresLeft = 0;
  #failAlways = false;
  #counter = 0;
  #probe: MessagingProbe = {
    kind: 'answered',
    accountStatus: 'active',
    numberFound: true,
    smsCapable: true,
  };
  /**
   * Distinguishes this gateway instance from every other. Random rather than
   * taken from the clock, because invariant 6 keeps `Date.now()` inside the
   * clock module and this class has no Clock to inject.
   */
  readonly #run = randomUUID().slice(0, 8);

  constructor(options: FakeGatewayOptions) {
    this.#log = options.log;
  }

  /** Every message that was accepted, oldest first. Failures are not recorded. */
  get sent(): readonly SentMessage[] {
    return this.#sent;
  }

  /** Fails the next `count` sends, then behaves normally. */
  failTimes(count: number): void {
    this.#failuresLeft = count;
    this.#failAlways = false;
  }

  /** Fails every send, for the permanent-failure path. */
  failAlways(): void {
    this.#failAlways = true;
  }

  /** Stops failing, so a test can show that a terminal row stays terminal. */
  succeedAlways(): void {
    this.#failAlways = false;
    this.#failuresLeft = 0;
  }

  /** Sets what `probe` answers from now on. Defaults to a healthy account. */
  setProbe(probe: MessagingProbe): void {
    this.#probe = probe;
  }

  async probe(): Promise<MessagingProbe> {
    return this.#probe;
  }

  /** Every call that was accepted, oldest first. Failures are not recorded. */
  get calls(): readonly PlacedCall[] {
    return this.#calls;
  }

  async sendSms(input: SendSmsInput): Promise<SendSmsResult> {
    if (this.#failAlways || this.#failuresLeft > 0) {
      if (!this.#failAlways) this.#failuresLeft -= 1;
      throw new SendFailedError('FakeGateway was told to fail this send');
    }

    this.#counter += 1;
    // Unique across process runs, not only within one. `provider_sid` is
    // uniquely indexed, so a counter that restarts at 1 collides with the rows
    // an earlier `bun run worker` or `bun run watchdog` run left in the development
    // database, and the send is recorded as failed although it went out.
    const providerSid = `FAKE-${this.#run}-${String(this.#counter).padStart(4, '0')}`;
    this.#sent.push({ ...input, providerSid });

    // The body is Waycheck's own copy, not a Traveller's text, so it is safe to
    // print. The logger masks `to` and `from`.
    this.#log.info('FakeGateway sent', {
      to: input.to,
      from: input.from,
      providerSid,
      body: input.body,
    });

    return { providerSid };
  }

  /**
   * Records a call. The same failure switches apply, so a test can make the
   * voice step fail and watch the escalation reach the Undelivered Alert.
   */
  async placeCall(input: PlaceCallInput): Promise<SendSmsResult> {
    if (this.#failAlways || this.#failuresLeft > 0) {
      if (!this.#failAlways) this.#failuresLeft -= 1;
      throw new SendFailedError('FakeGateway was told to fail this call');
    }

    this.#counter += 1;
    const providerSid = `FAKECALL-${this.#run}-${String(this.#counter).padStart(4, '0')}`;
    this.#calls.push({ ...input, providerSid });

    this.#log.info('FakeGateway placed a call', {
      to: input.to,
      from: input.from,
      providerSid,
      twimlUrl: input.twimlUrl,
    });

    return { providerSid };
  }
}
