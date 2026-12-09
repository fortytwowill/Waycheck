import type { Config } from '../config';
import type { Database } from '../db/client';
import type { Logger } from '../log';
import { FakeGateway } from './fake-gateway';
import type { MessageGateway } from './message-gateway';
import { TwilioGateway } from './twilio-gateway';

/**
 * Chooses the gateway for a process. The default is `FakeGateway`, whatever
 * `NODE_ENV` says: safety invariant 5, and the stronger rule in `CLAUDE.md`
 * that Waycheck must not be pointed at a real number until the Voice
 * Confirmation and Live Board child issues land.
 *
 * Sending for real is therefore an explicit act: `SMS_PROVIDER=twilio`. Then
 * each Company's texts and calls go through that Company's own Twilio account,
 * saved in Settings (`docs/adr/0001`). `config.ts` refuses to start that
 * deployment without the key that unseals those accounts.
 */
export function createGateway(config: Config, log: Logger, db: Database): MessageGateway {
  if (config.smsProvider === 'twilio') {
    log.warn("sending real SMS through each Company's own Twilio account", {
      statusCallback: config.twilioStatusCallbackUrl ?? 'none',
    });

    return new TwilioGateway({ db, config, log });
  }

  return new FakeGateway({ log });
}
