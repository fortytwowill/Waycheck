import type { Config } from '../config';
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
 * Sending for real is therefore an explicit act: `SMS_PROVIDER=twilio`, with
 * credentials. `config.ts` refuses to start a process that asks for Twilio
 * without them, so a half-configured deployment fails loudly at startup instead
 * of silently printing alerts nobody receives.
 */
export function createGateway(config: Config, log: Logger): MessageGateway {
  if (config.smsProvider === 'twilio') {
    // Validated in config.ts; narrowed again here because this is the last
    // point before a real text could be sent with an empty credential.
    if (!config.twilioAccountSid || !config.twilioAuthToken) {
      throw new Error('SMS_PROVIDER=twilio needs TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN');
    }

    log.warn('sending real SMS through Twilio', {
      accountSid: `***${config.twilioAccountSid.slice(-4)}`,
      statusCallback: config.twilioStatusCallbackUrl ?? 'none',
    });

    return new TwilioGateway({
      accountSid: config.twilioAccountSid,
      authToken: config.twilioAuthToken,
      log,
      statusCallbackUrl: config.twilioStatusCallbackUrl,
    });
  }

  return new FakeGateway({ log });
}
