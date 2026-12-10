import { addMinutes } from '../clock';
import type { Executor } from '../db/client';
import { findByJourney, transitionCheckIn } from '../db/repo/check-in';
import { findOpenIncident, resolveIncident } from '../db/repo/incident';
import { findJourneyParties } from '../db/repo/journey';
import type { Journey } from '../db/schema';
import { incidentResumed } from '../domain/messages';
import { arrivalRoundKey, dueArrival } from '../domain/schedule';
import type { PendingJob } from '../jobs/queues';
import { enqueueAll, queueText } from '../outbox';
import { closeJourneyInTx, type JourneyActionDeps } from './journey-actions';

/**
 * A Monitor resolves an open Incident (`docs/adr/0015`) from the Console. Close
 * ends the Journey exactly as the Monitor's own close does. Resume lets it run on:
 * Check-ins that fell due during the Incident are recorded `skipped`, and an
 * arrival question that came due is asked at once. One transaction; the jobs it
 * collects are enqueued after the commit (safety invariant 2).
 */

export type IncidentOutcome =
  | { readonly kind: 'resumed'; readonly skipped: number; readonly nextCheckInAt: Date | undefined; readonly zone: string }
  | { readonly kind: 'closed' }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'no_open_incident' }
  | { readonly kind: 'not_underway' };

export interface IncidentResolveInput {
  readonly companyId: string;
  readonly journeyId: string;
  readonly userId: string;
  readonly note: string;
  readonly outcome: 'resume' | 'close';
}

/**
 * Check-ins the Incident overtook: any still prompted, and any scheduled with its
 * due time already past. Neither is flagged; a later Check-in runs as planned.
 */
async function skipPausedCheckIns(exec: Executor, journeyId: string, now: Date): Promise<number> {
  let skipped = 0;
  for (const row of await findByJourney(exec, journeyId)) {
    const paused = row.state === 'prompted' || (row.state === 'scheduled' && row.dueAt <= now);
    if (!paused) continue;
    await transitionCheckIn(exec, row, 'skipped', {}, now);
    skipped += 1;
  }
  return skipped;
}

/**
 * Asks the arrival question again if it fell due while paused. The arrival time
 * itself does not move: the Monitor uses Add time for that.
 */
function rearmArrival(journey: Journey, now: Date, alertWaitMin: number, jobs: PendingJob[]): void {
  if (!journey.arrivalPromptSentAt) {
    jobs.push({
      queue: 'arrival.prompt',
      payload: { journeyId: journey.id },
      options: {
        startAfter: new Date(Math.max(now.getTime(), dueArrival(journey).getTime())),
        singletonKey: arrivalRoundKey('arrival.prompt', journey.id, journey.extensionCount),
      },
    });
    return;
  }
  if (!journey.arrivalAlertSentAt) {
    jobs.push({
      queue: 'arrival.alert',
      payload: { journeyId: journey.id },
      options: {
        startAfter: new Date(Math.max(now.getTime(), addMinutes(journey.arrivalPromptSentAt, alertWaitMin).getTime())),
        singletonKey: arrivalRoundKey('arrival.alert', journey.id, journey.extensionCount),
      },
    });
  }
}

export async function resolveIncidentByMonitor(
  deps: JourneyActionDeps,
  input: IncidentResolveInput,
): Promise<IncidentOutcome> {
  const now = deps.clock.now();
  const jobs: PendingJob[] = [];

  const outcome = await deps.db.transaction(async (tx): Promise<IncidentOutcome> => {
    const parties = await findJourneyParties(tx, input.journeyId);
    if (!parties || parties.journey.companyId !== input.companyId) return { kind: 'not_found' };
    const { journey: current, company } = parties;
    const open = await findOpenIncident(tx, current.id);
    if (!open) return { kind: 'no_open_incident' };
    const by = { userId: input.userId, note: input.note };

    if (input.outcome === 'close') {
      const closed = await closeJourneyInTx(tx, jobs, current, by, now);
      if (!closed) return { kind: 'not_underway' };
      return { kind: 'closed' };
    }

    await resolveIncident(tx, open, { resolution: 'resumed', resolvedByUserId: by.userId, note: by.note }, now);
    const skipped = await skipPausedCheckIns(tx, current.id, now);
    rearmArrival(current, now, deps.config.arrivalAlertWaitMin, jobs);

    const next = (await findByJourney(tx, current.id)).find((row) => row.state === 'scheduled');
    const nextCheckInAt = next?.dueAt;
    await queueText(
      tx,
      jobs,
      {
        companyId: current.companyId,
        personId: current.travellerId,
        journeyId: current.id,
        purpose: 'incident_resumed',
        body: incidentResumed({ nextCheckInAt, zone: company.timeZone }),
        dedupeKey: `incident_resumed:${open.id}`,
      },
      now,
    );
    return { kind: 'resumed', skipped, nextCheckInAt, zone: company.timeZone };
  });

  await enqueueAll(deps.enqueue, jobs);
  deps.log.info('Incident resolved by a Monitor', {
    journeyId: input.journeyId,
    userId: input.userId,
    outcome: outcome.kind,
  });
  return outcome;
}
