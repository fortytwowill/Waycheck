import { insertDirectSend, markFailed, markSent } from '../db/repo/message-log';
import { SendFailedError } from '../gateway/message-gateway';
import type { WatchdogDeps } from './cycle';

/**
 * One text sent by the Watchdog itself, outside the outbox and outside the job
 * queue, with a `message_log` row for the record.
 *
 * The order is deliberate: reserve the row, then send, then record the outcome.
 * Reserving first makes the dedupe key the guard, so a long outage produces one
 * text per Journey however many cycles run, and a Watchdog that dies mid-send
 * still leaves a visible `sending` row rather than nothing at all.
 */

export interface DirectMessage {
  readonly companyId: string;
  readonly personId: string;
  readonly journeyId: string;
  /** One of `WATCHDOG_PURPOSES`. */
  readonly purpose: string;
  readonly body: string;
  /** The Company's SMS number. */
  readonly fromPhone: string;
  readonly toPhone: string;
  readonly dedupeKey: string;
}

/**
 * Returns 1 when a text went out, 0 when the dedupe key was already taken or the
 * send failed. A failure is logged and recorded on the row, never thrown: one
 * unreachable phone must not stop the Watchdog from telling everybody else.
 */
export async function sendDirect(
  deps: WatchdogDeps,
  message: DirectMessage,
  now: Date,
): Promise<number> {
  const row = await insertDirectSend(
    deps.db,
    {
      companyId: message.companyId,
      personId: message.personId,
      journeyId: message.journeyId,
      purpose: message.purpose,
      body: message.body,
      dedupeKey: message.dedupeKey,
    },
    now,
  );

  if (!row) {
    return 0;
  }

  let providerSid: string;

  try {
    ({ providerSid } = await deps.gateway.sendSms({
      from: message.fromPhone,
      companyId: message.companyId,
      to: message.toPhone,
      body: message.body,
    }));
  } catch (error: unknown) {
    const reason = error instanceof SendFailedError ? error.message : String(error);
    // The row was born `sending` with this worker's claim (`attempts` 1), and
    // the sweep never recovers Watchdog rows, so the claim always holds.
    await markFailed(deps.db, row, reason, now);
    // Invariant 1: a failed alert leaves a `failed` row and an error line.
    deps.log.error('watchdog: a direct send failed', {
      messageId: row.id,
      purpose: message.purpose,
      journeyId: message.journeyId,
      to: message.toPhone,
      error,
    });
    return 0;
  }

  // The text is gone. Recording it is a separate failure with a separate
  // meaning: the person has been told, and the record of it is what broke. The
  // row must not be marked `failed`, because that would read as "nobody was
  // told" to whoever investigates afterwards.
  try {
    await markSent(deps.db, row.id, providerSid, now);
  } catch (error: unknown) {
    deps.log.error('watchdog: the text was sent but recording it failed', {
      messageId: row.id,
      purpose: message.purpose,
      journeyId: message.journeyId,
      providerSid,
      error,
    });
  }

  return 1;
}
