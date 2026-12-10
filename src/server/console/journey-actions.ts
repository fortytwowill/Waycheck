import { requestApproval, withdrawPendingApproval } from '../approval-flow';
import { RISK_SCORE_THRESHOLD_DEFAULT } from '../config';
import { insertArrivalExtension } from '../db/repo/arrival-extension';
import type { Executor } from '../db/client';
import { findOpenIncident, resolveIncident } from '../db/repo/incident';
import { createScheduled, findByJourney, setTotal } from '../db/repo/check-in';
import { findDeclaredCondition } from '../db/repo/declared-condition';
import {
  applyArrivalExtension,
  findById,
  findJourneyParties,
  StaleJourneyError,
  transitionJourney,
} from '../db/repo/journey';
import type { ApprovalState, DenialCause, Journey } from '../db/schema';
import type { Deps } from '../deps';
import { assessExtension, parseExtensionTime, type ExtensionTimeErrorCode } from '../domain/extension';
import { arrivalExtended, journeyClosed } from '../domain/messages';
import { addedCheckInTimes, arrivalRoundKey, dueArrival } from '../domain/schedule';
import type { PendingJob } from '../jobs/queues';
import { enqueueAll, queueText } from '../outbox';

/**
 * What a Monitor does from the Console once they have called the Traveller:
 * close the Journey, or add time (an Arrival Extension). Each runs in one
 * transaction, collects its jobs, and enqueues them after the commit
 * (safety invariant 2).
 */

export type JourneyActionDeps = Pick<Deps, 'db' | 'clock' | 'log' | 'enqueue' | 'config'>;

export type CloseOutcome = { kind: 'closed' } | { kind: 'not_found' } | { kind: 'not_underway' };

export async function closeJourneyByMonitor(
  deps: JourneyActionDeps,
  input: { companyId: string; journeyId: string; userId: string; note: string },
): Promise<CloseOutcome> {
  const now = deps.clock.now();
  const jobs: PendingJob[] = [];

  const outcome = await deps.db.transaction(async (tx): Promise<CloseOutcome> => {
    const current = await findById(tx, input.journeyId);
    if (!current || current.companyId !== input.companyId) return { kind: 'not_found' };
    if (current.state !== 'underway') return { kind: 'not_underway' };

    const closed = await closeJourneyInTx(tx, jobs, current, { userId: input.userId, note: input.note }, now);
    return closed ? { kind: 'closed' } : { kind: 'not_underway' };
  });

  await enqueueAll(deps.enqueue, jobs);
  if (outcome.kind === 'closed') {
    deps.log.info('journey closed by a Monitor', {
      journeyId: input.journeyId,
      userId: input.userId,
    });
  }
  return outcome;
}

/**
 * Closes an underway Journey inside the caller's transaction: the Traveller is
 * texted that it is closed, and an open Incident is resolved as `closed` with the
 * same Monitor and note. False when the Journey is no longer underway.
 */
export async function closeJourneyInTx(
  tx: Executor,
  jobs: PendingJob[],
  current: Journey,
  by: { readonly userId: string; readonly note: string },
  now: Date,
): Promise<boolean> {
  try {
    await transitionJourney(
      tx,
      current,
      'arrived',
      { arrivedAt: now, closeReason: 'monitor_closed', closedByUserId: by.userId, closeNote: by.note },
      now,
    );
  } catch (error) {
    if (error instanceof StaleJourneyError) return false;
    throw error;
  }

  await withdrawPendingApproval(tx, current.id, now);
  const open = await findOpenIncident(tx, current.id);
  if (open) {
    await resolveIncident(tx, open, { resolution: 'closed', resolvedByUserId: by.userId, note: by.note }, now);
  }
  // Later Check-in and arrival jobs need no cancelling: each re-checks `underway`.
  await queueText(
    tx,
    jobs,
    {
      companyId: current.companyId,
      personId: current.travellerId,
      journeyId: current.id,
      purpose: 'journey_closed_by_monitor',
      body: journeyClosed('monitor_closed'),
      dedupeKey: `journey_closed_by_monitor:${current.id}`,
    },
    now,
  );
  return true;
}

export type ExtendOutcome =
  | {
      kind: 'extended';
      newArrival: Date;
      riskScoreBefore: number | null;
      riskScoreAfter: number | null;
      checkInsAdded: number;
      approval: { state: ApprovalState; denialCause: DenialCause | null } | null;
    }
  | { kind: 'not_found' }
  | { kind: 'not_underway' }
  | { kind: 'bad_time'; code: ExtensionTimeErrorCode; mustBeAfter: Date; zone: string };

export async function extendArrival(
  deps: JourneyActionDeps,
  input: {
    companyId: string;
    journeyId: string;
    userId: string;
    arrivalText: string;
    reason: string;
  },
): Promise<ExtendOutcome> {
  const now = deps.clock.now();
  const jobs: PendingJob[] = [];

  const outcome = await deps.db.transaction(async (tx): Promise<ExtendOutcome> => {
    const parties = await findJourneyParties(tx, input.journeyId);
    if (!parties || parties.journey.companyId !== input.companyId) return { kind: 'not_found' };
    const { journey, company } = parties;
    if (journey.state !== 'underway' || !journey.startedAt) return { kind: 'not_underway' };
    const { startedAt } = journey;

    const currentDue = dueArrival(journey);
    const zone = company.timeZone;
    const parsed = parseExtensionTime({ text: input.arrivalText, now, zone, startedAt, currentDue });
    if (!parsed.ok) {
      const mustBeAfter = new Date(Math.max(now.getTime(), currentDue.getTime()));
      return { kind: 'bad_time', code: parsed.error.code, mustBeAfter, zone };
    }
    const newArrival = parsed.value;

    const condition = await findDeclaredCondition(tx, journey.id);
    const { declaredWeather, declaredRoad, nightTravel, phoneCoverage } = journey;
    const answers =
      condition?.minutesSlept != null &&
      condition.physicalCondition != null &&
      condition.mentalCondition != null &&
      declaredWeather &&
      declaredRoad &&
      nightTravel &&
      phoneCoverage
        ? {
            minutesSlept: condition.minutesSlept,
            physicalCondition: condition.physicalCondition,
            mentalCondition: condition.mentalCondition,
            declaredWeather,
            declaredRoad,
            nightTravel,
            phoneCoverage,
          }
        : null;
    const { riskAfter, approvalRequired } = assessExtension({
      riskBefore: journey.riskScore,
      answers,
      startedAt,
      newArrival,
      threshold: RISK_SCORE_THRESHOLD_DEFAULT,
    });

    const existing = await findByJourney(tx, journey.id);
    const lastDueAt = existing.reduce<Date | null>(
      (latest, c) => (latest && latest > c.dueAt ? latest : c.dueAt),
      null,
    );
    const added = addedCheckInTimes(startedAt, newArrival, lastDueAt, now);
    const total = existing.length + added.length;

    const applied = await applyArrivalExtension(
      tx,
      journey,
      { arrivalExtendedTo: newArrival, riskScore: riskAfter ?? journey.riskScore },
      now,
    );
    if (!applied) return { kind: 'not_underway' };

    const seq = journey.extensionCount + 1;
    const extension = await insertArrivalExtension(
      tx,
      {
        journeyId: journey.id,
        seq,
        requestedByUserId: input.userId,
        previousArrival: currentDue,
        newArrival,
        reason: input.reason.trim(),
        riskScoreBefore: journey.riskScore,
        riskScoreAfter: riskAfter,
      },
      now,
    );

    if (added.length > 0) {
      const maxSeq = existing.reduce((max, c) => Math.max(max, c.seq), 0);
      const created = await createScheduled(tx, journey.id, added, now, {
        firstSeq: maxSeq + 1,
        total,
      });
      await setTotal(tx, journey.id, total, now);
      for (const row of created) {
        jobs.push({
          queue: 'checkin.prompt',
          payload: { checkInId: row.id },
          options: { startAfter: row.dueAt, singletonKey: `checkin.prompt:${row.id}` },
        });
      }
    }

    await queueText(
      tx,
      jobs,
      {
        companyId: journey.companyId,
        personId: journey.travellerId,
        journeyId: journey.id,
        purpose: 'arrival_extended',
        body: arrivalExtended({ newArrival, checkInTimes: added, zone }),
        dedupeKey: `arrival_extended:${extension.id}`,
      },
      now,
    );
    // The round-specific key matters: pg-boss may drop a duplicate key while the old job is queued.
    jobs.push({
      queue: 'arrival.prompt',
      payload: { journeyId: journey.id },
      options: {
        startAfter: newArrival,
        singletonKey: arrivalRoundKey('arrival.prompt', journey.id, seq),
      },
    });

    const approval = approvalRequired
      ? await requestApproval(
          { exec: tx, jobs, now, config: deps.config, log: deps.log },
          extension,
          journey.companyId,
        )
      : null;

    deps.log.info('arrival extended', { journeyId: journey.id, seq, approvalRequired });
    return {
      kind: 'extended',
      newArrival,
      riskScoreBefore: journey.riskScore,
      riskScoreAfter: riskAfter,
      checkInsAdded: added.length,
      approval: approval ? { state: approval.state, denialCause: approval.denialCause as DenialCause | null } : null,
    };
  });

  await enqueueAll(deps.enqueue, jobs);
  return outcome;
}
