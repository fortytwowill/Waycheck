import { and, eq, isNull } from 'drizzle-orm';

import { findJourneyParties } from '../../db/repo/check-in';
import { insertOutbound } from '../../db/repo/message-log';
import type { Executor } from '../../db/client';
import { journey, type Journey } from '../../db/schema';
import type { Deps } from '../../deps';
import { monitorAlertNotArrived } from '../../domain/messages';
import { effectiveArrival } from '../../domain/schedule';
import { QUEUE_PAYLOADS } from '../queues';

/**
 * Tells the Monitor to call when an arrival prompt went unanswered for
 * `ARRIVAL_ALERT_WAIT_MIN`.
 *
 * Safety invariant 3: `arrival_alert_sent_at` is claimed with a conditional
 * update on its own null, so this job alerts once however often it runs, and the
 * dedupe key stops a second alert even if the Traveller's `NO` already produced
 * one. Invariant 2: the claim and the alert commit together.
 */

/**
 * Takes the one not-arrived alert a Journey gets. Returns `undefined` when the
 * Journey has moved on or another run already has it.
 *
 * It belongs in `repo/journey.ts`; it is here because this agent does not own
 * that file. It writes no state column, so invariant 4 is untouched.
 */
async function claimArrivalAlert(
  exec: Executor,
  journeyId: string,
  now: Date,
): Promise<Journey | undefined> {
  const [row] = await exec
    .update(journey)
    .set({ arrivalAlertSentAt: now, updatedAt: now })
    .where(
      and(
        eq(journey.id, journeyId),
        eq(journey.state, 'underway'),
        isNull(journey.arrivalAlertSentAt),
      ),
    )
    .returning();

  return row;
}

/** When the Traveller was due, from the declared duration in `domain/schedule.ts`. */
function dueArrival(current: Journey): Date {
  const { startedAt, plannedDeparture, expectedArrival } = current;
  if (!startedAt || !plannedDeparture || !expectedArrival) {
    throw new Error(
      `arrival.alert: journey ${current.id} is underway without a departure, arrival or start time`,
    );
  }
  return effectiveArrival(startedAt, plannedDeparture, expectedArrival);
}

export async function runArrivalAlert(deps: Deps, payload: unknown): Promise<void> {
  const { journeyId } = QUEUE_PAYLOADS['arrival.alert'].parse(payload);
  const log = deps.log.child({ journeyId });
  const now = deps.clock.now();

  const parties = await findJourneyParties(deps.db, journeyId);
  if (!parties) {
    // Invariant 1: never swallow. A job for a Journey that does not exist, or
    // one whose Company or people are missing, is a bug.
    throw new Error(`arrival.alert: journey ${journeyId} does not exist, or is missing its people`);
  }

  const { journey: current, company, traveller } = parties;
  if (current.state !== 'underway') {
    log.debug('arrival.alert: the Journey is no longer underway', { state: current.state });
    return;
  }
  if (current.arrivalAlertSentAt) {
    log.debug('arrival.alert: the Monitor has already been alerted');
    return;
  }
  if (!current.destination) {
    throw new Error(`arrival.alert: journey ${journeyId} has no destination`);
  }
  const { destination } = current;
  const expectedAt = dueArrival(current);

  const result = await deps.db.transaction(async (tx) => {
    const claimed = await claimArrivalAlert(tx, journeyId, now);
    if (!claimed) return undefined;

    const queued = await insertOutbound(
      tx,
      {
        companyId: current.companyId,
        personId: current.monitorId,
        journeyId,
        purpose: 'monitor_alert_not_arrived',
        body: monitorAlertNotArrived({
          travellerName: traveller.name,
          travellerPhone: traveller.phone,
          destination,
          expectedAt,
          zone: company.timeZone,
        }),
        dedupeKey: `monitor_alert_not_arrived:${journeyId}`,
      },
      now,
    );
    return { queued };
  });

  if (!result) {
    log.debug('arrival.alert: another run claimed the alert');
    return;
  }

  if (result.queued) {
    await deps.enqueue('message.send', { messageId: result.queued.id });
  } else {
    // The Traveller's `NO` already queued this alert under the same dedupe key.
    log.warn('arrival.alert: the Monitor alert was already queued');
  }

  log.warn('arrival not confirmed; the Monitor has been alerted', {
    monitorId: current.monitorId,
    destination,
  });
}
