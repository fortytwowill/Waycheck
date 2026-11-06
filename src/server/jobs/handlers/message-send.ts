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
import type { Deps } from '../../deps';
import { QUEUE_PAYLOADS } from '../queues';

const MS_PER_MINUTE = 60_000;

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
            to: target.toPhone,
            // The provider fetches the words from this URL when the call
            // connects, so the row's id travels in it rather than the body.
            twimlUrl: voiceScriptUrl(deps.config, messageId),
          })
        : await deps.gateway.sendSms({
            from: target.fromPhone,
            to: target.toPhone,
            body: target.body,
          });
    const sentAt = deps.clock.now();
    await markSent(deps.db, messageId, providerSid, sentAt);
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
          startAfter: new Date(sentAt.getTime() + deps.config.deliveryWaitMin * MS_PER_MINUTE),
          singletonKey: `message.confirm:${messageId}`,
        },
      );
    }
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);

    if (claimed.attempts >= MAX_SEND_ATTEMPTS) {
      await markFailed(deps.db, messageId, reason, deps.clock.now());
      log.error('message failed permanently; nobody will receive it', {
        purpose: claimed.purpose,
        to: target.toPhone,
        attempts: claimed.attempts,
        error: reason,
      });
      // Terminal: rethrowing would make the job runner retry a message that
      // has already been given up on and recorded.
      return;
    }

    await releaseForRetry(deps.db, messageId, reason, deps.clock.now());
    log.warn('message send failed; will retry', {
      purpose: claimed.purpose,
      attempts: claimed.attempts,
      error: reason,
    });
    throw error;
  }
}
