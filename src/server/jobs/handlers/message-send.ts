import { MAX_SEND_ATTEMPTS } from '../../config';
import { needsDeliveryConfirmation } from '../../domain/delivery';
import { voiceScriptUrl } from '../../domain/voice';
import {
  claimForSending,
  findSendTarget,
  markFailed,
  markSent,
  releaseForRetry,
} from '../../db/repo/message-log';
import type { MessageLog } from '../../db/schema';
import type { Deps } from '../../deps';
import type { Logger } from '../../log';
import { QUEUE_PAYLOADS } from '../queues';
import { addMinutes } from '../../clock';

/**
 * Sends one queued message. The outbox half that talks to the gateway.
 *
 * Safety invariant 3: the row is claimed with a conditional update, so running
 * this twice sends one text. Invariant 1: a send that can never succeed leaves a
 * `failed` row and an error log rather than disappearing.
 */
export async function runMessageSend(deps: Deps, payload: unknown): Promise<void> {
  const { messageId } = QUEUE_PAYLOADS['message.send'].parse(payload);
  const log = deps.log.child({ messageId });

  const claimed = await claimForSending(deps.db, messageId, deps.clock.now());
  if (!claimed) {
    // Not pending: already sent, already failed, or claimed by another worker.
    log.debug('message.send: no pending row to claim');
    return;
  }

  const target = await findSendTarget(deps.db, messageId);
  if (!target) {
    // Invariant 1: never swallow. A queued message with no recipient is a bug,
    // and the row stays in `sending` for the sweep to retry after the throw.
    throw new Error(`message_log ${messageId} has no recipient to send to`);
  }

  try {
    const { providerSid } =
      claimed.channel === 'voice'
        ? await deps.gateway.placeCall({
            from: target.fromPhone,
            companyId: claimed.companyId,
            to: target.toPhone,
            // The provider fetches the words from this URL when the call
            // connects, so the row's id travels in it rather than the body.
            twimlUrl: voiceScriptUrl(deps.config, messageId),
          })
        : await deps.gateway.sendSms({
            from: target.fromPhone,
            companyId: claimed.companyId,
            to: target.toPhone,
            body: target.body,
          });
    const sentAt = deps.clock.now();
    if (!(await markSent(deps.db, messageId, providerSid, sentAt))) {
      // The text went out twice: the sweep handed this slow call's row to
      // another worker, which has already recorded its own send.
      log.warn('message sent, but another worker had already recorded this row', {
        purpose: claimed.purpose,
        attempts: claimed.attempts,
        providerSid,
      });
      return;
    }
    log.info('message sent', {
      purpose: claimed.purpose,
      to: target.toPhone,
      attempts: claimed.attempts,
      providerSid,
    });

    // SPEC.md Reliability 1: an alert counts as delivered only on a `delivered`
    // receipt. This is the timer that makes silence mean something, and it is
    // armed only for the alerts, not for every text.
    if (needsDeliveryConfirmation(claimed.purpose)) {
      await deps.enqueue(
        'message.confirm',
        { messageId },
        {
          startAfter: addMinutes(sentAt, deps.config.deliveryWaitMin),
          singletonKey: `message.confirm:${messageId}`,
        },
      );
    }
  } catch (error: unknown) {
    await recordFailedAttempt(deps, log, claimed, target.toPhone, error);
  }
}

/**
 * The failed half of a send: retry or give up, but only while this worker still
 * holds the claim. Rethrows on a retry so the job runner tries again.
 */
async function recordFailedAttempt(
  deps: Deps,
  log: Logger,
  claimed: MessageLog,
  to: string,
  error: unknown,
): Promise<void> {
  const reason = error instanceof Error ? error.message : String(error);
  const giveUp = claimed.attempts >= MAX_SEND_ATTEMPTS;
  const now = deps.clock.now();
  const held = giveUp
    ? await markFailed(deps.db, claimed, reason, now)
    : await releaseForRetry(deps.db, claimed, reason, now);

  if (!held) {
    // The sweep gave this slow call's row to another worker, whose result
    // stands. Nothing here to retry or record.
    log.warn('message send failed after another worker took over the row; leaving it to them', {
      purpose: claimed.purpose,
      attempts: claimed.attempts,
      error: reason,
    });
    return;
  }

  if (giveUp) {
    log.error('message failed permanently; nobody will receive it', {
      purpose: claimed.purpose,
      to,
      attempts: claimed.attempts,
      error: reason,
    });
    // Terminal: rethrowing would make the job runner retry a message that
    // has already been given up on and recorded.
    return;
  }

  log.warn('message send failed; will retry', {
    purpose: claimed.purpose,
    attempts: claimed.attempts,
    error: reason,
  });
  throw error;
}
