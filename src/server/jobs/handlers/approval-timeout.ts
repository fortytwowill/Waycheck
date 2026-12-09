import {
  askApprover,
  decideApproval,
  liveJourneyState,
  withdrawPendingApproval,
} from '../../approval-flow';
import { findApprovalById } from '../../db/repo/approval';
import { findById } from '../../db/repo/journey';
import { findList } from '../../db/repo/person';
import type { Deps } from '../../deps';
import { enqueueAll } from '../../outbox';
import { QUEUE_PAYLOADS, type PendingJob } from '../queues';

/**
 * The Approver asked at `position` did not answer in `APPROVAL_TIMEOUT_MIN`:
 * ask the next one down the Approver list, or deny when nobody is left.
 *
 * A text from the Approver and this job can land together. Both settle on the
 * Approval row: `markAsked` is conditional on the position, `transitionApproval`
 * on the state, so whichever commits second finds the Approval moved on.
 */
export async function runApprovalTimeout(deps: Deps, payload: unknown): Promise<void> {
  const { approvalId, position } = QUEUE_PAYLOADS['approval.timeout'].parse(payload);
  const now = deps.clock.now();
  const log = deps.log.child({ approvalId });

  const approval = await findApprovalById(deps.db, approvalId);
  if (!approval) throw new Error(`approval.timeout: approval ${approvalId} does not exist`);
  if (approval.state !== 'pending' || approval.askedPosition !== position) {
    log.debug('approval.timeout: already decided, or a later Approver has been asked');
    return;
  }

  const jobs: PendingJob[] = [];
  await deps.db.transaction(async (tx) => {
    const ctx = { exec: tx, jobs, now, config: deps.config, log };
    const journey = await findById(tx, approval.journeyId);
    if (journey?.state !== liveJourneyState(approval)) {
      await withdrawPendingApproval(tx, approval.journeyId, now);
      return;
    }
    const next = (await findList(tx, approval.companyId, 'approver')).find(
      (entry) => entry.position > position,
    );
    if (next) await askApprover(ctx, approval, next);
    else await decideApproval(ctx, approval, { approved: false, by: null, cause: 'timeout' });
  });

  await enqueueAll(deps.enqueue, jobs);
}
