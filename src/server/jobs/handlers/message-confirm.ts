import { findAwaitingReply } from '../../db/repo/check-in';
import { findById as findJourneyById } from '../../db/repo/journey';
import { findFallbacksAfter } from '../../db/repo/person';
import {
  findById,
  findSendTarget,
  insertOutbound,
  markUnconfirmed,
} from '../../db/repo/message-log';
import type { MessageChannel, MessageLog } from '../../db/schema';
import type { Deps } from '../../deps';
import {
  CHECKIN_PROMPT_PURPOSE,
  fallbackKey,
  nextEscalation,
  RETRY_SUFFIX,
  VOICE_SUFFIX,
} from '../../domain/delivery';
import { undeliveredAlertEmail } from '../../domain/messages';
import { QUEUE_PAYLOADS } from '../queues';
import { addMinutes } from '../../clock';
import { listAdminEmails } from '../../db/repo/console-member';
import { sendToAll } from '../../mail/send-to-all';

/**
 * Was the alert actually received? `SPEC.md` Reliability 1 and 2.
 *
 * Enqueued one delivery wait after an alert is sent. An alert counts as
 * delivered only on a `delivered` receipt, so silence is not success: a row
 * still at `sent` when this runs is unconfirmed, and so is one an `undelivered`
 * or `failed` receipt already settled.
 *
 * The escalation is one SMS retry, then the Undelivered Alert. The voice call
 * and the Fallback list between them in Reliability 2 are later child issues,
 * and this handler skips to the end rather than pretending they happened.
 */

/** Sends the Undelivered Alert. The end of the escalation Waycheck can perform. */
async function raiseUndeliveredAlert(deps: Deps, row: MessageLog): Promise<void> {
  const target = await findSendTarget(deps.db, row.id);
  const email = undeliveredAlertEmail({
    purpose: row.purpose,
    // The operator has to be able to ring this number, so it is not masked
    // here. The logger still masks it in the log line below.
    toPhone: target?.toPhone ?? 'unknown',
    journeyId: row.journeyId,
    attempts: row.attempts,
    body: row.body,
  });

  // Invariant 1, the loudest case in the product: this is the point at which
  // Waycheck knows a safety alert reached nobody. It is logged whether or not
  // the email succeeds, and before it is attempted.
  deps.log.error('UNDELIVERED ALERT: a safety alert reached nobody', {
    messageId: row.id,
    purpose: row.purpose,
    journeyId: row.journeyId,
    to: target?.toPhone,
    attempts: row.attempts,
  });

  // The Admins of the Company, and the operator. Each address is its own
  // delivery, so an operator who is also an Admin is emailed once.
  const admins = await listAdminEmails(deps.db, row.companyId);
  const operator = deps.config.operatorEmail?.toLowerCase();
  const recipients = [...new Set(operator ? [...admins, operator] : admins)];
  if (recipients.length === 0) {
    deps.log.error('the Undelivered Alert was not emailed: no Admin and no OPERATOR_EMAIL to send it to', {
      messageId: row.id,
    });
    return;
  }

  await sendToAll(deps, recipients, email, 'the Undelivered Alert', { messageId: row.id });
}

/**
 * Queues the next attempt on another row, so the one that failed stays as the
 * record of it. The suffix on the dedupe key is what makes the attempt
 * idempotent and tells the next confirm job which rung it is on.
 */
async function queueNextAttempt(
  deps: Deps,
  row: MessageLog,
  attempt: {
    readonly dedupeKey: string;
    readonly channel: MessageChannel;
    /** Who it goes to. Differs from the failed row only on a Fallback rung. */
    readonly personId: string;
  },
  now: Date,
): Promise<void> {
  const next = await insertOutbound(
    deps.db,
    {
      companyId: row.companyId,
      personId: attempt.personId,
      journeyId: row.journeyId ?? undefined,
      purpose: row.purpose,
      body: row.body,
      dedupeKey: attempt.dedupeKey,
      channel: attempt.channel,
    },
    now,
  );

  if (!next) {
    // The key is taken, so the attempt already exists with its own confirm job.
    deps.log.debug('message.confirm: the next attempt was already queued', { messageId: row.id });
    return;
  }

  await deps.enqueue('message.send', { messageId: next.id });
  await deps.enqueue(
    'message.confirm',
    { messageId: next.id },
    {
      startAfter: addMinutes(now, deps.config.deliveryWaitMin),
      singletonKey: `message.confirm:${next.id}`,
    },
  );

  deps.log.warn('an alert was not confirmed delivered; trying the next rung', {
    messageId: row.id,
    nextId: next.id,
    channel: attempt.channel,
    samePerson: attempt.personId === row.personId,
    purpose: row.purpose,
    journeyId: row.journeyId,
  });
}

/**
 * Runs the Check-in's T1 rung now instead of waiting for it.
 *
 * `checkin.window` is enqueued rather than its logic repeated, so there is one
 * place that decides what an unanswered Check-in earns. The job claims
 * `voice_called_at` conditionally, so the T1 job still waiting in the queue
 * finds the work done and exits: one call either way (invariant 3).
 */
async function bringVoiceConfirmationForward(deps: Deps, row: MessageLog): Promise<void> {
  if (!row.journeyId) {
    throw new Error(`message_log ${row.id} is a Check-in prompt with no Journey`);
  }

  const awaiting = await findAwaitingReply(deps.db, row.journeyId);

  if (!awaiting) {
    // The Traveller answered despite the receipt, or the Check-in was already
    // flagged. Either way nothing is owed.
    deps.log.debug('message.confirm: no Check-in is awaiting the undelivered prompt', {
      messageId: row.id,
      journeyId: row.journeyId,
    });
    return;
  }

  await deps.enqueue(
    'checkin.window',
    { checkInId: awaiting.id },
    { singletonKey: `checkin.window:${awaiting.id}:early` },
  );

  deps.log.warn('a Check-in prompt was not delivered; bringing the Voice Confirmation forward', {
    messageId: row.id,
    journeyId: row.journeyId,
    checkInId: awaiting.id,
  });
}

export async function runMessageConfirm(deps: Deps, payload: unknown): Promise<void> {
  const { messageId } = QUEUE_PAYLOADS['message.confirm'].parse(payload);
  const log = deps.log.child({ messageId });
  const now = deps.clock.now();

  const row = await findById(deps.db, messageId);
  if (!row) {
    // Invariant 1: never swallow. A confirm job for a row that does not exist
    // means something deleted it, which nothing in Waycheck does.
    throw new Error(`message.confirm: message_log ${messageId} does not exist`);
  }

  if (row.status === 'delivered') {
    log.debug('message.confirm: the alert was confirmed delivered');
    return;
  }

  if (row.status === 'pending' || row.status === 'sending') {
    // The send path still has it. Whichever send succeeds enqueues its own
    // confirm job, so this one has nothing to judge yet.
    log.debug('message.confirm: the send is still in flight', { status: row.status });
    return;
  }

  if (row.status === 'sent') {
    const marked = await markUnconfirmed(
      deps.db,
      messageId,
      `no delivery receipt within ${String(deps.config.deliveryWaitMin)} minutes`,
      now,
    );

    if (!marked) {
      // A receipt landed between the read and the update, and it won.
      log.debug('message.confirm: a receipt arrived while this job ran');
      return;
    }
  }

  // `SPEC.md` Reliability 2: an unconfirmed Check-in prompt skips straight to
  // the Voice Confirmation rather than climbing the alert ladder. `T1` would
  // have placed the call anyway; this only brings it forward, which is the
  // whole point of knowing the text did not arrive.
  if (row.purpose === CHECKIN_PROMPT_PURPOSE) {
    await bringVoiceConfirmationForward(deps, row);
    return;
  }

  // `sent` with no receipt, or a receipt that said undelivered or failed. Either
  // way nobody has been confirmed to have received it, so climb the ladder.
  if (!row.personId || !row.dedupeKey) {
    throw new Error(`message_log ${row.id} cannot be escalated: no recipient or dedupe key`);
  }

  const journey = row.journeyId ? await findJourneyById(deps.db, row.journeyId) : undefined;
  const fallbacks = await findFallbacksAfter(
    deps.db,
    row.companyId,
    'monitor',
    journey?.monitorId ?? null,
  );
  const step = nextEscalation(row.dedupeKey, fallbacks.length);

  switch (step.kind) {
    case 'sms_retry':
      await queueNextAttempt(
        deps,
        row,
        {
          dedupeKey: `${row.dedupeKey}${RETRY_SUFFIX}`,
          channel: 'sms',
          personId: row.personId,
        },
        now,
      );
      return;

    case 'voice_call':
      await queueNextAttempt(
        deps,
        row,
        {
          dedupeKey: `${row.dedupeKey}${VOICE_SUFFIX}`,
          channel: 'voice',
          personId: row.personId,
        },
        now,
      );
      return;

    case 'fallback': {
      // The k-th person after the Journey's own Monitor, read from the list as
      // it is now.
      const person = fallbacks[step.position - 1];

      if (!person) {
        // Unreachable while nextEscalation counts this same list; kept so a
        // future change cannot skip the operator silently.
        deps.log.error('the Fallback at this position has gone; ending the ladder', {
          messageId: row.id,
          position: step.position,
        });
        await raiseUndeliveredAlert(deps, row);
        return;
      }

      await queueNextAttempt(
        deps,
        row,
        {
          dedupeKey: fallbackKey(row.dedupeKey, step.position),
          channel: 'sms',
          personId: person.personId,
        },
        now,
      );
      return;
    }

    case 'undelivered_alert':
      await raiseUndeliveredAlert(deps, row);
      return;
  }
}
