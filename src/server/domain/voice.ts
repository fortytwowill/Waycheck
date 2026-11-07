import type { Config } from '../config';

/**
 * The voice half of the escalation. `SPEC.md` Reliability 2 switches an
 * unconfirmed alert from SMS to a call, and the provider needs somewhere to
 * fetch the words from when the call connects.
 */

/**
 * Where the provider fetches the script for one message's call.
 *
 * Built from `PUBLIC_BASE_URL` rather than from the request, because the
 * provider both calls this URL and signs it: an inferred host would be a URL
 * the signature check could not reproduce. `config.ts` requires the setting
 * whenever `SMS_PROVIDER=twilio`.
 */
export function voiceScriptUrl(config: Config, messageId: string): string {
  const base = config.publicBaseUrl ?? 'http://127.0.0.1:3000';
  return new URL(`/api/voice/script?messageId=${messageId}`, base).toString();
}

/**
 * Escapes the five characters XML reserves, so an alert's text cannot break the
 * document it travels in. Alert copy comes from `messages.ts`, but it carries a
 * Traveller's name and their start point and destination, which are their own
 * words: `Smith & Sons` would otherwise produce a document the provider
 * refuses, and the call would be silent.
 */
export function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

/**
 * The TwiML for one alert call: the words, twice, with a pause between.
 *
 * Repeated because a person who answers a call mid-sentence hears the second
 * reading, and an alert heard once and half-missed is an alert missed. No
 * keypress is gathered: this call tells a Monitor to ring the Traveller, and
 * the keypress belongs to the Traveller's Voice Confirmation, which is its own
 * child issue.
 */
/**
 * The TwiML for a Voice Confirmation: speak, then wait for one digit.
 *
 * `timeout` is the seconds Twilio waits for a key before giving up on the
 * gather. It is short on purpose: the Check-in's own T2 window is what decides
 * whether the Monitor is alerted, and a call that holds a driver's attention
 * longer than it needs to is its own hazard.
 */
export function checkInCallTwiml(input: {
  readonly script: string;
  readonly actionUrl: string;
}): string {
  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<Response>' +
    `<Gather numDigits="1" timeout="${String(GATHER_TIMEOUT_SECONDS)}" action="${escapeXml(input.actionUrl)}" method="POST">` +
    `<Say voice="alice">${escapeXml(input.script)}</Say>` +
    '</Gather>' +
    // Reached only when no key is pressed. The call ends and T2 decides.
    `<Say voice="alice">${escapeXml('No key was pressed. Waycheck will tell your Monitor.')}</Say>` +
    '</Response>'
  );
}

/** Spoken reply to a keypress, with nothing further gathered. */
export function spokenReplyTwiml(words: string): string {
  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    `<Response><Say voice="alice">${escapeXml(words)}</Say></Response>`
  );
}

/** Seconds Twilio waits for a keypress before falling through the gather. */
const GATHER_TIMEOUT_SECONDS = 15;

export function alertCallTwiml(body: string): string {
  const spoken = escapeXml(body);
  return (
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<Response>' +
    `<Say voice="alice">${spoken}</Say>` +
    '<Pause length="1"/>' +
    `<Say voice="alice">${spoken}</Say>` +
    '</Response>'
  );
}
