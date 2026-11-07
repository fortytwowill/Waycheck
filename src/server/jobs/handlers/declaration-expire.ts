import { findById, transitionJourney } from '../../db/repo/journey';
import type { Deps } from '../../deps';
import { journeyClosed } from '../../domain/messages';
import { queueText } from '../../outbox';
import { QUEUE_PAYLOADS, type PendingJob } from '../queues';

/**
 * Closes a declaration the Traveller stopped answering.
 *
 * Without this a half-finished declaration would sit in `declaring` forever,
 * holding the Traveller's one active Journey slot so they could not start a new
 * one, while nothing was being watched.
 *
 * Safety invariant 3: the state and the idle age are both re-read, so a job that
 * runs twice, or runs after the Traveller answered again, does nothing.
 */

const MS_PER_MINUTE = 60_000;

export async function runDeclarationExpire(deps: Deps, payload: unknown): Promise<void> {
  const { journeyId } = QUEUE_PAYLOADS['declaration.expire'].parse(payload);
  const now = deps.clock.now();
  const log = deps.log.child({ journeyId });

  const jobs: PendingJob[] = [];

  await deps.db.transaction(async (tx) => {
    const current = await findById(tx, journeyId);
    if (!current || current.state !== 'declaring') {
      log.debug('declaration.expire: the Journey is no longer declaring');
      return;
    }

    const idleMs = now.getTime() - current.lastInboundAt.getTime();
    if (idleMs < deps.config.declarationIdleMin * MS_PER_MINUTE) {
      log.debug('declaration.expire: the Traveller answered more recently than the idle limit');
      return;
    }

    await transitionJourney(tx, current, 'expired', { closeReason: 'idle_timeout' }, now);
    await queueText(
      tx,
      jobs,
      {
        companyId: current.companyId,
        personId: current.travellerId,
        journeyId: current.id,
        purpose: 'journey_expired',
        body: journeyClosed('idle_timeout'),
        dedupeKey: `journey_expired:${current.id}`,
      },
      now,
    );
    log.info('declaration expired after the idle limit');
  });

  for (const job of jobs) {
    await deps.enqueue(job.queue, job.payload, job.options);
  }
}
