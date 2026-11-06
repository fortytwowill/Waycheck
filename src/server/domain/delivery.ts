import type { MessageStatus } from '../db/schema';

/**
 * Twilio's message statuses, mapped onto Waycheck's.
 *
 * `SPEC.md` Reliability 1: an alert counts as delivered only on a "delivered"
 * receipt, and an "undelivered" or "failed" status makes it unconfirmed. The two
 * must never be blurred, so this mapping is a pure function with a test per
 * status rather than a condition inside the route.
 */

/** The statuses a receipt can move a row to. */
export type DeliveryStatus = Extract<
  MessageStatus,
  'sent' | 'delivered' | 'undelivered' | 'failed'
>;

/**
 * Twilio's values, from its message-status documentation. `accepted`, `queued`,
 * `scheduled`, `sending` and `sent` all mean the same thing to Waycheck: it has
 * left, and nobody has confirmed it arrived.
 */
const PROVIDER_STATUS: Readonly<Record<string, DeliveryStatus>> = {
  accepted: 'sent',
  scheduled: 'sent',
  queued: 'sent',
  sending: 'sent',
  sent: 'sent',
  delivered: 'delivered',
  // WhatsApp only, but it is a confirmed arrival.
  read: 'delivered',
  undelivered: 'undelivered',
  failed: 'failed',
  canceled: 'failed',
};

/**
 * Returns `undefined` for a status Waycheck does not know, so the caller logs it
 * rather than guessing. Guessing `delivered` would be the dangerous direction.
 */
export function mapProviderStatus(raw: string): DeliveryStatus | undefined {
  return PROVIDER_STATUS[raw.toLowerCase()];
}

/**
 * Twilio's **call** statuses, which are a different set from its message ones.
 *
 * `completed` is the closest a call comes to a `delivered` receipt: it
 * connected and ran to the end, so the words were spoken to whoever answered.
 * `busy` and `no-answer` are the voice equivalent of `undelivered`: the call
 * reached the network and nobody took it.
 *
 * Kept apart from `mapProviderStatus` rather than merged, because two of the
 * names collide with different meanings. A call's `queued` is in flight, and a
 * call's `failed` is terminal, but a call's `completed` must not be read by the
 * message table's rules.
 */
const CALL_STATUS: Readonly<Record<string, DeliveryStatus>> = {
  queued: 'sent',
  initiated: 'sent',
  ringing: 'sent',
  'in-progress': 'sent',
  completed: 'delivered',
  busy: 'undelivered',
  'no-answer': 'undelivered',
  canceled: 'undelivered',
  failed: 'failed',
};

export function mapCallStatus(raw: string): DeliveryStatus | undefined {
  return CALL_STATUS[raw.toLowerCase()];
}

/**
 * Whether a row in `status` can still move. `delivered`, `undelivered` and
 * `failed` are terminal: Twilio can deliver receipts out of order, and a late
 * `sent` must not erase a `delivered` that already arrived.
 */
export function isTerminalStatus(status: MessageStatus): boolean {
  return status === 'delivered' || status === 'undelivered' || status === 'failed';
}

/**
 * The purposes whose delivery is tracked and escalated.
 *
 * Only the alerts. A Check-in prompt that goes astray is handled by the
 * Check-in window flagging it, and a confirmation or a hint is not worth waking
 * the operator over. `SPEC.md` Reliability 2 escalates a Monitor or Approver
 * alert; Approvals are a later child issue.
 */
export const CONFIRMED_PURPOSES: readonly string[] = [
  'monitor_alert_missed_checkin',
  'monitor_alert_not_arrived',
  // `SPEC.md` Reliability 2: "An unconfirmed Check-in prompt skips straight to
  // the Voice Confirmation." It is tracked for that one reason, and escalates
  // differently from an alert: see `CHECKIN_PROMPT_PURPOSE` below.
  'checkin_prompt',
];

/**
 * The Check-in prompt, whose escalation is not the alert ladder.
 *
 * An unconfirmed prompt is never retried by SMS and never raises an Undelivered
 * Alert: it brings the Voice Confirmation forward instead, because the ladder in
 * `SPEC.md` "Escalation ladders" already ends in a Monitor alert and a second
 * path to one would alert twice. "It is never treated as the Traveller's fault."
 */
export const CHECKIN_PROMPT_PURPOSE = 'checkin_prompt';

export function needsDeliveryConfirmation(purpose: string): boolean {
  return CONFIRMED_PURPOSES.includes(purpose);
}

/**
 * The dedupe key of the one retry an unconfirmed alert earns. `SPEC.md`
 * Reliability 2 retries once by SMS before changing channel; the suffix is what
 * tells the confirm job which attempt it is looking at, so no column is needed
 * to count them.
 */
export const RETRY_SUFFIX = ':retry';

/** The suffix of the voice attempt, the channel switch after the SMS retry. */
export const VOICE_SUFFIX = ':voice';

export function isRetryKey(dedupeKey: string | null): boolean {
  return dedupeKey !== null && dedupeKey.endsWith(RETRY_SUFFIX);
}

/**
 * The next rung of the ladder in `SPEC.md` Reliability 2, read from the dedupe
 * key of the attempt that was not confirmed.
 *
 * `fallback` is where the next Fallback person belongs. No Fallback list exists
 * yet, so the caller treats it as `undelivered_alert`; naming the rung here
 * keeps the ladder visible in one place rather than as a gap in a handler.
 */
export type Escalation =
  | { readonly kind: 'sms_retry' }
  | { readonly kind: 'voice_call' }
  /** Try the next person: the Fallback at this position in the Company's list. */
  | { readonly kind: 'fallback'; readonly position: number }
  | { readonly kind: 'undelivered_alert' };

/** Which person an attempt was for, and how far that person's channels have run. */
interface Rung {
  /** 0 is the Journey's own Monitor. 1 and up are Fallbacks, in order. */
  readonly position: number;
  readonly stage: 'first' | 'retry' | 'voice';
  /** The key with every ladder suffix removed. */
  readonly base: string;
}

const FALLBACK_PREFIX = ':f';

/**
 * Reads the ladder position out of a dedupe key.
 *
 * The key carries the whole ladder, so no column counts attempts and no state
 * can disagree with the rows: `…:f1:retry` is unambiguously the SMS retry to the
 * first Fallback. Suffixes are stripped in the order they are appended.
 */
function parseRung(dedupeKey: string): Rung {
  let rest = dedupeKey;
  let stage: Rung['stage'] = 'first';

  if (rest.endsWith(VOICE_SUFFIX)) {
    rest = rest.slice(0, -VOICE_SUFFIX.length);
    stage = 'voice';
  }

  if (rest.endsWith(RETRY_SUFFIX)) {
    rest = rest.slice(0, -RETRY_SUFFIX.length);
    // A `:retry:voice` key is the call; a bare `:retry` is the retry.
    if (stage === 'first') {
      stage = 'retry';
    }
  }

  const marker = rest.lastIndexOf(FALLBACK_PREFIX);
  if (marker === -1) {
    return { position: 0, stage, base: rest };
  }

  const digits = rest.slice(marker + FALLBACK_PREFIX.length);
  const position = /^\d+$/.test(digits) ? Number(digits) : 0;

  return position === 0
    ? { position: 0, stage, base: rest }
    : { position, stage, base: rest.slice(0, marker) };
}

/**
 * The next rung of `SPEC.md` Reliability 2: "retried once by SMS, then placed as
 * a voice call, then sent to the next Fallback. If every person and channel
 * fails, the alert becomes an Undelivered Alert."
 *
 * Every person gets all three channels before the next person is tried, and the
 * ladder ends only when the Company's Fallback list runs out.
 */
export function nextEscalation(dedupeKey: string | null, fallbackCount: number): Escalation {
  // Nothing can be made idempotent without a key, so another attempt could
  // duplicate an alert. Telling the operator is the safe direction.
  if (dedupeKey === null) {
    return { kind: 'undelivered_alert' };
  }

  const rung = parseRung(dedupeKey);

  switch (rung.stage) {
    case 'first':
      return { kind: 'sms_retry' };
    case 'retry':
      return { kind: 'voice_call' };
    case 'voice': {
      const next = rung.position + 1;
      return next <= fallbackCount
        ? { kind: 'fallback', position: next }
        : { kind: 'undelivered_alert' };
    }
  }
}

/** The dedupe key for the first attempt to a Fallback at `position`. */
export function fallbackKey(dedupeKey: string, position: number): string {
  return `${parseRung(dedupeKey).base}${FALLBACK_PREFIX}${String(position)}`;
}
