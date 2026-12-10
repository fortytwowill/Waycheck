import { withdrawPendingApproval } from '../../approval-flow';
import { findById, transitionJourney } from '../../db/repo/journey';
import type { Deps } from '../../deps';
import { journeyClosed } from '../../domain/messages';
import { enqueueAll, queueText } from '../../outbox';
import { QUEUE_PAYLOADS, type PendingJob } from '../queues';
import { MS_PER_MINUTE } from '../../clock';

/**
 * Closes a declared Journey the Traveller never started.
 *
 * A `ready` Journey has no Check-ins and no timers watching it, so leaving one
 * open indefinitely would both block the Traveller's next Journey and leave a
 * row that looks live but is not being watched.
 *
 * Safety invariant 3: state and time are both re-read, so running twice closes
 * it once and a Journey started in the meantime is left alone.
 */

export async function runReadyExpire(deps: Deps, payload: unknown): Promise<void> {
  const { journeyId } = QUEUE_PAYLOADS['ready.expire'].parse(payload);
  const now = deps.clock.now();
  const log = deps.log.child({ journeyId });

  const jobs: PendingJob[] = [];

  await deps.db.transaction(async (tx) => {
    const current = await findById(tx, journeyId);
    if (!current || current.state !== 'ready') {
      log.debug('ready.expire: the Journey is no longer ready');
      return;
    }

    if (!current.plannedDeparture) {
      // Invariant 1: never swallow. A ready Journey without a departure means
      // the declaration completed with a hole in it.
      throw new Error(`Journey ${current.id} is ready with no planned departure`);
    }

    const dueAt = current.plannedDeparture.getTime() + deps.config.readyExpiryMin * MS_PER_MINUTE;
    if (now.getTime() < dueAt) {
      log.debug('ready.expire: the Traveller still has time to text START');
      return;
    }

    await transitionJourney(tx, current, 'expired', { closeReason: 'not_started' }, now);
    await withdrawPendingApproval(tx, current.id, now);
    await queueText(
      tx,
      jobs,
      {
        companyId: current.companyId,
        personId: current.travellerId,
        journeyId: current.id,
        purpose: 'journey_expired',
        body: journeyClosed('not_started'),
        dedupeKey: `journey_expired:${current.id}`,
      },
      now,
    );
    log.info('ready Journey expired because START never arrived');
  });

  await enqueueAll(deps.enqueue, jobs);
}
