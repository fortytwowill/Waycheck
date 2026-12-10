import type { MessagingProbe } from '../gateway/message-gateway';

/**
 * Turns what the provider said into the verdict the hourly check stores. Pure, so
 * the order of the checks is one readable list: the first refusal found is the
 * one a Monitor is told about.
 */

export interface MessagingVerdict {
  readonly ok: boolean;
  /** Plain words for the Admin and the Live Board, saying what was found. */
  readonly detail: string;
}

function refused(detail: string): MessagingVerdict {
  return { ok: false, detail };
}

export function assessMessaging(probe: MessagingProbe): MessagingVerdict {
  if (probe.kind === 'no_credentials') {
    return refused('No Twilio credentials are saved in Settings.');
  }
  if (probe.kind === 'failed') {
    return refused(`Twilio could not be reached or refused the credentials: ${probe.reason}`);
  }
  if (probe.accountStatus !== 'active') {
    return refused(`The Twilio account is ${probe.accountStatus}.`);
  }
  if (!probe.numberFound) {
    return refused('The sending number is not in the Twilio account.');
  }
  if (!probe.smsCapable) {
    return refused('The sending number cannot send SMS.');
  }
  return {
    ok: true,
    detail: 'Twilio answered: the account is active and the number can send SMS.',
  };
}
