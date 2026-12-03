import { findByJourney, StaleCheckInError, transitionCheckIn } from '../db/repo/check-in';
import { findById } from '../db/repo/journey';
import type { Deps } from '../deps';

/**
 * A Monitor says they are calling about a flagged Check-in (`docs/BUILD-PLAN-CONSOLE.md`
 * C2). Acknowledging every flagged Check-in on the Journey in one transaction
 * means the board shows the Journey as being handled, and a second press is a
 * harmless no-op. The Journey stays underway and the Traveller is not texted.
 */

export type AcknowledgeDeps = Pick<Deps, 'db' | 'clock' | 'log'>;

export type AcknowledgeOutcome =
  | { kind: 'acknowledged'; count: number }
  | { kind: 'already_acknowledged' }
  | { kind: 'nothing_flagged' }
  | { kind: 'changed' }
  | { kind: 'not_found' }
  | { kind: 'not_underway' };

export async function acknowledgeFlaggedCheckIns(
  deps: AcknowledgeDeps,
  input: { companyId: string; journeyId: string; userId: string },
): Promise<AcknowledgeOutcome> {
  const now = deps.clock.now();

  let outcome: AcknowledgeOutcome;
  try {
    outcome = await deps.db.transaction(async (tx): Promise<AcknowledgeOutcome> => {
      const current = await findById(tx, input.journeyId);
      if (!current || current.companyId !== input.companyId) return { kind: 'not_found' };
      if (current.state !== 'underway') return { kind: 'not_underway' };

      const checkIns = await findByJourney(tx, current.id);
      const flagged = checkIns.filter((row) => row.state === 'flagged');
      if (flagged.length === 0) {
        return checkIns.some((row) => row.state === 'acknowledged')
          ? { kind: 'already_acknowledged' }
          : { kind: 'nothing_flagged' };
      }

      for (const row of flagged) {
        await transitionCheckIn(tx, row, 'acknowledged', { acknowledgedAt: now }, now);
      }
      return { kind: 'acknowledged', count: flagged.length };
    });
  } catch (error) {
    // A late OK confirmed one of them between our read and our write. The throw
    // rolls the whole transaction back, so a Journey is never left with some of
    // its Check-ins acknowledged and the caller told the press failed.
    if (error instanceof StaleCheckInError) return { kind: 'changed' };
    throw error;
  }

  if (outcome.kind === 'acknowledged') {
    deps.log.info('flagged check-ins acknowledged by a Monitor', {
      journeyId: input.journeyId,
      userId: input.userId,
      count: outcome.count,
    });
  }
  return outcome;
}
