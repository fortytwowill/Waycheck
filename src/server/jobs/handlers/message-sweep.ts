import { SWEEP_PENDING_MIN_AGE_MIN } from '../../config';
import { findPendingOlderThan, recoverStrandedClaims } from '../../db/repo/message-log';
import type { Deps } from '../../deps';

/**
 * The outbox safety net, run on a schedule. Two jobs in one pass:
 *
 * 1. Return claims a dead worker left in `sending` to `pending`.
 * 2. Enqueue a send for every `pending` row older than the minimum age.
 *
 * Without this, a crash between the commit that queued a message and the job
 * that sends it would lose the message silently, which for a Monitor alert means
 * nobody is told while the Traveller believes someone is watching.
 */

const MS_PER_MINUTE = 60_000;

function minutesBefore(instant: Date, minutes: number): Date {
  return new Date(instant.getTime() - minutes * MS_PER_MINUTE);
}

export async function runMessageSweep(deps: Deps): Promise<void> {
  const now = deps.clock.now();

  const recovered = await recoverStrandedClaims(
    deps.db,
    minutesBefore(now, deps.config.sendClaimTimeoutMin),
    now,
  );
  for (const row of recovered) {
    deps.log.warn('recovered a send claim from a worker that stopped mid-send', {
      messageId: row.id,
      purpose: row.purpose,
      attempts: row.attempts,
    });
  }

  const due = await findPendingOlderThan(deps.db, minutesBefore(now, SWEEP_PENDING_MIN_AGE_MIN));
  for (const row of due) {
    await deps.enqueue('message.send', { messageId: row.id });
  }
}
